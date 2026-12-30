/** A held request asked again: which refusals keep it, which end it, and how long the client waits in between. */
import assert from "node:assert/strict";
import test from "node:test";

import { signTrustTask } from "@openvtc/trust-tasks-proof";

import { FakeVta, createKit, PURPOSE, type Kit } from "../src/testing/index.js";
import { VirtualClock, type Doc } from "../src/index.js";
import { URI } from "../src/tasks.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const] };
const HOUR = 3600;

interface World {
  clock: VirtualClock;
  vta: FakeVta;
  kit: Kit;
  id: never;
  /** The VTA answers the request with this refusal, until it is called with none. */
  refuse: (payload?: object) => void;
  asked: () => number;
}

/** A request the person has not decided, a minute old: the first next step's wait is over. */
async function held(): Promise<World> {
  const clock = new VirtualClock(Date.parse("2026-11-25T10:00:00Z"));
  const vta = new FakeVta(clock);
  const kit = createKit({ vta, clock });
  const c = await kit.client.requestAccess({ ...REQUEST, target: { vta: vta.did } });
  assert.equal(c.state, "pending");
  await kit.provider.advance(60);
  const real = vta.handle.bind(vta);
  let refusal: object | undefined;
  let count = 0;
  vta.handle = async (doc: Doc) => {
    if (doc.type === URI.request) count++;
    const answer = await real(doc);
    if (doc.type !== URI.request || refusal === undefined) return answer;
    const { proof: _proof, ...rest } = answer;
    return signTrustTask({ ...rest, type: "https://trusttasks.org/spec/trust-task-error/0.7", payload: refusal } as Doc, vta.signer, { created: new Date(clock.now()) }) as Doc;
  };
  return { clock, vta, kit, id: c.id as never, refuse: (p) => void (refusal = p), asked: () => count };
}
const says = (code: string, reason?: string) => (e: { code?: string; reason?: string }) => e.code === code && e.reason === reason;

for (const payload of [
  { code: "unavailable", retryable: true },
  { code: "unavailable", retryable: false },
  { code: "internalError", retryable: false },
  { code: "indeterminate", retryable: false },
  { code: "permissionDenied", retryable: true },
  { code: "unsupportedVersion", retryable: true },
  { code: "hcp/grants/request:somethingNew", retryable: true },
]) {
  test(`${payload.code}, retryable ${payload.retryable}: the request stays held`, async () => {
    const w = await held();
    w.refuse(payload);
    await assert.rejects(w.kit.client.waitForGrant(w.id), says("subject-unavailable"));
    assert.equal(w.kit.client.connections()[0]?.state, "pending");
    w.refuse();
    await w.kit.provider.decide(w.id, "approve");
    assert.equal((await w.kit.client.waitForGrant(w.id)).state, "granted");
    assert.equal((await w.kit.client.query(w.id, { purpose: PURPOSE })).entries.length, 2);
  });
}

for (const [code, first] of [
  ["malformedRequest", "malformed-request"],
  ["unsupportedVersion", "unsupported-version"],
  ["hcp/grants/request:managementClientNotConfigured", "not-connected"],
  ["taskFailed", "not-connected"],
  ["hcp/grants/request:somethingNew", "not-connected"],
] as const) {
  test(`${code}: the request ends, and the caller can tell`, async () => {
    const w = await held();
    w.refuse({ code, retryable: false });
    await assert.rejects(w.kit.client.waitForGrant(w.id), says(first, first === "not-connected" ? "denied" : undefined));
    assert.equal(w.kit.client.connections()[0]?.endedReason, "denied");
    await assert.rejects(w.kit.client.waitForGrant(w.id), says("not-connected", "denied"));
    assert.equal(w.asked(), 1, "an ended request is not sent again");
  });
}

for (const [payload, code, reason] of [
  [{ code: "unavailable", retryable: true }, "subject-unavailable", undefined],
  [{ code: "internalError", retryable: false }, "subject-unavailable", undefined],
  [{ code: "permissionDenied", retryable: true }, "subject-unavailable", undefined],
  [{ code: "malformedRequest", retryable: false }, "malformed-request", undefined],
  [{ code: "unsupportedVersion", retryable: false }, "unsupported-version", undefined],
  [{ code: "hcp/grants/request:managementClientNotConfigured", retryable: false }, "not-connected", "denied"],
  [{ code: "hcp/grants/request:somethingNew", retryable: false }, "not-connected", "denied"],
] as const) {
  test(`a first request answered with ${payload.code}, retryable ${payload.retryable}, fails with ${code} and leaves no connection`, async () => {
    const w = await held();
    w.refuse(payload);
    await assert.rejects(w.kit.client.requestAccess({ ...REQUEST, target: { vta: w.vta.did } }), says(code, reason));
    assert.equal(w.kit.client.connections().length, 1, "the one asked for before");
  });
}

test("a first request that is put off says for how long", async () => {
  const w = await held();
  w.refuse({ code: "unavailable", retryable: true, retryAfter: new Date(w.clock.now() + 90_000).toISOString() });
  await assert.rejects(w.kit.client.requestAccess({ ...REQUEST, target: { vta: w.vta.did } }), (e: { code?: string; retryAfter?: number }) => e.code === "rate-limited" && e.retryAfter === 90);
});

test("a decline still reads as the person's no", async () => {
  const w = await held();
  w.refuse({ code: "permissionDenied", retryable: false });
  await assert.rejects(w.kit.client.waitForGrant(w.id), says("declined"));
  assert.equal(w.kit.client.connections()[0]?.endedReason, "declined");
});

test("a provider that keeps refusing for now is asked less and less often", async () => {
  const w = await held();
  w.refuse({ code: "unavailable", retryable: true });
  const from = w.clock.now();
  const at: number[] = [];
  while (w.clock.now() - from < HOUR * 1000) {
    const before = w.asked();
    // The call waits for its second, and answers `pending` when the next send is later.
    const answer = await w.kit.client.waitForGrant(w.id, { timeoutSeconds: 1 }).catch((e: { code?: string }) => e);
    if (w.asked() > before) {
      assert.equal((answer as { code?: string }).code, "subject-unavailable");
      at.push((w.clock.now() - from) / 1000);
      assert.ok(at.length <= 20, "asked again without waiting");
    } else assert.equal((answer as { state?: string }).state, "pending");
  }
  assert.deepEqual(at.slice(0, 11), [0, 1, 3, 7, 15, 31, 63, 127, 255, 511, 811]);
  assert.equal(at.length, 20);
});

test("the provider's next step starts the count again", async () => {
  const w = await held();
  const wait = async (seconds: number): Promise<void> => {
    await assert.rejects(w.kit.client.waitForGrant(w.id), says("subject-unavailable"));
    const asked = w.asked();
    assert.equal((await w.kit.client.waitForGrant(w.id, { timeoutSeconds: seconds - 0.5 })).state, "pending");
    assert.equal(w.asked(), asked, `nothing is sent before ${seconds} seconds`);
    await w.kit.provider.advance(0.5);
  };
  w.refuse({ code: "unavailable", retryable: true });
  await wait(1);
  await wait(2);
  await wait(4);
  w.refuse();
  assert.equal((await w.kit.client.waitForGrant(w.id, { timeoutSeconds: 0 })).state, "pending");
  await w.kit.provider.advance(1);
  w.refuse({ code: "unavailable", retryable: true });
  await wait(1);
  await wait(2);
});

test("the provider's retryAfter is waited for, an hour at most", async () => {
  const w = await held();
  const at = (seconds: number): string => new Date(w.clock.now() + seconds * 1000).toISOString();
  const limited = (seconds: number) => (e: { code?: string; retryAfter?: number }) => e.code === "rate-limited" && e.retryAfter === seconds;
  w.refuse({ code: "unavailable", retryable: true, retryAfter: at(90) });
  await assert.rejects(w.kit.client.waitForGrant(w.id), limited(90));
  assert.equal((await w.kit.client.waitForGrant(w.id, { timeoutSeconds: 60 })).state, "pending");
  assert.equal(w.asked(), 1);
  w.refuse({ code: "unavailable", retryable: true, retryAfter: at(10 * 24 * HOUR) });
  await assert.rejects(w.kit.client.waitForGrant(w.id), limited(HOUR));
  assert.equal(w.asked(), 2, "sent once the 90 seconds were over");
});
