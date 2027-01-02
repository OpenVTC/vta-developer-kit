"""The Python example against the running service and a fake VTA: connect, survive a restart, be revoked."""

import contextlib
import functools
import hashlib
import io
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import example  # noqa: E402
from rig import Rig  # noqa: E402
from vta_connect import ConnectClient, ConnectError  # noqa: E402


class Example(unittest.TestCase):
    def setUp(self):
        self.rig = Rig()
        self.addCleanup(self.rig.close)
        self.client = self.rig.client
        self.state = Path(tempfile.mkdtemp()) / "connection.json"

    def connect_and_approve(self):
        conn = self.client.request_access(self.rig.vta_did, "Trip planner", [example.CATEGORY], [example.PURPOSE], ["read", "write"])
        self.assertEqual(conn["state"], "pending")
        self.assertEqual(conn["label"], "Trip planner")   # the caller's label, as the interface says
        self.assertRegex(conn["matchNumber"], "^[0-9]{4}$")
        self.assertFalse(conn["confirmed"])
        self.rig.control("decide", {"index": 0, "decision": "approve"})
        return self.client.wait_for_grant(conn["id"], 10)

    def test_the_number_is_the_one_a_wallet_computes_from_what_the_vta_received(self):
        for ask in (self.client.request_access, self.client.request_access_persistent):
            conn = ask(self.rig.vta_did, "Trip planner", [example.CATEGORY], [example.PURPOSE], ["read"])
            thread, issuer = self.rig.state()["held"][-1]
            digest = hashlib.sha256(thread.encode() + b"\0" + issuer.encode()).digest()
            self.assertEqual(conn["matchNumber"], f"{int.from_bytes(digest[:4], 'big') % 10000:04d}")
            self.assertEqual(self.client.connections()[-1]["matchNumber"], conn["matchNumber"])
        self.rig.control("decide", {"index": 0, "decision": "approve"})
        first = self.client.connections()[0]["id"]
        self.assertNotIn("matchNumber", self.client.wait_for_grant(first, 10))

    def test_connects_shows_what_arrived_and_waits_for_the_confirm(self):
        conn = self.connect_and_approve()
        self.assertEqual(conn["state"], "granted")
        shown = example.show(self.client, conn)
        self.assertTrue(shown["displayOnly"])
        self.assertTrue(shown["entries"])
        with self.assertRaises(ConnectError) as refused:
            self.client.create_entry(conn["id"], example.CATEGORY, "x", example.PURPOSE, "k1")
        self.assertEqual((refused.exception.code, refused.exception.reason), ("not-connected", "unconfirmed"))
        self.assertEqual(self.rig.state()["writes"], 0)    # nothing reached the VTA
        self.assertTrue(self.client.confirm(conn["id"])["confirmed"])
        self.assertFalse(example.show(self.client, conn)["displayOnly"])
        entry = self.client.create_entry(conn["id"], example.CATEGORY, "Window seat", example.PURPOSE, "k1")
        self.assertEqual(entry["version"], 1)

    def test_goes_on_waiting_while_the_vta_cannot_be_reached(self):
        pauses, asked = [], []
        real = self.client.wait_for_grant

        def wait_for_grant(connection, timeout_seconds=30):
            if not asked:
                self.rig.control("setReachable", {"value": False})   # goes away while the person decides
            asked.append(connection)
            return real(connection, timeout_seconds)

        def sleep(seconds):
            pauses.append(seconds)
            if len(pauses) == 2:
                self.rig.control("setReachable", {"value": True})
                self.rig.control("decide", {"index": 0, "decision": "approve"})

        self.client.wait_for_grant = wait_for_grant
        conn = example.connect(self.client, self.rig.vta_did, self.state, 10, sleep=sleep)
        self.assertEqual((conn["state"], pauses), ("granted", [1, 2]))
        self.assertEqual(set(asked), {conn["id"]})             # the same request all along
        self.assertEqual(self.rig.state()["requests"], 1)

    def test_survives_a_restart_of_the_service_and_of_the_application(self):
        # the application's own flow, with its id kept in a file
        first = self.client.request_access(self.rig.vta_did, "Trip planner", [example.CATEGORY], [example.PURPOSE])
        self.state.write_text(json.dumps({"connection": first["id"]}))
        self.rig.control("decide", {"index": 0, "decision": "approve"})
        self.client.wait_for_grant(first["id"], 10)
        self.client.confirm(first["id"])
        self.rig.restart()                                     # a crash of the service
        client = ConnectClient(self.rig.base, "test-secret-0123456789-abcdefghij")
        again = example.resume(client, self.state)            # a new program run, the same id from its file
        self.assertEqual((again["id"], again["state"], again["confirmed"]), (first["id"], "granted", True))
        self.assertFalse(example.show(client, again)["displayOnly"])
        self.assertEqual(self.rig.state()["requests"], 1)      # no second request: the grant came back, not a new one

    def test_a_revocation_ends_it_and_is_told(self):
        conn = self.connect_and_approve()
        self.client.confirm(conn["id"])
        cursor = self.client.subscribe()
        self.rig.control("revoke", {"index": 0})
        events, cursor = self.client.events(cursor, 5)
        self.assertEqual([(e["type"], e["connection"]) for e in events], [("revoked", conn["id"])])
        with self.assertRaises(ConnectError) as ended:
            self.client.query(conn["id"], example.PURPOSE)
        self.assertEqual(ended.exception.code, "revoked")
        self.assertEqual(self.client.connections()[0]["endedReason"], "revoked")

    def test_a_revocation_while_the_service_was_down_ends_it_after_the_restart(self):
        conn = self.connect_and_approve()
        self.client.confirm(conn["id"])
        self.rig.stop()
        self.rig.control("revoke", {"index": 0, "wait": False})
        self.rig.start()
        client = ConnectClient(self.rig.base, "test-secret-0123456789-abcdefghij")
        with self.assertRaises(ConnectError) as ended:
            client.query(conn["id"], example.PURPOSE)
        self.assertEqual(ended.exception.code, "revoked")

    def run_example(self, *argv):
        """The example's command line, with its state file and this rig's service."""
        out = io.StringIO()
        with mock.patch.object(example.ConnectClient, "from_env", return_value=ConnectClient(
                self.rig.base, "test-secret-0123456789-abcdefghij")), \
                mock.patch.object(example, "resume", functools.partial(example.resume, state=self.state)), \
                contextlib.redirect_stdout(out):
            code = example.main(list(argv))
        return code, out.getvalue().strip()

    def test_show_says_how_a_connection_ended_also_after_a_restart(self):
        conn = self.connect_and_approve()
        self.state.write_text(json.dumps({"connection": conn["id"]}))
        self.client.confirm(conn["id"])
        cursor = self.client.subscribe()
        self.rig.control("revoke", {"index": 0})
        self.client.events(cursor, 5)
        self.assertEqual(self.run_example("show"), (1, "not connected: revoked"))
        self.rig.restart()
        self.assertEqual(self.run_example("show"), (1, "not connected: revoked"))

    def test_a_connection_the_service_does_not_know_is_said_in_words(self):
        self.state.write_text(json.dumps({"connection": "no-such-connection"}))
        for step in ("show", "confirm"):
            self.assertEqual(self.run_example(step), (1, example.NOT_KNOWN))

    # ── A grant to keep ──────────────────────────────────────────────────

    def keep(self, decision="approve-persistent"):
        conn = self.client.request_access_persistent(self.rig.vta_did, "Trip planner", [example.CATEGORY],
                                                     [example.PURPOSE], ["read"])
        self.rig.control("decide", {"index": 0, "decision": decision})
        conn = self.client.wait_for_grant(conn["id"], 10)
        self.client.confirm(conn["id"])
        return conn

    def test_a_kept_grant_has_no_end_and_outlives_a_day_and_a_restart(self):
        conn = self.keep()
        self.assertTrue(conn["persistent"])
        self.assertNotIn("expiresAt", conn)
        self.assertNotIn("expiresAt", self.client.read_grant(conn["id"]))
        self.rig.restart()                                # it kept no token: the first use renews with the client's key
        self.client = self.rig.client                     # a restart listens on a new port
        self.assertTrue(self.client.query(conn["id"], example.PURPOSE)["entries"])
        again = self.client.connections()[0]
        self.assertEqual((again["id"], again["state"], again["confirmed"], again["persistent"]),
                         (conn["id"], "granted", True, True))
        self.assertEqual(self.rig.state()["requests"], 1)
        self.assertEqual(len(self.rig.tokens()), 2)       # the first, and the renewed one

    def test_a_kept_grant_revoked_while_the_service_was_down_ends(self):
        conn = self.keep()
        self.rig.stop()
        self.rig.control("revoke", {"index": 0, "wait": False})
        self.rig.start()
        self.client = self.rig.client
        with self.assertRaises(ConnectError) as ended:
            self.client.query(conn["id"], example.PURPOSE)
        self.assertEqual(ended.exception.code, "revoked")

    def refused_for_now_at_the_restart(self):
        """A kept grant whose renewal at the restart was refused `unavailable`, once the library will ask again."""
        conn = self.keep()
        self.rig.stop()
        self.rig.control("failNext", {"code": "subject-unavailable"})
        self.rig.start()                                  # the check of the kept grant is refused
        self.client = self.rig.client
        listed = self.client.connections()[0]
        self.assertEqual((listed["id"], listed["state"], listed["persistent"]), (conn["id"], "granted", True))
        self.assertEqual(len(self.rig.tokens()), 1)       # nothing was renewed
        time.sleep(1.5)                                   # the library's first wait is 1 s
        return conn

    def test_a_renewal_refused_for_now_keeps_the_grant_also_across_a_restart(self):
        conn = self.refused_for_now_at_the_restart()
        self.rig.control("failNext", {"code": "subject-unavailable"})
        with self.assertRaises(ConnectError) as refused:
            self.client.query(conn["id"], example.PURPOSE)
        self.assertEqual(refused.exception.code, "subject-unavailable")
        self.assertEqual(self.client.connections()[0]["state"], "granted")
        self.rig.restart()                                # the record outlived two refusals
        self.client = self.rig.client
        self.assertTrue(self.client.query(conn["id"], example.PURPOSE)["entries"])
        self.assertEqual(self.client.connections()[0]["state"], "granted")
        self.assertEqual(self.rig.state()["requests"], 1)

    def test_a_refused_renewal_that_is_final_says_the_grant_expired_on_that_very_call(self):
        for code in ("renewalLapsed", "grantExpired", "permissionDenied"):
            with self.subTest(code):
                self.rig.close()
                self.rig = Rig()
                self.client = self.rig.client
                conn = self.refused_for_now_at_the_restart()
                self.rig.control("failNext", {"code": code})
                for _ in range(2):                        # the call that learns it, and every later one
                    with self.assertRaises(ConnectError) as ended:
                        self.client.query(conn["id"], example.PURPOSE)
                    self.assertEqual(ended.exception.code, "expired")
                self.assertEqual(self.client.connections()[0]["endedReason"], "expired")

    def test_a_renewal_is_told_as_an_event(self):
        conn = self.keep()
        self.rig.restart()
        self.client = self.rig.client
        self.assertTrue(self.client.query(conn["id"], example.PURPOSE)["entries"])
        events, _ = self.client.events(0)
        self.assertIn(("renewed", conn["id"]), [(e["type"], e["connection"]) for e in events])

    def test_a_kept_grant_with_an_end_of_its_own_ends_then(self):
        conn = self.client.request_access_persistent(self.rig.vta_did, "Trip planner", [example.CATEGORY],
                                                     [example.PURPOSE], ["read"])
        self.rig.control("decide", {"index": 0, "decision": "approve-persistent", "expiresInSeconds": 48 * 3600})
        conn = self.client.wait_for_grant(conn["id"], 10)
        self.assertTrue(conn["persistent"])
        self.assertIn("expiresAt", conn)
        self.assertEqual(self.client.read_grant(conn["id"])["expiresAt"], conn["expiresAt"])
        self.rig.control("advance", {"seconds": 25 * 3600})           # past a temporary grant's limit
        self.assertEqual(self.client.connections()[0]["state"], "granted")
        self.rig.control("advance", {"seconds": 24 * 3600})
        with self.assertRaises(ConnectError) as ended:
            self.client.query(conn["id"], example.PURPOSE)
        self.assertEqual(ended.exception.code, "expired")

    def approved_and_not_elected(self):
        """A grant to keep, approved and left waiting for the election for 400 seconds: still pending."""
        conn = self.client.request_access_persistent(self.rig.vta_did, "Trip planner", [example.CATEGORY],
                                                     [example.PURPOSE], ["read"])
        self.rig.control("decide", {"index": 0, "decision": "approve"})
        self.rig.control("advance", {"seconds": 400})     # past the 300 s hold a temporary request has
        time.sleep(1.5)                                   # the library resubmits no sooner than the VTA's 1 s
        self.assertEqual(self.client.wait_for_grant(conn["id"], 2)["state"], "pending")   # asked, and still held
        return conn

    def test_a_grant_the_person_does_not_keep_is_temporary_from_electby(self):
        conn = self.approved_and_not_elected()
        self.rig.control("advance", {"seconds": 200})     # 600 s: the VTA's electBy
        time.sleep(1.5)
        conn = self.client.wait_for_grant(conn["id"], 10)
        self.assertEqual(conn["state"], "granted")
        self.assertNotIn("persistent", conn)
        self.assertIn("expiresAt", conn)

    def test_an_election_after_400_seconds_keeps_the_grant(self):
        conn = self.approved_and_not_elected()
        self.rig.control("decide", {"index": 0, "decision": "elect"})
        time.sleep(1.5)
        conn = self.client.wait_for_grant(conn["id"], 10)
        self.assertEqual((conn["state"], conn["persistent"]), ("granted", True))
        self.assertNotIn("expiresAt", conn)

    def test_a_grant_to_keep_nobody_decides_expires_at_the_hold(self):
        conn = self.client.request_access_persistent(self.rig.vta_did, "Trip planner", [example.CATEGORY],
                                                     [example.PURPOSE], ["read"])
        self.rig.control("advance", {"seconds": 301})
        time.sleep(1.5)
        with self.assertRaises(ConnectError) as gone:
            self.client.wait_for_grant(conn["id"], 5)     # the VTA's answer ends it
        self.assertEqual(gone.exception.code, "expired")
        ended = self.client.connections()[0]
        self.assertEqual((ended["state"], ended["endedReason"]), ("ended", "expired"))

    def test_the_plain_request_stays_temporary_only(self):
        status, body = self.client.send("requestAccess", {
            "target": {"vta": self.rig.vta_did}, "label": "x", "categories": [example.CATEGORY],
            "purposes": [example.PURPOSE], "actions": ["read"], "grantType": "persistent"})
        self.assertEqual((status, body["error"]["code"]), (501, "not-supported"))
        status, body = self.client.send("requestAccessPersistent", {
            "target": {"vta": self.rig.vta_did}, "label": "x", "categories": [example.CATEGORY],
            "purposes": [example.PURPOSE], "actions": ["read"], "grantType": "temporary"})
        self.assertEqual((status, body["error"]["code"]), (400, "malformed-request"))

    def test_a_caller_with_no_secret_or_a_wrong_one_is_refused(self):
        for secret in ("", "not-the-secret-0123456789-abcdef"):
            bad = ConnectClient(self.rig.base, secret)
            status, body = bad.send("connections", {}, auth="wrong" if secret else "none")
            self.assertEqual((status, body["error"]["code"]), (401, "unauthorized"))
            with self.assertRaises(ConnectError) as e:
                ConnectClient(self.rig.base, secret).call("connections")
            self.assertEqual(e.exception.code, "unauthorized")

    def test_the_client_refuses_a_url_that_is_not_loopback(self):
        for url in ("http://192.0.2.5:7878", "http://example.com", "https://example.com", "https://127.0.0.1:7878",
                    "http://localhost.example.com", "http://127.0.0.1.example.com", "http://127.example.com",
                    "http://localhost@example.com", "http://example.com@127.0.0.1", "127.0.0.1:7878"):
            with self.subTest(url), self.assertRaises(ValueError):
                ConnectClient(url, "s" * 30)
        for url in ("http://127.0.0.1:7878", "http://127.1.2.3:7878/", "http://localhost:7878", "http://[::1]:7878"):
            ConnectClient(url, "s" * 30)

    def test_no_token_is_anywhere_the_application_or_a_log_can_see(self):
        conn = self.connect_and_approve()
        self.client.confirm(conn["id"])
        answers = [json.dumps(x) for x in (self.client.query(conn["id"], example.PURPOSE), self.client.read_grant(conn["id"]),
                                           self.client.connections(), self.client.get_entry(conn["id"], "hcp-ref-0001", example.PURPOSE))]
        self.rig.restart()
        tokens = self.rig.tokens()
        self.assertEqual(len(tokens), 1)
        haystack = answers + [self.rig.logs()] + [b.decode("latin-1") for b in self.rig.state_files()]
        for t in tokens:
            self.assertTrue(all(t not in h for h in haystack))


class Answers:
    """A client whose `wait_for_grant` gives these answers in turn, the last one again and again."""

    def __init__(self, *answers):
        self.answers = list(answers)

    def request_access(self, *_):
        return {"id": "c1", "state": "pending", "matchNumber": "0042"}

    def wait_for_grant(self, *_):
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


class Waiting(unittest.TestCase):
    def connect(self, *answers):
        self.pauses = []
        state = Path(tempfile.mkdtemp()) / "connection.json"
        with contextlib.redirect_stderr(io.StringIO()) as self.said:
            return example.connect(Answers(*answers), "did:web:vta.example.com", state, sleep=self.pauses.append)

    def test_shows_the_number_before_it_waits(self):
        said_when_asked = []

        class Waits(Answers):
            def wait_for_grant(inner, *_):
                said_when_asked.append(sys.stderr.getvalue())
                return super().wait_for_grant()

        state = Path(tempfile.mkdtemp()) / "connection.json"
        with contextlib.redirect_stderr(io.StringIO()):
            example.connect(Waits({"id": "c1", "state": "granted"}), "did:web:vta.example.com", state)
        self.assertIn("type: 0042", said_when_asked[0])

    def test_waits_as_told_and_longer_each_time_when_not_told(self):
        busy, granted = ConnectError("subject-unavailable"), {"id": "c1", "state": "granted"}
        self.assertEqual(self.connect(ConnectError("rate-limited", retry_after=40), busy, busy, granted), granted)
        self.assertEqual(self.pauses, [40, 2, 4])
        self.connect(busy, busy, {"id": "c1", "state": "pending"}, busy, granted)
        self.assertEqual(self.pauses, [1, 2, 1])               # an answer starts the count again

    def test_stops_at_once_on_a_failure_that_lasts(self):
        for code, reason in (("not-connected", "denied"), ("malformed-request", None), ("unsupported-version", None),
                             ("declined", None), ("expired", None), ("unauthorized", None)):
            with self.assertRaises(ConnectError) as ended:
                self.connect(ConnectError(code, reason=reason))
            self.assertEqual((ended.exception.code, self.pauses), (code, []))

    def test_does_not_wait_for_ever(self):
        with self.assertRaises(ConnectError):
            self.connect(ConnectError("unreachable"))
        self.assertTrue(600 <= sum(self.pauses) < 700, self.pauses)


if __name__ == "__main__":
    unittest.main()
