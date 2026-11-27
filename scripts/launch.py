"""Start the local app in the background, wait until ready, then open its URL."""
import argparse
import json
import os
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parent.parent
SITE_URL = "http://localhost:8765/"
HEALTH_URL = "http://127.0.0.1:8765/api/health"


def server_ready():
    try:
        with build_opener(ProxyHandler({})).open(HEALTH_URL, timeout=1) as response:
            config = json.loads(response.read(65536).decode("utf-8"))
        return isinstance(config, dict) and isinstance(config.get("bank"), dict) and "part1_topics" in config["bank"] and bool(config.get("rubric_version"))
    except (OSError, URLError, ValueError):
        return False


def ensure_server():
    if server_ready():
        return
    log_folder = ROOT / "tmp"
    log_folder.mkdir(exist_ok=True)
    with (log_folder / "server.log").open("ab") as output, (log_folder / "server-error.log").open("ab") as errors:
        process = subprocess.Popen(
            [sys.executable, "-u", str(ROOT / "server.py")], cwd=ROOT,
            stdin=subprocess.DEVNULL, stdout=output, stderr=errors,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            start_new_session=os.name != "nt",
        )
    for _ in range(40):
        if server_ready():
            return
        if process.poll() is not None:
            break
        time.sleep(0.2)
    raise RuntimeError(f"The website did not start. See {log_folder / 'server-error.log'}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        ensure_server()
    except (OSError, RuntimeError) as error:
        print(error, file=sys.stderr)
        return 1
    print(f"Speakwell is ready: {SITE_URL}")
    if not args.no_browser:
        webbrowser.open(SITE_URL)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
