import json
import sqlite3
from contextlib import closing
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from threading import Event
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient

from app.backtest import BacktestError, BacktestRequest, run_backtest
from app.config import Settings
from app.database import Database
from app.main import create_app

START = datetime(2024, 1, 1, tzinfo=UTC)
START_MS = 1_704_067_200_000
HOUR = 3_600_000
BUY_HOLD = {"name": "Buy & Hold", "entry": True, "exit": False}


@pytest.fixture
def settings(tmp_path):
    return replace(Settings.from_env(), database_path=tmp_path / "market.sqlite3")


@pytest.fixture
def native(settings):
    if not settings.backtest_engine_path.is_file():
        pytest.skip("Build the C++ backtest engine before running integration tests")
    return settings


def seed(settings, opens, closes=None):
    Database(settings.database_path).initialize()
    with closing(sqlite3.connect(settings.database_path)) as connection, connection:
        for index, (open_, close) in enumerate(zip(opens, closes or opens, strict=True)):
            time = START_MS + index * HOUR
            connection.execute(
                """INSERT INTO candles
                (symbol, interval, open_time, close_time, open, high, low, close, volume)
                VALUES ('BTCUSDT', '1h', ?, ?, ?, ?, ?, ?, 1)""",
                (time, time + HOUR - 1, open_, max(open_, close), min(open_, close), close),
            )


def payload(strategy=BUY_HOLD, *, start=0, end=24, **options):
    return {
        "symbol": "BTCUSDT",
        "interval": "1h",
        "start": (START + timedelta(hours=start)).isoformat(),
        "end": (START + timedelta(hours=end)).isoformat(),
        "capital": 1000,
        "strategy": strategy,
        **options,
    }


def run(settings, strategy=BUY_HOLD, **options):
    request = BacktestRequest.model_validate(payload(strategy, **options))
    return json.loads(run_backtest(settings, request.to_engine_input()))


def wait_for_result(client, run_id):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        response = client.get(f"/backtests/{run_id}")
        assert response.status_code == 200, response.text
        result = response.json()
        if result["status"] in {"completed", "failed"}:
            return result
        sleep(0.01)
    pytest.fail("Backtest did not complete")


def test_next_open_fill_fees_slippage_and_exit(native):
    seed(native, [10, 20, 40], [10, 30, 4])
    strategy = {"entry": {"eq": ["close", 10]}, "exit": {"gte": ["close", 25]}}
    result = run(native, strategy, fee_bps=100, slippage_bps=100)
    buy, sell = result["trades"]
    quantity = 1000 / (20.2 * 1.01)
    assert [buy["side"], sell["side"]] == ["buy", "sell"]
    assert buy["signal_close_time_ms"] == START_MS + HOUR - 1
    assert buy["open_time_ms"] == START_MS + HOUR
    assert sell["open_time_ms"] == START_MS + 2 * HOUR
    assert buy["price"] == pytest.approx(20.2)
    assert sell["price"] == pytest.approx(39.6)
    assert buy["quantity"] == sell["quantity"] == pytest.approx(quantity)
    assert buy["notional"] + buy["fee"] == pytest.approx(1000)
    assert result["summary"]["fees_paid"] == pytest.approx(quantity * (20.2 + 39.6) * 0.01)
    assert result["summary"]["ending_equity"] == pytest.approx(quantity * 39.6 * 0.99)
    assert result["summary"]["ending_position"] == 0


def test_buy_hold_values_open_position_drawdown_and_excludes_partial_candle(native):
    seed(native, [50, 100, 80, 120, 60], [50, 80, 120, 60, 1000])
    result = run(native, end=4.5, capital=100)
    assert result["summary"] == {
        "candles": 4,
        "warmup_candles": 0,
        "first_open_time_ms": START_MS,
        "last_open_time_ms": START_MS + 3 * HOUR,
        "trades_count": 1,
        "initial_capital": 100,
        "ending_equity": 60,
        "ending_cash": 0,
        "ending_position": 1,
        "return_pct": -40,
        "max_drawdown_pct": 50,
        "fees_paid": 0,
    }
    one_bar = run(native, end=1)
    assert one_bar["trades"] == []


def test_sma_cross_uses_history_but_trades_only_in_requested_range(native):
    seed(native, [12, 10, 8, 14, 15, 8, 7, 12])
    strategy = {
        "indicators": {
            "fast": {"type": "sma", "period": 1},
            "slow": {"type": "sma", "period": 3},
        },
        "entry": {"crosses_above": ["fast", "slow"]},
        "exit": {"crosses_below": ["fast", "slow"]},
    }
    result = run(native, strategy, start=3)
    assert result["summary"]["warmup_candles"] == 3
    assert [(trade["side"], trade["price"]) for trade in result["trades"]] == [
        ("buy", 15),
        ("sell", 7),
    ]
    with pytest.raises(BacktestError, match="нужно 3, найдено 2"):
        run(native, strategy, start=2)


def test_rsi_wilder_smoothing_and_nested_conditions(native):
    seed(native, [12, 10, 8, 9, 12, 11])
    strategy = {
        "indicators": {"r": {"type": "rsi", "period": 2}},
        "entry": {"all": [{"lt": ["r", 30]}, {"lte": ["volume", 1]}]},
        "exit": {"any": [False, {"gte": ["r", 75]}]},
    }
    result = run(native, strategy, start=2)
    assert [trade["price"] for trade in result["trades"]] == [9, 11]


def test_ema_weights_recent_close(native):
    seed(native, [10, 10, 14, 16])
    strategy = {
        "indicators": {"m": {"type": "ema", "period": 2}},
        "entry": {"gt": ["m", 12.5]},
        "exit": False,
    }
    result = run(native, strategy, start=1)
    assert [trade["price"] for trade in result["trades"]] == [16]


def test_highest_lowest_use_previous_window_with_offset(native):
    seed(native, [10, 11, 12, 14, 8, 7])
    strategy = {
        "indicators": {
            "upper": {"type": "highest", "source": "high", "period": 2, "offset": 1},
            "lower": {"type": "lowest", "source": "low", "period": 2, "offset": 1},
        },
        "entry": {"gt": ["close", "upper"]},
        "exit": {"lt": ["close", "lower"]},
    }
    result = run(native, strategy, start=2)
    assert [trade["price"] for trade in result["trades"]] == [14, 7]


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"indicators": {"x": {"type": "unknown", "period": 1}}}, "Неизвестный индикатор"),
        ({"indicators": {"x": {"type": "sma", "period": 0}}}, "period"),
        ({"entry": {"gt": ["unknown", 0]}}, "Неизвестный операнд"),
        ({"entry": {"gt": ["close"]}}, "требует два операнда"),
        ({"entry": {"all": []}}, "непустой массив"),
        ({"extra": True}, "неизвестное поле"),
    ],
)
def test_strategy_validation_precedes_database_access(native, change, message):
    with pytest.raises(BacktestError, match=message):
        run(native, {**BUY_HOLD, **change})


def test_api_runs_real_engine_and_returns_failure_reason(native):
    seed(native, [10, 20, 30])
    with TestClient(create_app(native)) as client:
        created = client.post("/backtests", json=payload())
        assert created.status_code == 202, created.text
        run_id = created.json()["run_id"]
        assert created.headers["Location"] == f"/backtests/{run_id}"
        assert created.json()["status"] == "queued"
        completed = wait_for_result(client, run_id)
        assert completed["status"] == "completed", completed
        assert completed["result"] == run(native)

        bad = client.post("/backtests", json=payload({"entry": {"oops": []}, "exit": False}))
        failed = wait_for_result(client, bad.json()["run_id"])
        assert failed["status"] == "failed"
        assert "Неизвестный оператор" in failed["error"]

        empty = client.post("/backtests", json=payload(symbol="ETHUSDT"))
        no_data = wait_for_result(client, empty.json()["run_id"])
        assert no_data["status"] == "failed"
        assert "нет закрытых свечей" in no_data["error"]
        assert client.get("/backtests/missing").status_code == 404
        assert client.post("/backtests", json=payload(start=2, end=1)).status_code == 422


def test_api_queue_has_one_worker_and_is_bounded(native, monkeypatch):
    entered = Event()
    release = Event()

    def block_run(_settings, _payload):
        entered.set()
        assert release.wait(5)
        return b"{}"

    monkeypatch.setattr("app.backtest_api.run_backtest", block_run)
    with TestClient(create_app(native)) as client:
        try:
            first = client.post("/backtests", json=payload()).json()["run_id"]
            assert entered.wait(5)
            assert client.get(f"/backtests/{first}").json()["status"] == "running"
            for _ in range(7):
                queued = client.post("/backtests", json=payload())
                assert queued.status_code == 202
                location = queued.headers["Location"]
                assert client.get(location).json()["status"] == "queued"
            assert client.post("/backtests", json=payload()).status_code == 429
        finally:
            release.set()
        assert wait_for_result(client, first)["status"] == "completed"


def test_unbuilt_engine_returns_503_without_disabling_candle_api(settings, tmp_path):
    config = replace(settings, backtest_engine_path=tmp_path / "not-built")
    with TestClient(create_app(config)) as client:
        assert client.post("/backtests", json=payload()).status_code == 503
        assert client.get("/health").json() == {"status": "ok"}
        assert client.get("/datasets").json() == []
