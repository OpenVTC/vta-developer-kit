"""The connect service's local API as methods. One `POST /v1/<operation>` each, JSON in and out."""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterable, Optional

DEFAULT_TIMEOUT = 60.0
# How much longer than a long poll's own wait the HTTP call allows the service to answer.
WAIT_MARGIN = 15.0


class ConnectError(Exception):
    """A failure the service reported, in the interface's terms.

    `code` is one of the interface's error codes (`spec/errors.json`) or `unauthorized`; `reason` is set for
    `not-connected`; `retry_after` for `rate-limited`. The message is the interface's fixed text for the code.
    """

    def __init__(self, code: str, message: str = "", reason: Optional[str] = None,
                 retry_after: Optional[int] = None, status: int = 0):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code
        self.message = message
        self.reason = reason
        self.retry_after = retry_after
        self.status = status


def _error_of(status: int, body: Any) -> ConnectError:
    err = body.get("error") if isinstance(body, dict) else None
    if not isinstance(err, dict):
        return ConnectError("unreachable", f"the connect service answered {status}", status=status)
    return ConnectError(err.get("code", "unreachable"), err.get("message", ""), err.get("reason"),
                        err.get("retryAfter"), status)


def _is_loopback(url: str) -> bool:
    """Whether `url` is plain HTTP to `localhost` or a loopback address: the host is parsed, not matched as a prefix."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "http" or parts.username is not None or parts.password is not None:
        return False
    if parts.hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(parts.hostname or "").is_loopback
    except ValueError:
        return False


class ConnectClient:
    """A client of one connect service.

    `base_url` is the service's loopback URL and `secret` the bearer secret it was configured with. Neither is logged.
    """

    def __init__(self, base_url: str, secret: str, timeout: float = DEFAULT_TIMEOUT):
        if not _is_loopback(base_url):
            # The service serves loopback only; a URL that is not one is a mistake, and the secret would cross a network.
            raise ValueError("the connect service is on loopback: use a http://127.0.0.1:<port> URL")
        self._base = base_url.rstrip("/")
        self._secret = secret
        self._timeout = timeout

    @classmethod
    def from_env(cls) -> "ConnectClient":
        """From `VTA_CONNECT_URL` and `VTA_CONNECT_SECRET`, or `VTA_CONNECT_SECRET_FILE` (the file the service
        reads with `--secret-file`)."""
        path = os.environ.get("VTA_CONNECT_SECRET_FILE")
        if path and "VTA_CONNECT_SECRET" not in os.environ:
            with open(path, encoding="utf-8") as f:
                return cls(os.environ["VTA_CONNECT_URL"], f.read().strip())
        return cls(os.environ["VTA_CONNECT_URL"], os.environ["VTA_CONNECT_SECRET"])

    def __repr__(self) -> str:
        return f"ConnectClient({self._base!r})"

    # ── The primitive ───────────────────────────────────────────────────────

    def send(self, op: str, body: Any = None, *, method: str = "POST", auth: str = "good",
             raw: Optional[bytes] = None, timeout: Optional[float] = None) -> "tuple[int, Any]":
        """One call, answered as (status, JSON body) whatever the status. `auth` is `good`, `none` or `wrong`
        (the last two are for tests of the service)."""
        data = raw if raw is not None else (json.dumps(body if body is not None else {}).encode()
                                            if method == "POST" else None)
        req = urllib.request.Request(f"{self._base}/v1/{op}", data=data, method=method)
        req.add_header("Content-Type", "application/json")
        if auth == "good":
            req.add_header("Authorization", f"Bearer {self._secret}")
        elif auth == "wrong":
            req.add_header("Authorization", "Bearer not-the-secret-0123456789-abcdef")
        try:
            try:
                with urllib.request.urlopen(req, timeout=timeout or self._timeout) as resp:
                    status, text = resp.status, resp.read()
            except urllib.error.HTTPError as e:
                # Reading an error's body can fail too, so this is inside the outer `try`.
                with e:
                    status, text = e.code, e.read()
        except urllib.error.URLError as e:
            raise ConnectError("unreachable", f"the connect service is not reachable: {e.reason}") from None
        except (OSError, http.client.HTTPException) as e:
            # A read that times out or a dropped connection is not a URLError.
            raise ConnectError("unreachable", f"the connect service did not answer: {type(e).__name__}") from None
        try:
            return status, json.loads(text) if text else None
        except ValueError:
            return status, None

    def call(self, op: str, body: Optional[dict] = None, *, timeout: Optional[float] = None) -> Any:
        """One operation: the result, or a `ConnectError`."""
        status, answer = self.send(op, body, timeout=timeout)
        if status != 200:
            raise _error_of(status, answer)
        return answer

    def _long_poll(self, wait_seconds: int) -> float:
        """The HTTP timeout for a call the service holds open for up to `wait_seconds`."""
        return max(self._timeout, wait_seconds + WAIT_MARGIN)

    # ── The interface ───────────────────────────────────────────────────────

    def request_access(self, vta: str, label: str, categories: Iterable[str], purposes: Iterable[str],
                       actions: Iterable[str] = ("read",)) -> dict:
        """Ask the person, through their VTA. Returns a pending connection; see `wait_for_grant`."""
        return self.call("requestAccess", {"target": {"vta": vta}, "label": label, "categories": list(categories),
                                           "purposes": list(purposes), "actions": list(actions)})

    def request_access_persistent(self, vta: str, label: str, categories: Iterable[str], purposes: Iterable[str],
                                  actions: Iterable[str] = ("read",)) -> dict:
        """Ask for a connection to keep. The person decides separately whether to keep it: the granted connection says
        `persistent: true` if they did, and is otherwise an ordinary temporary one. An approval without that choice stays
        `pending` until the VTA's election window closes (10 minutes after the request by default)."""
        return self.call("requestAccessPersistent", {"target": {"vta": vta}, "label": label,
                                                     "categories": list(categories), "purposes": list(purposes),
                                                     "actions": list(actions)})

    def wait_for_grant(self, connection: str, timeout_seconds: int = 30) -> dict:
        """Wait for the person's decision. Still `pending` when they have not decided: call again."""
        return self.call("waitForGrant", {"connection": connection, "timeoutSeconds": timeout_seconds},
                         timeout=self._long_poll(timeout_seconds))

    def query(self, connection: str, purpose: str, category: Optional[str] = None) -> dict:
        body: dict = {"connection": connection, "purpose": purpose}
        if category is not None:
            body["category"] = category
        return self.call("query", body)

    def get_entry(self, connection: str, ref: str, purpose: str) -> dict:
        return self.call("getEntry", {"connection": connection, "ref": ref, "purpose": purpose})

    def create_entry(self, connection: str, category: str, value: str, purpose: str, idempotency_key: str) -> dict:
        return self.call("createEntry", {"connection": connection, "category": category, "value": value,
                                         "purpose": purpose, "idempotencyKey": idempotency_key})

    def revise_entry(self, connection: str, ref: str, value: str, purpose: str, expected_version: int) -> dict:
        return self.call("reviseEntry", {"connection": connection, "ref": ref, "value": value, "purpose": purpose,
                                         "expectedVersion": expected_version})

    def withdraw_entry(self, connection: str, ref: str, purpose: str) -> None:
        self.call("withdrawEntry", {"connection": connection, "ref": ref, "purpose": purpose})

    def read_grant(self, connection: str) -> dict:
        return self.call("readGrant", {"connection": connection})

    def relinquish(self, connection: str) -> None:
        self.call("relinquish", {"connection": connection})

    def report_sharing(self, connection: str, entry_ref: str, recipient: str, purpose: str) -> None:
        self.call("reportSharing", {"connection": connection, "entryRef": entry_ref, "recipient": recipient,
                                    "purpose": purpose})

    def confirm(self, connection: str) -> dict:
        """The visitor confirmed what arrived. Until then reads are display only and writes are refused."""
        return self.call("confirm", {"connection": connection})

    def connections(self) -> "list[dict]":
        return self.call("connections")["connections"]

    # ── Events ──────────────────────────────────────────────────────────────

    def subscribe(self) -> int:
        """Start listening: the cursor to pass to `events`."""
        return self.call("onEvent")["cursor"]

    def events(self, after: int, wait_seconds: int = 0) -> "tuple[list[dict], int]":
        """The events after `after` (waiting up to `wait_seconds` for one), and the cursor to ask from next."""
        out = self.call("onEvent", {"after": after, "waitSeconds": wait_seconds},
                        timeout=self._long_poll(wait_seconds))
        return out["events"], out["cursor"]
