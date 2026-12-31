"""Lab case 6, the writing half: ask to read and write, confirm, create (twice with one key), revise, query."""

import json
import sys
import uuid

from vta_connect import ConnectClient, ConnectError

PURPOSE = "https://purposes.example/travel-booking"
CATEGORY = "travel_preferences"


def main(vta: str) -> int:
    client = ConnectClient.from_env()
    try:
        conn = client.request_access(vta, "Trip planner", [CATEGORY], [PURPOSE], ["read", "write"])
        # the driver reads it, as a person would, and checks it against the consent request
        print(f"If your wallet asks for a number, type: {conn['matchNumber']}", file=sys.stderr, flush=True)
        while conn["state"] == "pending":
            conn = client.wait_for_grant(conn["id"], 60)
        client.confirm(conn["id"])
        key = str(uuid.uuid4())
        first = client.create_entry(conn["id"], CATEGORY, "Window seat on night flights", PURPOSE, key)
        again = client.create_entry(conn["id"], CATEGORY, "Window seat on night flights", PURPOSE, key)
        revised = client.revise_entry(conn["id"], first["ref"], "Aisle seat on night flights", PURPOSE, first["version"])
        entries = client.query(conn["id"], PURPOSE)["entries"]
        client.relinquish(conn["id"])
    except ConnectError as e:
        print(f"{e.code}: {e.message}")
        return 1
    mine = [e for e in entries if e["ref"] == first["ref"]]
    print(json.dumps({"sameEntryForOneKey": again["ref"] == first["ref"], "created": first["version"],
                      "revised": revised["version"], "queried": [e["value"] for e in mine],
                      "entries": len(entries)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
