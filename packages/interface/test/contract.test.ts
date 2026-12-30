import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { coverage, flatten, leakCheck, loadContract, runCase, type Recording } from "../src/contract.js";
import { ERROR_CODES, MESSAGES } from "../src/errors.js";
import { createFake } from "../src/fake.js";

// dist/test -> packages/interface -> repo root
const SPEC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec");
const contract = loadContract(SPEC);

for (const c of contract.cases) {
  test(`contract: ${c.id}`, async () => {
    const { client, provider } = createFake();
    await runCase(c, contract.presets, client, provider);
  });
}

test("the contract covers every operation in spec/operations.json", () => {
  const ops = (JSON.parse(readFileSync(join(SPEC, "operations.json"), "utf8")) as { operations: string[] }).operations;
  const { calls } = coverage(contract);
  assert.deepEqual(ops.filter((o) => !calls.has(o)), []);
});

test("the contract covers every error code in spec/errors.json, and the code lists agree", () => {
  const spec = JSON.parse(readFileSync(join(SPEC, "errors.json"), "utf8")) as { codes: { code: string; message: string }[] };
  assert.deepEqual(spec.codes.map((c) => c.code), [...ERROR_CODES]);
  for (const c of spec.codes) assert.equal(MESSAGES[c.code as keyof typeof MESSAGES], c.message);
  const { errors } = coverage(contract);
  assert.deepEqual(ERROR_CODES.filter((c) => !errors.has(c)), []);
});

test("the contract covers every not-connected reason", () => {
  const spec = JSON.parse(readFileSync(join(SPEC, "errors.json"), "utf8")) as { reasons: string[] };
  const used = new Set<string>();
  for (const c of contract.cases) for (const s of flatten(c.steps, contract.presets)) if (s.expect?.reason) used.add(s.expect.reason);
  assert.deepEqual(spec.reasons.filter((r) => !used.has(r)), []);
});

test("the contract names no Trust Task URI", () => {
  const text = readFileSync(join(SPEC, "contract", "cases.json"), "utf8");
  assert.doesNotMatch(text, /hcp\/[a-z-]+\/[a-z-]*\/?\d|trust-task|\/auth\/oob/);
});

test("control: the no-token check fails when an output holds a token", async () => {
  const { client, provider } = createFake();
  const recording: Recording = { outputs: [] };
  const c = contract.cases.find((x) => x.id === "no-output-holds-an-access-token");
  assert.ok(c);
  await runCase(c, contract.presets, client, provider, recording);
  const tokens = provider.issuedTokens();
  assert.equal(tokens.length, 1);
  assert.throws(() => leakCheck([...recording.outputs, `leak ${tokens[0]}`], tokens, "found"), /found/);
  assert.doesNotThrow(() => leakCheck(recording.outputs, tokens, "found"));
});

test("control: a failing expectation fails the case", async () => {
  const { client, provider } = createFake();
  await assert.rejects(
    runCase({ id: "wrong", steps: [{ preset: "granted" }, { call: "confirm", on: "c1", expect: { error: "revoked" } }] }, contract.presets, client, provider),
    /wanted error revoked/,
  );
});

test("the fake is deterministic: two runs of a case give the same outputs", async () => {
  const run = async () => {
    const { client, provider } = createFake();
    const recording: Recording = { outputs: [] };
    const c = contract.cases.find((x) => x.id === "createEntry-creates-an-entry-that-queries-return");
    assert.ok(c);
    await runCase(c, contract.presets, client, provider, recording);
    return recording.outputs;
  };
  assert.deepEqual(await run(), await run());
});
