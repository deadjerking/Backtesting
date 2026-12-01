"""Локальный запуск FastAPI и открытие интерфейса после готовности сервера."""

import argparse
import json
import os
import shutil
import socket
import subprocess
import webbrowser
from http.client import HTTPConnection, HTTPException
from threading import Thread
from time import monotonic, sleep

HOST = "127.0.0.1"
PORT_ATTEMPTS = 10


def is_running(port: int) -> bool:
    connection = HTTPConnection(HOST, port, timeout=0.4)
    try:
        connection.request("GET", "/ui/config")
        with connection.getresponse() as response:
            if response.status != 200:
                return False
            data = json.loads(response.read())
            return isinstance(data, dict) and data.get("app") == "backtesting"
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        connection.close()


def open_interface(port: int) -> None:
    url = f"http://{HOST}:{port}/"
    if os.environ.get("WSL_DISTRO_NAME") and (explorer := shutil.which("explorer.exe")):
        try:
            subprocess.Popen([explorer, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
        except OSError:
            pass
    if not webbrowser.open(url):
        print(f"Откройте {url} в браузере.", flush=True)


def open_when_ready(port: int) -> None:
    deadline = monotonic() + 30
    while monotonic() < deadline:
        if is_running(port):
            open_interface(port)
            return
        sleep(0.1)
    print(f"Сервер запускается дольше обычного. Адрес: http://{HOST}:{port}/", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Открыть локальное приложение Backtesting")
    parser.add_argument("--port", type=int, default=8000, help="Предпочитаемый порт")
    parser.add_argument("--no-browser", action="store_true", help="Запустить только сервер")
    options = parser.parse_args()
    if not 1 <= options.port <= 65535:
        parser.error("Порт должен быть от 1 до 65535")

    for port in range(options.port, min(options.port + PORT_ATTEMPTS, 65536)):
        try:
            listener = socket.create_server((HOST, port))
        except OSError:
            if is_running(port):
                print(f"Backtesting уже запущен на http://{HOST}:{port}/", flush=True)
                if not options.no_browser:
                    open_interface(port)
                return
        else:
            break
    else:
        parser.exit(1, "Не удалось выбрать свободный порт. Укажите другой через --port.\n")

    with listener:
        try:
            import uvicorn
        except ImportError:
            parser.exit(1, "Выполните python -m pip install -r requirements.txt\n")

        print(f"Backtesting открывается на http://{HOST}:{port}/. Остановка: Ctrl+C.", flush=True)
        if not options.no_browser:
            Thread(target=open_when_ready, args=(port,), daemon=True).start()
        server = uvicorn.Server(uvicorn.Config("app.main:app", host=HOST, port=port))
        try:
            server.run(sockets=[listener])
        except KeyboardInterrupt:
            return
        if not server.started:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
