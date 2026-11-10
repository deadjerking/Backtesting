"""Ограниченная очередь фоновых прогонов для локального FastAPI-сервера."""

import json
import logging
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from threading import Lock
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from app.backtest import (
    BacktestError,
    BacktestRequest,
    EngineUnavailable,
    check_engine,
    run_backtest,
)
from app.config import Settings

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/backtests", tags=["Бэктесты"])

RunState = Literal["queued", "running", "completed", "failed"]


class BacktestRun(BaseModel):
    run_id: str
    status: RunState
    result: dict[str, Any] | None = None
    error: str | None = None


@dataclass(frozen=True)
class RunSnapshot:
    status: RunState
    result: bytes | None = None
    error: str | None = None


class QueueFull(Exception):
    pass


class BacktestRuns:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.runs: dict[str, RunSnapshot] = {}
        self.lock = Lock()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="backtest")

    def close(self) -> None:
        self.executor.shutdown(wait=True, cancel_futures=True)

    def submit(self, request: BacktestRequest) -> BacktestRun:
        check_engine(self.settings)
        payload = request.to_engine_input()
        run_id = uuid4().hex
        with self.lock:
            active = sum(run.status in {"queued", "running"} for run in self.runs.values())
            if active >= 8:
                raise QueueFull
            self.runs[run_id] = RunSnapshot("queued")
            self.executor.submit(self._run, run_id, payload)
        return BacktestRun(run_id=run_id, status="queued")

    def get(self, run_id: str) -> BacktestRun | None:
        with self.lock:
            snapshot = self.runs.get(run_id)
        if snapshot is None:
            return None
        return BacktestRun(
            run_id=run_id,
            status=snapshot.status,
            result=json.loads(snapshot.result) if snapshot.result is not None else None,
            error=snapshot.error,
        )

    def _run(self, run_id: str, payload: bytes) -> None:
        with self.lock:
            self.runs[run_id] = RunSnapshot("running")
        try:
            snapshot = RunSnapshot("completed", result=run_backtest(self.settings, payload))
        except BacktestError as exc:
            snapshot = RunSnapshot("failed", error=str(exc))
        except Exception:
            logger.exception("Неожиданная ошибка прогона %s", run_id)
            snapshot = RunSnapshot("failed", error="Внутренняя ошибка прогона")
        with self.lock:
            self.runs[run_id] = snapshot
            finished = [
                key for key, run in self.runs.items() if run.status in {"completed", "failed"}
            ]
            for key in finished[:-8]:
                del self.runs[key]


@router.post(
    "",
    status_code=202,
    response_model_exclude_none=True,
    responses={
        429: {"description": "Очередь заполнена"},
        503: {"description": "Движок недоступен"},
    },
)
def start_backtest(payload: BacktestRequest, request: Request, response: Response) -> BacktestRun:
    try:
        run = request.app.state.backtests.submit(payload)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except QueueFull as exc:
        raise HTTPException(status_code=429, detail="Очередь прогонов заполнена") from exc
    except EngineUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    response.headers["Location"] = f"/backtests/{run.run_id}"
    return run


@router.get("/{run_id}", response_model_exclude_none=True)
def backtest_status(run_id: str, request: Request) -> BacktestRun:
    run = request.app.state.backtests.get(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Прогон не найден")
    return run
