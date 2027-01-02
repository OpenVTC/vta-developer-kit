#!/usr/bin/env python3
"""A Python application on the connect service: connect to a person's VTA, show what arrived, keep the connection
across a restart, and notice when the person revokes it. Standard library only.

    VTA_CONNECT_URL=http://127.0.0.1:7878 VTA_CONNECT_SECRET=... python3 example.py connect <vta-did>
    ... python3 example.py show        # after a restart of this program or of the service

The application keeps one thing: the connection id, in `connection.json`. It is not a token and opens nothing.
"""

import json
import os
import sys
import time
from pathlib import Path

from vta_connect import ConnectClient, ConnectError

PURPOSE = "https://purposes.example/travel-booking"
# What to ask to read. A VTA answers only with entries filed under it (Tessero Keyring files a person's notes under
# `general_preferences`), so set the variable to see what your VTA actually holds.
CATEGORY = os.environ.get("VTA_EXAMPLE_CATEGORY", "travel_preferences")
STATE = Path("connection.json")
# Errors that pass (spec/errors.md): the request is still open. Every other one is final.
PASSING = ("subject-unavailable", "rate-limited", "unreachable")
# How long to go on when nothing but these comes back, and the longest wait between two tries, in seconds.
PATIENCE, LONGEST_WAIT = 600, 30
# A request still waiting when the service stopped is not kept, nor is anything after the state directory is lost.
NOT_KNOWN = "not connected: the service does not know this connection; ask again with `connect`"


def connect(client: ConnectClient, vta: str, state: Path = STATE, wait_seconds: int = 120, sleep=time.sleep) -> dict:
    """Ask, wait for the person, and keep the id. Returns the connection (granted, not yet confirmed).

    A failure that passes does not end the request: wait as the service says, or a little longer each time, and go on.
    """
    conn = client.request_access(vta, "Trip planner", [CATEGORY], [PURPOSE], ["read"])
    state.write_text(json.dumps({"connection": conn["id"]}))
    if conn["state"] == "pending":
        show_number(conn)
    wait, waited = 1, 0
    while conn["state"] == "pending":
        try:
            conn = client.wait_for_grant(conn["id"], wait_seconds)
            wait, waited = 1, 0
        except ConnectError as e:
            if e.code not in PASSING or waited >= PATIENCE:
                raise
            pause = e.retry_after or wait
            print(f"still waiting ({e.code}); trying again in {pause} s", file=sys.stderr)
            sleep(pause)
            wait, waited = min(wait * 2, LONGEST_WAIT), waited + pause
    return conn


def show_number(conn: dict, out=None) -> None:
    """Tell the person the match number, before waiting: without it some wallets cannot approve."""
    print("Approve the request in your wallet.", file=out or sys.stderr)
    if conn.get("matchNumber"):
        print(f"If it asks for a number, type: {conn['matchNumber']}", file=out or sys.stderr)
    (out or sys.stderr).flush()


def resume(client: ConnectClient, state: Path = STATE) -> dict:
    """After a restart: the same connection by the id kept, as the service lists it (or None if it is gone)."""
    wanted = json.loads(state.read_text())["connection"]
    return next((c for c in client.connections() if c["id"] == wanted), None)


def show(client: ConnectClient, conn: dict) -> dict:
    """What arrived, for the visitor. Display only until they confirm."""
    result = client.query(conn["id"], PURPOSE)
    return {"entries": result["entries"], "displayOnly": result["displayOnly"]}


def main(argv: list) -> int:
    client = ConnectClient.from_env()
    try:
        if argv[:1] == ["connect"] and len(argv) == 2:
            conn = connect(client, argv[1])
            print(json.dumps(show(client, conn), indent=1))
            print("Confirm to use it:  python3 example.py confirm")
        elif argv[:1] == ["confirm"]:
            conn = resume(client)
            if conn is None:
                print(NOT_KNOWN)
                return 1
            print(json.dumps(client.confirm(conn["id"]), indent=1))
        elif argv[:1] == ["show"]:
            conn = resume(client)
            if conn is None:
                print(NOT_KNOWN)
                return 1
            if conn["state"] != "granted":
                print("not connected:", conn.get("endedReason", conn["state"]))
                return 1
            print(json.dumps(show(client, conn), indent=1))
        else:
            print(__doc__)
            return 2
    except ConnectError as e:
        print(f"{e.code}: {e.message}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
