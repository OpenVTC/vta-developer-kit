"""The client's HTTP timeouts, against a service that is slow to answer. Needs no built binary."""

import json
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from vta_connect import ConnectClient, ConnectError  # noqa: E402


class Slow(BaseHTTPRequestHandler):
    delay = 0.6

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        time.sleep(self.delay)
        body = json.dumps({"state": "pending", "events": [], "cursor": 1}).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass  # the client gave up

    def log_message(self, *args):
        pass


class BrokenError(BaseHTTPRequestHandler):
    """An error status whose body never comes."""

    stall = 0.0

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.send_response(503)
        self.send_header("Content-Length", "100")
        self.end_headers()
        time.sleep(self.stall)
        self.close_connection = True

    def log_message(self, *args):
        pass


class StalledError(BrokenError):
    stall = 0.6


def serve(test, handler) -> ConnectClient:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return ConnectClient(f"http://127.0.0.1:{server.server_port}", "secret", timeout=0.2)


class Timeouts(unittest.TestCase):
    def setUp(self):
        self.client = serve(self, Slow)

    def test_an_error_body_that_is_cut_off_or_stalls_is_unreachable(self):
        for handler in (BrokenError, StalledError):
            with self.subTest(handler.__name__), self.assertRaises(ConnectError) as raised:
                serve(self, handler).connections()
            self.assertEqual(raised.exception.code, "unreachable")

    def test_a_long_poll_is_given_its_own_wait(self):
        self.assertEqual(self.client.wait_for_grant("c1", 1)["state"], "pending")
        self.assertEqual(self.client.events(0, 1), ([], 1))

    def test_a_service_that_does_not_answer_is_unreachable(self):
        with self.assertRaises(ConnectError) as raised:
            self.client.connections()
        self.assertEqual(raised.exception.code, "unreachable")


if __name__ == "__main__":
    unittest.main()
