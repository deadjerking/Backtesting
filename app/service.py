"""Последовательность Binance -> Pandas -> SQLite; запись после полной проверки."""

import logging
from time import perf_counter

from app.binance import BinanceClient
from app.database import Database
from app.processing import prepare_candles
from app.schemas import ImportRequest, ImportResult, to_milliseconds

logger = logging.getLogger("uvicorn.error.candles")


class DataService:
    def __init__(self, binance: BinanceClient, database: Database) -> None:
        self.binance = binance
        self.database = database

    def import_candles(self, request: ImportRequest) -> ImportResult:
        symbol, interval = request.symbol, request.interval.value
        logger.info(
            "Candle import started symbol=%s interval=%s start=%s end=%s",
            symbol,
            interval,
            request.start.isoformat(),
            request.end.isoformat() if request.end else "binance_now",
        )
        started_at = perf_counter()
        try:
            server_time = self.binance.server_time()
            start_ms = to_milliseconds(request.start)
            end_ms = min(to_milliseconds(request.end) if request.end else server_time, server_time)
            if start_ms >= end_ms:
                raise ValueError("start должен быть раньше текущего времени Binance")
            rows = self.binance.fetch_klines(symbol, interval, start_ms, end_ms)
            logger.info(
                "Candle download finished symbol=%s interval=%s fetched=%d download_s=%.3f",
                symbol,
                interval,
                len(rows),
                perf_counter() - started_at,
            )
            frame = prepare_candles(
                rows, start_ms=start_ms, end_ms=end_ms, server_time_ms=server_time
            )
            inserted = self.database.save_candles(symbol, interval, frame)
        except Exception as exc:
            logger.warning(
                "Candle import failed symbol=%s interval=%s total_s=%.3f error=%r",
                symbol,
                interval,
                perf_counter() - started_at,
                exc,
            )
            raise

        result = ImportResult(
            symbol=symbol,
            interval=request.interval,
            start_ms=start_ms,
            effective_end_ms=end_ms,
            server_time_ms=server_time,
            fetched=len(rows),
            prepared=len(frame),
            inserted=inserted,
            duplicates=len(frame) - inserted,
            excluded=len(rows) - len(frame),
        )
        logger.info(
            "Candle import finished symbol=%s interval=%s inserted=%d duplicates=%d excluded=%d "
            "total_s=%.3f",
            symbol,
            interval,
            result.inserted,
            result.duplicates,
            result.excluded,
            perf_counter() - started_at,
        )
        return result
