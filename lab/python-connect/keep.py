"""Lab case 6, a grant to keep: `ask <vta>` asks to keep a connection and reads under it, `check` reads under it again
(after a restart of the service, which kept no token) and says whether the service renewed one."""

import json
import sys
from pathlib import Path

from vta_connect import ConnectClient, ConnectError

PURPOSE = "https://purposes.example/travel-booking"
CATEGORY = "travel_preferences"
STATE = Path("keep.json")


def main(argv: list) -> int:
    client = ConnectClient.from_env()
    try:
        if argv[0] == "ask":
            conn = client.request_access_persistent(argv[1], "Trip planner", [CATEGORY], [PURPOSE], ["read"])
            STATE.write_text(json.dumps({"connection": conn["id"]}))
            # the driver reads it, as a person would, and checks it against the consent request
            print(f"If your wallet asks for a number, type: {conn['matchNumber']}", file=sys.stderr, flush=True)
            while conn["state"] == "pending":
                conn = client.wait_for_grant(conn["id"], 60)
            client.confirm(conn["id"])
        wanted = json.loads(STATE.read_text())["connection"]
        entries = client.query(wanted, PURPOSE)["entries"]
        conn = next(c for c in client.connections() if c["id"] == wanted)
        events, _ = client.events(0)
    except ConnectError as e:
        print(f"{e.code}: {e.message}")
        return 1
    print(json.dumps({"persistent": conn.get("persistent", False), "expiresAt": conn.get("expiresAt"),
                      "renewed": any(e["type"] == "renewed" and e["connection"] == wanted for e in events),
                      "entries": [e["value"] for e in entries]}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
