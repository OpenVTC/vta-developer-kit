import assert from "node:assert/strict";
import test from "node:test";

import { matchNumber } from "@vta-developer-kit/interface";

import { createKit } from "../src/testing/index.js";
import type { Leg } from "../src/index.js";

const request = (vta: string) => ({
  target: { vta },
  label: "Trip planner",
  categories: ["travel_preferences"],
  purposes: ["https://purposes.example/travel-booking"],
  actions: ["read" as const],
});

for (const leg of ["tsp", "didcomm"] as Leg[]) {
  test(`over ${leg}: a pending connection's number is what a wallet computes from what the VTA received`, async () => {
    const { client, provider, vta } = createKit({ leg });
    for (const ask of [(r: ReturnType<typeof request>) => client.requestAccess(r), (r: ReturnType<typeof request>) => client.requestAccessPersistent(r)]) {
      const info = await ask(request(vta.did));
      const [thread, hold] = [...vta.holds].at(-1)!;
      assert.equal(info.matchNumber, matchNumber(thread, hold.issuer));
      assert.equal(client.connections().at(-1)?.matchNumber, info.matchNumber);
    }
    const id = client.connections()[0]!.id;
    await provider.decide(id, "approve");
    const granted = await client.waitForGrant(id);
    assert.equal(granted.state, "granted");
    assert.equal(granted.matchNumber, undefined);
    client.close();
  });
}
