"""Общий контракт FastAPI и CLI для запуска C++-движка."""

import json
import os
import subprocess
from typing import Any, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.config import Settings
from app.schemas import Interval, MarketDatetime, Symbol, to_milliseconds

MAX_REQUEST_BYTES = 256 * 1024
ENGINE_TIMEOUT_SECONDS = 60


class BacktestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    symbol: Symbol = Field(examples=["BTCUSDT"])
    interval: Interval = Field(examples=["5m"])
    start: MarketDatetime = Field(examples=["2024-01-01T05:00:00Z"])
    end: MarketDatetime = Field(examples=["2024-01-02T00:00:00Z"])
    capital: float = Field(default=10_000, gt=0, le=1e12, allow_inf_nan=False)
    fee_bps: float = Field(default=0, ge=0, le=9999, allow_inf_nan=False)
    slippage_bps: float = Field(default=0, ge=0, le=9999, allow_inf_nan=False)
    strategy: dict[str, Any] = Field(
        examples=[{"name": "Buy & Hold", "entry": True, "exit": False}]
    )

    @model_validator(mode="after")
    def validate_range(self) -> Self:
        if self.start >= self.end:
            raise ValueError("start должен быть раньше end")
        return self

    def to_engine_input(self) -> bytes:
        payload = self.model_dump(mode="json", exclude={"start", "end"})
        payload["start_ms"] = to_milliseconds(self.start)
        payload["end_ms"] = to_milliseconds(self.end)
        encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        data = encoded.encode("utf-8")
        if len(data) > MAX_REQUEST_BYTES:
            raise ValueError("Запрос превышает 256 КиБ")
        return data


class BacktestError(Exception):
    pass


class EngineUnavailable(BacktestError):
    pass


def check_engine(settings: Settings) -> None:
    path = settings.backtest_engine_path
    if not path.is_file() or not os.access(path, os.X_OK):
        raise EngineUnavailable("Соберите C++-движок или укажите BACKTEST_ENGINE_PATH")


def run_backtest(settings: Settings, engine_input: bytes) -> bytes:
    try:
        process = subprocess.run(
            [settings.backtest_engine_path, settings.database_path],
            input=engine_input,
            capture_output=True,
            check=False,
            timeout=ENGINE_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as exc:
        raise BacktestError("Прогон превысил 60 секунд") from exc
    except OSError as exc:
        raise EngineUnavailable("Не удалось запустить C++-движок") from exc

    if process.returncode:
        reason = process.stderr.decode("utf-8", errors="replace").strip()
        raise BacktestError(reason[:500] or f"C++-движок завершился с кодом {process.returncode}")
    try:
        if not isinstance(json.loads(process.stdout), dict):
            raise ValueError("Expected JSON object")
    except (UnicodeError, ValueError) as exc:
        raise BacktestError("C++-движок вернул некорректный результат") from exc
    return process.stdout
