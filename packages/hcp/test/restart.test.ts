import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FakeVta, createKit, PURPOSE, type Kit } from "../src/testing/index.js";
import { RecordStore, SealKey, VirtualClock, type ClientIdentity } from "../src/index.js";
import { createIdentity } from "../src/client.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const, "write" as const] };
const START = Date.parse("2026-11-25T10:00:00Z");
const key = (n: number): SealKey => new SealKey(new Uint8Array(32).fill(n));
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kit-restart-"));
  dirs.push(d);
  return d;
};
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

interface World {
  clock: VirtualClock;
  vta: FakeVta;
  identity: ClientIdentity;
  dir: string;
  seal: number | undefined;
}
const world = (seal: number | undefined = 7): World => {
  const clock = new VirtualClock(START);
  return { clock, vta: new FakeVta(clock), identity: createIdentity(new Uint8Array(32).fill(0x21)), dir: tmp(), seal };
};
const kitOf = (w: World, seal: number | undefined = w.seal): Kit => {
  const records = seal === undefined ? RecordStore.file(w.dir) : RecordStore.file(w.dir).withSealKey(key(seal));
  return createKit({ vta: w.vta, clock: w.clock, identity: w.identity, records });
};
const sessions = (w: World): string => {
  try {
    return readFileSync(join(w.dir, "sessions.json"), "utf8");
  } catch {
    return "";
  }
};

/** A granted, confirmed connection on a fresh client. */
async function connect(w: World): Promise<{ kit: Kit; id: string }> {
  const kit = kitOf(w);
  const c = await kit.client.requestAccess({ ...REQUEST, target: { vta: w.vta.did } });
  await kit.provider.decide(c.id, "approve");
  const g = await kit.client.waitForGrant(c.id);
  assert.equal(g.state, "granted");
  return { kit, id: c.id };
}
const QUERY = { purpose: PURPOSE };

test("dropping the client and building a new one over the store reads under the same temporary grant until it expires", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  kit.client.confirm(id as never);
  const before = kit.client.connections()[0];
  const expiresAt = before?.expiresAt;
  assert.equal(w.vta.grants.length, 1);
  kit.client.close();

  const again = kitOf(w);
  assert.deepEqual(again.client.connections(), [], "nothing is served before the store is read");
  const restored = await again.client.restoreGrants(w.vta.did);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.id, id, "the same handle");
  assert.equal(restored[0]?.state, "granted");
  assert.equal(restored[0]?.confirmed, true, "the visitor's confirmation is kept");
  assert.equal(restored[0]?.expiresAt, expiresAt);
  const r = await again.client.query(id as never, QUERY);
  assert.equal(r.displayOnly, false);
  assert.equal(r.entries.length, 2);
  assert.equal(w.vta.grants.length, 1, "no second grant was asked for");
  // Until it expires: then the person connects again.
  await again.provider.advance(4 * 3600);
  assert.equal(again.client.connections()[0]?.endedReason, "expired");
  await assert.rejects(again.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "expired");
});

test("an unconfirmed connection reappears unconfirmed, and writes still refuse", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  kit.client.close();
  const again = kitOf(w);
  await again.client.restoreGrants(w.vta.did);
  assert.equal(again.client.connections()[0]?.confirmed, false);
  const writes = w.vta.writes;
  await assert.rejects(again.client.createEntry(id as never, { category: "travel_preferences", value: "x", purpose: PURPOSE, idempotencyKey: "k" }), (e: { code?: string; reason?: string }) => e.reason === "unconfirmed");
  assert.equal(w.vta.writes, writes);
});

test("nothing is presented under a restored grant until the VTA has answered", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  kit.client.close();
  const again = kitOf(w);
  w.vta.reachable = false;
  await again.client.restoreGrants(w.vta.did);
  await assert.rejects(again.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "unreachable");
  w.vta.reachable = true;
  w.vta.received.length = 0;
  await again.client.query(id as never, QUERY);
  assert.equal(w.vta.received[0]?.type.includes("read-own"), true, "the grant is read at the VTA first");
  assert.equal(w.vta.received.length, 2);
});

test("a temporary grant past its end is not restored", async () => {
  const w = world();
  const { kit } = await connect(w);
  kit.client.close();
  w.clock.advance(5 * 3600);
  const again = kitOf(w);
  const [c] = await again.client.restoreGrants(w.vta.did);
  assert.equal(c?.state, "ended");
  assert.equal(c?.endedReason, "expired");
  const keys = Object.keys(JSON.parse(sessions(w)) as Record<string, unknown>).filter((k) => k.startsWith("record:hcp-grant:"));
  assert.deepEqual(keys, [], "its record is gone");
});

test("a raw read of the file shows no token or key, and no seal key means no grant", async () => {
  const w = world();
  const { kit } = await connect(w);
  const token = w.vta.tokens[0] as string;
  const file = sessions(w);
  assert.ok(file.includes("record:hcp-grant"), "a record was written");
  assert.ok(!file.includes(token), "no token in the clear");
  assert.ok(!file.includes(Buffer.from(token).toString("base64url")) && !file.includes(Buffer.from(token).toString("base64")));
  assert.ok(!file.includes(Buffer.from(w.identity.signingKey).toString("hex")) && !file.includes(Buffer.from(w.identity.signingKey).toString("base64url")), "no private key");
  assert.ok(!file.includes("travel_preferences"), "not even the grant's content");
  kit.client.close();

  // With no seal key: nothing is written, the grant works until the client stops, and after a restart the person connects again.
  const w2 = world(undefined);
  const clock = w2.clock;
  const kit2 = createKit({ vta: w2.vta, clock, identity: w2.identity, records: RecordStore.file(w2.dir) });
  const c = await kit2.client.requestAccess({ ...REQUEST, target: { vta: w2.vta.did } });
  await kit2.provider.decide(c.id, "approve");
  assert.equal((await kit2.client.waitForGrant(c.id)).state, "granted");
  assert.equal(kit2.client.isKept(c.id), false);
  assert.equal(sessions(w2), "", "nothing was written");
  assert.equal((await kit2.client.query(c.id, QUERY)).entries.length, 2, "it works until the client stops");
  kit2.client.close();
  const after = createKit({ vta: w2.vta, clock, identity: w2.identity, records: RecordStore.file(w2.dir) });
  assert.deepEqual(await after.client.restoreGrants(w2.vta.did), []);
});

test("each write of a record uses a new nonce, and a moved record ends its handle", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  const nonce = (): string => {
    const env = (JSON.parse(sessions(w)) as Record<string, { sealed?: string }>)[`record:hcp-grant:${w.vta.did}:${id}`];
    return Buffer.from(env?.sealed ?? "", "base64url").subarray(0, 12).toString("hex");
  };
  const seen = new Set([nonce()]);
  kit.client.confirm(id as never); // rewrites the record
  seen.add(nonce());
  assert.equal(seen.size, 2, "a rewrite does not reuse a nonce");
  kit.client.close();

  // Move the record to another handle's key: it does not open, and that handle ends.
  const map = JSON.parse(sessions(w)) as Record<string, unknown>;
  const real = `record:hcp-grant:${w.vta.did}:${id}`;
  const other = `record:hcp-grant:${w.vta.did}:hcp-other`;
  map[other] = map[real];
  delete map[real];
  // The index still names the real handle; point it at the moved record instead.
  writeFileSync(join(w.dir, "sessions.json"), JSON.stringify({ ...map, [`record:hcp-grants:${w.vta.did}`]: indexWith(w, "hcp-other") }));
  const again = kitOf(w);
  const [c] = await again.client.restoreGrants(w.vta.did);
  assert.equal(c?.id, "hcp-other");
  assert.equal(c?.state, "ended", "a record that cannot be read ends its handle");
  await assert.rejects(again.client.query("hcp-other" as never, QUERY), (e: { code?: string }) => e.code === "revoked");
});

/** The index record for `handle`, sealed the way the store seals it. */
function indexWith(w: World, handle: string): unknown {
  const tmpDir = tmp();
  const scratch = RecordStore.file(tmpDir).withSealKey(key(7));
  scratch.put(`hcp-grants:${w.vta.did}`, Buffer.from(JSON.stringify([handle])));
  return (JSON.parse(readFileSync(join(tmpDir, "sessions.json"), "utf8")) as Record<string, unknown>)[`record:hcp-grants:${w.vta.did}`];
}

test("a revocation made while the client was down ends the handle", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  kit.client.close();
  await w.vta.revoke(w.vta.holds.keys().next().value as string); // the client is not listening
  const again = kitOf(w);
  const events: string[] = [];
  again.client.onEvent((e) => events.push(e.type));
  const [c] = await again.client.restoreGrants(w.vta.did);
  assert.equal(c?.state, "ended");
  assert.equal(c?.endedReason, "revoked");
  assert.deepEqual(events, ["revoked"]);
  await assert.rejects(again.client.query(id as never, QUERY), (e: { code?: string }) => e.code === "revoked");
  assert.equal((JSON.parse(sessions(w)) as Record<string, unknown>)[`record:hcp-grant:${w.vta.did}:${id}`], undefined, "its record is gone");
});

test("a revocation notice forgets the kept record, and so does relinquishing", async () => {
  const w = world();
  const { kit, id } = await connect(w);
  const rec = `record:hcp-grant:${w.vta.did}:${id}`;
  assert.ok((JSON.parse(sessions(w)) as Record<string, unknown>)[rec]);
  await kit.provider.revoke(id as never);
  assert.equal((JSON.parse(sessions(w)) as Record<string, unknown>)[rec], undefined);

  const { kit: k2, id: id2 } = await connect(w);
  const rec2 = `record:hcp-grant:${w.vta.did}:${id2}`;
  assert.ok((JSON.parse(sessions(w)) as Record<string, unknown>)[rec2]);
  await k2.client.relinquish(id2 as never);
  assert.equal((JSON.parse(sessions(w)) as Record<string, unknown>)[rec2], undefined);
});

test("a record sealed under another key ends its handle instead of being served", async () => {
  const w = world();
  const { kit } = await connect(w);
  kit.client.close();
  const again = kitOf(w, 8);
  // The index does not open under another key either, so no handle is served.
  assert.deepEqual(await again.client.restoreGrants(w.vta.did), []);
  assert.deepEqual(again.client.connections(), []);
});
