"""Запуск того же движка из Bash с отдельным JSON-файлом стратегии."""

import argparse
import json
from dataclasses import replace
from pathlib import Path

from app.backtest import (
    MAX_REQUEST_BYTES,
    BacktestError,
    BacktestRequest,
    check_engine,
    run_backtest,
)
from app.config import Settings


def main() -> None:
    parser = argparse.ArgumentParser(description="Прогон JSON-стратегии по свечам SQLite")
    parser.add_argument("--strategy", type=Path, required=True, help="JSON-файл стратегии")
    parser.add_argument("--symbol", required=True)
    parser.add_argument("--interval", required=True)
    parser.add_argument("--from", dest="start", required=True, help="Начало в ISO 8601 с поясом")
    parser.add_argument("--to", dest="end", required=True, help="Конец в ISO 8601 с поясом")
    parser.add_argument("--capital", type=float, default=10_000)
    parser.add_argument("--fee-bps", type=float, default=0)
    parser.add_argument("--slippage-bps", type=float, default=0)
    parser.add_argument("--db", type=Path, help="Путь к SQLite для этого прогона")
    args = parser.parse_args()

    settings = Settings.from_env()
    if args.db is not None:
        settings = replace(settings, database_path=args.db.resolve())
    try:
        check_engine(settings)
        with args.strategy.open("rb") as source:
            data = source.read(MAX_REQUEST_BYTES + 1)
        if len(data) > MAX_REQUEST_BYTES:
            raise ValueError("Файл стратегии превышает 256 КиБ")
        fields = vars(args).copy()
        fields.pop("db")
        fields["strategy"] = json.loads(data)
        request = BacktestRequest.model_validate(fields)
        result = run_backtest(settings, request.to_engine_input())
    except (BacktestError, OSError, ValueError) as exc:
        parser.error(str(exc))
    print(json.dumps(json.loads(result), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
