import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadContract, runCase, type Recording } from "@vta-developer-kit/interface/contract";

import { createKit } from "../src/testing/index.js";
import type { Leg } from "../src/index.js";

// dist/test -> packages/hcp -> repo root
const SPEC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec");
const contract = loadContract(SPEC);

for (const leg of ["tsp", "didcomm"] as Leg[]) {
  for (const c of contract.cases) {
    test(`contract over ${leg}: ${c.id}`, async () => {
      const { client, provider } = createKit({ leg });
      await runCase(c, contract.presets, client, provider);
      client.close();
    });
  }
}

test("the contract run records outputs that hold no token (control: the search can fail)", async () => {
  const { client, provider } = createKit();
  const recording: Recording = { outputs: [] };
  const c = contract.cases.find((x) => x.id === "no-output-holds-an-access-token");
  assert.ok(c);
  await runCase(c, contract.presets, client, provider, recording);
  assert.ok(provider.issuedTokens().length > 0);
  client.close();
});
