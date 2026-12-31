#!/usr/bin/env python3
"""Check an installed wheel, with no VTA: the service starts, answers its client, refuses a caller without the secret
and stops cleanly. Run it from a directory that does not hold `vta_connect`, so that the installed one is imported.

    python3 smoke_wheel.py [path to vta-kit-connect]      # default: the one on PATH
"""

import base64
import os
import shutil
import subprocess
import sys
import tempfile

from vta_connect import ConnectClient, ConnectError


def smoke(binary: str) -> None:
    secret = base64.b64encode(os.urandom(32)).decode()
    with tempfile.TemporaryDirectory(prefix="vta-kit-smoke-") as state:
        service = subprocess.Popen(
            [binary, "--app-name", "Smoke test", "--listen", "127.0.0.1:0", "--state-dir", state],
            stdout=subprocess.PIPE, env=dict(os.environ, VTA_KIT_CONNECT_SECRET=secret), text=True)
        try:
            # The service prints one line when it listens; a service that fails to start closes the pipe instead.
            line = service.stdout.readline().strip()
            if not line.startswith("listening on "):
                raise SystemExit(f"the service did not start: {line!r}")
            client = ConnectClient("http://" + line[len("listening on "):], secret, timeout=10)
            found = client.call("discover")
            if found.get("proofStopsAt") != "service":
                raise SystemExit(f"unexpected discovery answer: {found}")
            if client.send("discover", auth="none")[0] != 401:
                raise SystemExit("a call with no secret was not refused")
            if client.connections() != []:
                raise SystemExit("a new state directory lists connections")
        except ConnectError as e:
            raise SystemExit(f"the service did not answer: {e}")
        finally:
            service.terminate()
            try:
                code = service.wait(timeout=10)
            except subprocess.TimeoutExpired:
                service.kill()
                code = service.wait()
            service.stdout.close()
        if code != 0:
            raise SystemExit(f"the service did not stop cleanly: exit {code}")


def main(argv: list) -> int:
    binary = argv[0] if argv else shutil.which("vta-kit-connect")
    if not binary:
        print("vta-kit-connect is not on PATH: is the wheel installed?", file=sys.stderr)
        return 1
    smoke(binary)
    print(f"ok: {binary} starts, answers, refuses a caller without the secret and stops")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
