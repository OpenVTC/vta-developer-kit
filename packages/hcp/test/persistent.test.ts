/** Step 14: keeping a connection. A persistent grant stores no token and is renewed with the client's key. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { signTrustTask } from "@openvtc/trust-tasks-proof";

import { FakeVta, createKit, PURPOSE, type Kit } from "../src/testing/index.js";
import { RecordStore, SealKey, VirtualClock, type ClientIdentity, type Doc } from "../src/index.js";
import { createIdentity } from "../src/client.js";
import { URI } from "../src/tasks.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const, "write" as const] };
const START = Date.parse("2026-11-25T10:00:00Z");
const HOUR = 3600;
const DAY = 24 * HOUR;
const QUERY = { purpose: PURPOSE };
const key = (): SealKey => new SealKey(new Uint8Array(32).fill(7));
const dirs: string[] = [];
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

interface World {
  clock: VirtualClock;
  vta: FakeVta;
  identity: ClientIdentity;
  dir: string;
}
const world = (): World => {
  const clock = new VirtualClock(START);
  const dir = mkdtempSync(join(tmpdir(), "kit-persistent-"));
  dirs.push(dir);
  return { clock, vta: new FakeVta(clock), identity: createIdentity(new Uint8Array(32).fill(0x21)), dir };
};
const kitOf = (w: World): Kit => createKit({ vta: w.vta, clock: w.clock, identity: w.identity, records: RecordStore.file(w.dir).withSealKey(key()) });

/** A connection asked for as persistent, with the person's election ending as `election`, approved and granted. */
async function keep(w: World, election?: "persistent" | "declined" | "none"): Promise<{ kit: Kit; id: string }> {
  const kit = kitOf(w);
  const c = await kit.client.requestAccessPersistent({ ...REQUEST, target: { vta: w.vta.did } });
  if (election) w.vta.elect(kit.client.threadOf(c.id) as string, election);
  await kit.provider.decide(c.id, "approve");
  const g = await kit.client.waitForGrant(c.id);
  assert.equal(g.state, "granted");
  return { kit, id: c.id };
}
const renewals = (w: World): { issuer?: string; payload: Record<string, unknown> }[] => w.vta.received.filter((d) => d.type === URI.renew) as never;
/** The record as the store holds it, read through the seal. */
function record(w: World, id: string): Record<string, unknown> | undefined {
  const bytes = RecordStore.file(w.dir).withSealKey(key()).get(`hcp-grant:${w.vta.did}:${id}`);
  return bytes === undefined ? undefined : (JSON.parse(bytes.toString("utf8")) as Record<string, unknown>);
}
const rawFile = (w: World): string => readFileSync(join(w.dir, "sessions.json"), "utf8");

test("asks with grantType persistent, and the plain request does not", async () => {
  const w = world();
  const { kit } = await keep(w);
  const asked = w.vta.received.filter((d) => d.type === URI.request).map((d) => (d.payload as { grantType?: string }).grantType);
  assert.ok(asked.length >= 1 && asked.every((g) => g === "persistent"), "every send of the request says persistent");

  const w2 = world();
  const plain = kitOf(w2);
  await plain.client.requestAccess({ ...REQUEST, target: { vta: w2.vta.did } });
  assert.ok(w2.vta.received.every((d) => (d.payload as { grantType?: string }).grantType === undefined));

  // The call says what is asked: another kind contradicts it, and the interface's requestAccess stays temporary only.
  await assert.rejects(kit.client.requestAccessPersistent({ ...REQUEST, grantType: "temporary", target: { vta: w.vta.did } }), (e: { code?: string }) => e.code === "malformed-request");
  await assert.rejects(plain.client.requestAccess({ ...REQUEST, grantType: "persistent", target: { vta: w2.vta.did } }), (e: { code?: string }) => e.code === "not-supported");
  const ok = await kit.client.requestAccessPersistent({ ...REQUEST, grantType: "persistent", target: { vta: w.vta.did } });
  assert.equal(ok.state, "pending");
});

test("a kept connection works after 24 hours, renewed with the client's key and no token", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  kit.client.confirm(id as never);
  assert.equal(kit.client.isPersistent(id as never), true);
  assert.equal(kit.client.connections()[0]?.expiresAt, undefined, "a kept grant has no end of its own");
  assert.equal(renewals(w).length, 0);

  await kit.provider.advance(DAY + HOUR); // the first token ran out an hour ago
  assert.equal(kit.client.connections()[0]?.state, "granted");
  const r = await kit.client.query(id as never, QUERY);
  assert.equal(r.entries.length, 2);
  const sent = renewals(w);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]?.payload, { grantId: w.vta.grants[0]?.grantId }, "the renewal names the grant and carries no token");
  assert.equal(sent[0]?.issuer, w.identity.did, "it is the client's own key that asks");
  assert.equal(w.vta.tokens.length, 2);
  assert.equal(w.vta.grants.length, 1, "no new grant was asked for");

  // Several days on, and again.
  await kit.provider.advance(5 * DAY);
  assert.equal((await kit.client.query(id as never, QUERY)).entries.length, 2);
  assert.equal(renewals(w).length, 2);
});

test("a kept connection works after a restart with no stored token", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  kit.client.confirm(id as never);
  kit.client.close();

  const stored = record(w, id);
  assert.equal(stored?.["persistent"], true);
  assert.equal(stored?.["token"], null, "the record holds no token");
  const file = rawFile(w);
  for (const t of w.vta.tokens) assert.ok(!file.includes(t) && !JSON.stringify(stored).includes(t), "no token anywhere in the store");
  assert.ok(!JSON.stringify(stored).includes("accessToken"));

  w.clock.advance(2 * DAY); // restart after a long stop: any token that was held has run out
  const again = kitOf(w);
  w.vta.received.length = 0;
  const [c] = await again.client.restoreGrants(w.vta.did);
  assert.equal(c?.id, id, "the same handle");
  assert.equal(c?.state, "granted");
  assert.equal(c?.confirmed, true);
  assert.equal(renewals(w).length, 1, "the restore renewed");
  assert.equal(again.client.isPersistent(id as never), true);
  const r = await again.client.query(id as never, QUERY);
  assert.equal(r.entries.length, 2);
  assert.equal(w.vta.grants.length, 1, "no second grant was asked for");
  assert.equal(record(w, id)?.["token"], null, "the renewed token is not written either");
  for (const t of w.vta.tokens) assert.ok(!rawFile(w).includes(t));
});

for (const election of ["declined", "none"] as const) {
  test(`a request for a persistent grant that is not elected (${election}) stays temporary`, async () => {
    const w = world();
    const { kit, id } = await keep(w, election);
    assert.equal(kit.client.isPersistent(id as never), false);
    assert.notEqual(kit.client.connections()[0]?.expiresAt, undefined, "it has an end");
    const stored = record(w, id);
    assert.equal(stored?.["persistent"], false);
    assert.equal(typeof stored?.["token"], "string", "a temporary grant keeps its token");
    kit.client.close();

    // It restarts like a temporary grant, with no renewal ...
    const again = kitOf(w);
    w.vta.received.length = 0;
    await again.client.restoreGrants(w.vta.did);
    assert.equal((await again.client.query(id as never, QUERY)).entries.length, 2);
    assert.equal(renewals(w).length, 0);
    // ... ends when its token does, and is never renewed.
    await again.provider.advance(5 * HOUR);
    assert.equal(again.client.connections()[0]?.endedReason, "expired");
    await assert.rejects(again.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "expired");
    assert.equal(renewals(w).length, 0);
    assert.equal(record(w, id), undefined, "its record is gone");
  });
}

test("a temporary grant is not restored past its token's end", async () => {
  const w = world();
  const { kit } = await keep(w, "declined");
  kit.client.close();
  w.clock.advance(5 * HOUR);
  const [c] = await kitOf(w).client.restoreGrants(w.vta.did);
  assert.equal(c?.state, "ended");
  assert.equal(c?.endedReason, "expired");
  assert.equal(renewals(w).length, 0);
});

test("revocation ends a kept connection, with its record", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  assert.ok(record(w, id));
  await kit.provider.revoke(id as never);
  assert.equal(kit.client.connections()[0]?.endedReason, "revoked");
  await assert.rejects(kit.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "revoked");
  assert.equal(record(w, id), undefined);
});

test("a revocation made while the client was down ends a kept connection at restore", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  kit.client.close();
  await w.vta.revoke(w.vta.holds.keys().next().value as string);
  const again = kitOf(w);
  const events: string[] = [];
  again.client.onEvent((e) => events.push(e.type));
  const [c] = await again.client.restoreGrants(w.vta.did);
  assert.equal(c?.state, "ended");
  assert.equal(c?.endedReason, "revoked");
  assert.deepEqual(events, ["revoked"]);
  await assert.rejects(again.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "revoked");
  assert.equal(record(w, id), undefined, "its record is gone");
});

test("a revocation while up ends it on the next renewal too, when no notice arrived", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  w.vta.grants[0]!.status = "revoked"; // no notice is pushed
  await kit.provider.advance(DAY + HOUR);
  await assert.rejects(kit.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "revoked");
  assert.equal(kit.client.connections()[0]?.endedReason, "revoked");
  assert.equal(record(w, id), undefined);
});

test("a grant past the renewal horizon reads as ended", async () => {
  const w = world();
  w.vta.renewalHorizonMs = 3 * DAY * 1000;
  const { kit, id } = await keep(w);
  // Renewed inside the horizon: it stays and the horizon moves.
  await kit.provider.advance(2 * DAY);
  assert.equal((await kit.client.query(id as never, QUERY)).entries.length, 2);
  // Not renewed for longer than the horizon: the VTA refuses `renewalLapsed`, and the handle ends.
  await kit.provider.advance(4 * DAY);
  const events: string[] = [];
  kit.client.onEvent((e) => events.push(e.type));
  await assert.rejects(kit.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "expired");
  assert.equal(kit.client.connections()[0]?.state, "ended");
  assert.equal(kit.client.connections()[0]?.endedReason, "expired");
  assert.deepEqual(events, ["expired"]);
  assert.equal(record(w, id), undefined, "its record is forgotten");
  await assert.rejects(kit.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "expired", "and it stays ended");
});

test("a kept grant that lapsed while the client was down reads as ended at restore", async () => {
  const w = world();
  w.vta.renewalHorizonMs = 3 * DAY * 1000;
  const { kit, id } = await keep(w);
  kit.client.close();
  w.clock.advance(10 * DAY);
  const [c] = await kitOf(w).client.restoreGrants(w.vta.did);
  assert.equal(c?.state, "ended");
  assert.equal(c?.endedReason, "expired");
  assert.equal(record(w, id), undefined);
});

test("two calls at once renew once", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  await kit.provider.advance(DAY + HOUR);
  await Promise.all([kit.client.query(id as never, QUERY), kit.client.query(id as never, QUERY)]);
  assert.equal(renewals(w).length, 1);
});

/** The VTA answers every document of `type` with this refusal, until `clear`. */
function refuse(w: World, type: string, payload: object): { clear: () => void } {
  const real = w.vta.handle.bind(w.vta);
  w.vta.handle = async (doc: Doc) => {
    if (doc.type !== type) return real(doc);
    const { proof: _proof, ...rest } = await real(doc);
    return signTrustTask({ ...rest, type: "https://trusttasks.org/spec/trust-task-error/0.7", payload } as Doc, w.vta.signer, { created: new Date(w.clock.now()) }) as Doc;
  };
  return { clear: () => void (w.vta.handle = real) };
}
const code = (c: string) => (e: { code?: string }) => e.code === c;

for (const [name, payload, reads] of [
  ["unavailable", { code: "unavailable", retryable: true }, "subject-unavailable"],
  ["unavailable, not marked retryable", { code: "unavailable", retryable: false }, "subject-unavailable"],
  ["a refusal marked retryable", { code: "permissionDenied", retryable: true }, "subject-unavailable"],
  ["an internal error", { code: "internalError", retryable: false }, "subject-unavailable"],
  ["a request it cannot read", { code: "malformedRequest", retryable: false }, "subject-unavailable"],
  ["a version it does not speak", { code: "unsupportedVersion", retryable: false }, "unsupported-version"],
  ["an unknown code", { code: "later:unknown", retryable: false }, "subject-unavailable"],
] as const) {
  test(`a renewal answered with ${name} keeps the connection`, async () => {
    const w = world();
    const { kit, id } = await keep(w);
    const events: string[] = [];
    kit.client.onEvent((e) => events.push(e.type));
    await kit.provider.advance(DAY + HOUR);
    const { clear } = refuse(w, URI.renew, payload);
    await assert.rejects(kit.client.query(id as never, QUERY), code(reads));
    assert.equal(kit.client.connections()[0]?.state, "granted");
    assert.ok(record(w, id), "its record is kept");
    assert.deepEqual(events, []);
    clear();
    await kit.provider.advance(1);
    assert.equal((await kit.client.query(id as never, QUERY)).entries.length, 2);
  });
}

for (const [wire, reason] of [
  ["hcp/grants/renew:grantRevoked", "revoked"],
  ["hcp:invalidToken", "revoked"],
  ["hcp/grants/renew:grantExpired", "expired"],
  ["hcp/grants/renew:renewalLapsed", "expired"],
  ["permissionDenied", "expired"],
] as const) {
  test(`a renewal answered with ${wire} ends the connection as ${reason}`, async () => {
    const w = world();
    const { kit, id } = await keep(w);
    await kit.provider.advance(DAY + HOUR);
    refuse(w, URI.renew, { code: wire, retryable: false });
    await assert.rejects(kit.client.query(id as never, QUERY), code(reason));
    assert.equal(kit.client.connections()[0]?.endedReason, reason);
    assert.equal(record(w, id), undefined);
    await assert.rejects(kit.client.query(id as never, QUERY), code(reason));
    assert.equal(renewals(w).length, 1, "an ended connection asks no more");
  });
}

test("a VTA that keeps refusing for now is asked less and less often, and never by the client alone", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  await kit.provider.advance(DAY + HOUR);
  const { clear } = refuse(w, URI.renew, { code: "unavailable", retryable: true });
  for (let second = 0; second < HOUR; second++) {
    await assert.rejects(kit.client.query(id as never, QUERY), code("subject-unavailable"));
    await kit.provider.advance(1);
  }
  // At 0, 1, 3, 7 ... 255 seconds, at 511 and then every 300: an hour of calls each second asks 20 times.
  assert.equal(renewals(w).length, 20);
  await kit.provider.advance(DAY);
  assert.equal(renewals(w).length, 20, "nothing is sent without a call");
  clear();
  assert.equal((await kit.client.query(id as never, QUERY)).entries.length, 2);
  // A renewal that worked starts the count again.
  await kit.provider.advance(DAY + HOUR);
  refuse(w, URI.renew, { code: "unavailable", retryable: true });
  await assert.rejects(kit.client.query(id as never, QUERY), code("subject-unavailable"));
  const asked = renewals(w).length;
  await kit.provider.advance(1);
  await assert.rejects(kit.client.query(id as never, QUERY), code("subject-unavailable"));
  assert.equal(renewals(w).length, asked + 1);
});

test("a renewal put off until a time waits for it, and for no more than an hour", async () => {
  const w = world();
  const { kit, id } = await keep(w);
  await kit.provider.advance(DAY + HOUR);
  const at = (seconds: number): string => new Date(w.clock.now() + seconds * 1000).toISOString();
  const first = refuse(w, URI.renew, { code: "unavailable", retryable: true, retryAfter: at(90) });
  const limited = (seconds: number) => (e: { code?: string; retryAfter?: number }) => e.code === "rate-limited" && e.retryAfter === seconds;
  await assert.rejects(kit.client.query(id as never, QUERY), limited(90));
  await kit.provider.advance(60);
  await assert.rejects(kit.client.query(id as never, QUERY), limited(30));
  assert.equal(renewals(w).length, 1);
  await kit.provider.advance(30);
  first.clear();
  const second = refuse(w, URI.renew, { code: "unavailable", retryable: true, retryAfter: at(10 * DAY) });
  await assert.rejects(kit.client.query(id as never, QUERY), limited(HOUR));
  second.clear();
  await kit.provider.advance(HOUR);
  assert.equal((await kit.client.query(id as never, QUERY)).entries.length, 2);
});

for (const election of ["persistent", "declined"] as const) {
  const type = election === "persistent" ? URI.renew : URI.readOwn;
  test(`a restore the VTA cannot serve now keeps the connection, unserved until it is checked (${election})`, async () => {
    const w = world();
    const { kit, id } = await keep(w, election);
    kit.client.close();
    const { clear } = refuse(w, type, { code: "unavailable", retryable: true });
    const again = kitOf(w);
    const [c] = await again.client.restoreGrants(w.vta.did);
    assert.equal(c?.state, "granted");
    assert.ok(record(w, id));
    w.vta.received.length = 0;
    await assert.rejects(again.client.query(id as never, QUERY), code("subject-unavailable"));
    assert.equal(w.vta.received.length, 0, "nothing is asked before the wait is over");
    await again.provider.advance(1);
    await assert.rejects(again.client.query(id as never, QUERY), code("subject-unavailable"));
    assert.deepEqual(w.vta.received.map((d) => d.type), [type], "the entries were not asked for");
    clear();
    await again.provider.advance(2);
    assert.equal((await again.client.query(id as never, QUERY)).entries.length, 2);
  });
}
