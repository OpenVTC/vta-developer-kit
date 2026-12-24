"""A rig for the tests: the real service and the fake VTA as processes (built with `cargo build --features fake-vta`
in `modules/connect-service`; point `VTA_KIT_BIN_DIR` at the directory with `vta-kit-connect` and `fake-vta`)."""

import json
import os
import subprocess
import tempfile
import threading
from pathlib import Path

from vta_connect import ConnectClient

SECRET = "test-secret-0123456789-abcdefghij"
APP = "Test site"
ROOT = Path(__file__).resolve().parents[3]


def bin_dir() -> Path:
    given = os.environ.get("VTA_KIT_BIN_DIR")
    if given:
        return Path(given)
    return ROOT / "modules" / "connect-service" / "target" / "debug"


def _first_line(proc: subprocess.Popen) -> str:
    line = proc.stdout.readline().decode()
    # Keep draining so the child never blocks on a full pipe.
    threading.Thread(target=lambda: proc.stdout.read(), daemon=True).start()
    return line


class Rig:
    def __init__(self, hold_seconds: int = 300):
        self.dir = tempfile.TemporaryDirectory(prefix="python-connect-")
        self.path = Path(self.dir.name)
        self.hold_seconds = hold_seconds
        self.starts = 0
        self.service = None
        self._vta_log = open(self.path / "fake-vta.log", "wb")
        self.vta = subprocess.Popen([str(bin_dir() / "fake-vta"), "127.0.0.1:0"], stdout=subprocess.PIPE,
                                    stderr=self._vta_log)
        info = json.loads(_first_line(self.vta))
        self.vta_url, self.vta_did = info["url"], info["did"]
        self.base = ""
        self.start()
        self.client = ConnectClient(self.base, SECRET)

    @property
    def state_dir(self) -> Path:
        return self.path / "state"

    def start(self) -> None:
        self.starts += 1
        log = open(self.path / f"service-{self.starts}.log", "wb")
        self._logs = getattr(self, "_logs", []) + [log]
        env = dict(os.environ, VTA_KIT_CONNECT_SECRET=SECRET)
        self.service = subprocess.Popen(
            [str(bin_dir() / "vta-kit-connect"), "--app-name", APP, "--listen", "127.0.0.1:0", "--fake-vta",
             self.vta_url, "--hold-seconds", str(self.hold_seconds), "--state-dir", str(self.state_dir)],
            stdout=subprocess.PIPE, stderr=log, env=env)
        line = _first_line(self.service)
        assert line.startswith("listening on "), line
        self.base = "http://" + line.strip().removeprefix("listening on ")
        if hasattr(self, "client"):
            self.client = ConnectClient(self.base, SECRET)

    def stop(self) -> None:
        """A crash: the process is killed, no shutdown code runs."""
        if self.service is not None:
            self.service.kill()
            self.service.wait()
            self.service.stdout.close()
            self.service = None

    def restart(self) -> None:
        self.stop()
        self.start()

    def close(self) -> None:
        self.stop()
        self.vta.kill()
        self.vta.wait()
        self.vta.stdout.close()
        self._vta_log.close()
        for f in getattr(self, "_logs", []):
            f.close()
        self.dir.cleanup()

    # ── The provider (the person's VTA and phone) ───────────────────────────

    def control(self, route: str, body: dict = None):
        import urllib.request
        req = urllib.request.Request(f"{self.vta_url}/control/{route}", data=json.dumps(body or {}).encode(),
                                     method="POST", headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())

    def state(self) -> dict:
        import urllib.request
        with urllib.request.urlopen(f"{self.vta_url}/control/state", timeout=10) as r:
            return json.loads(r.read())

    def tokens(self) -> list:
        return self.state()["tokens"]

    def logs(self) -> str:
        return "".join(p.read_text(errors="replace") for p in sorted(self.path.glob("*.log")))

    def state_files(self) -> "list[bytes]":
        return [p.read_bytes() for p in self.state_dir.rglob("*") if p.is_file()]
