from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def test_web_ui_available_without_compiled_engine(tmp_path):
    settings = Settings(
        database_path=tmp_path / "market.sqlite3",
        backtest_engine_path=tmp_path / "missing-engine",
    )
    with TestClient(create_app(settings)) as client:
        page = client.get("/")
        assert page.status_code == 200
        assert page.headers["content-type"].startswith("text/html")
        assert "/ui/assets/app.js" in page.text
        assert client.get("/ui/assets/app.js").status_code == 200

        config = client.get("/ui/config").json()
        assert config["app"] == "backtesting"
        assert config["engine_ready"] is False
        assert "5m" in config["intervals"]
        assert any(preset.get("name") == "Buy & Hold" for preset in config["presets"])
        assert client.get("/health").json() == {"status": "ok"}
