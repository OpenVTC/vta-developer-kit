import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { matchNumber, readVtaAskLink } from "@vta-developer-kit/interface";

import { LEGACY_ANSWER_TYPE, startConnectScan, writeVtaAskLink, type ConnectScan } from "../src/connect.js";
import { FakeVta, ScriptedInbox, createKit, PURPOSE, type Kit } from "../src/testing/index.js";
import { VirtualClock } from "../src/clock.js";

const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors");
const load = <T>(name: string): T => JSON.parse(readFileSync(join(VECTORS, name), "utf8")) as T;

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const] };
const ANSWER_TYPE = "https://trusttasks.org/spec/hcp/grants/vta-answer/0.1";

async function begin(kit: Kit, extra: { acceptLegacyAnswer?: boolean } = {}): Promise<{ scan: ConnectScan; inbox: ScriptedInbox; siteDid: string; id: string }> {
  const inbox = new ScriptedInbox();
  let siteDid = "";
  const scan = await startConnectScan(kit.client, {
    request: REQUEST,
    mediator: "did:web:site-mediator.example.com",
    openInbox: (site) => {
      siteDid = site.did;
      return inbox;
    },
    ...extra,
  });
  return { scan, inbox, siteDid, id: scan.threadId.replace("urn:uuid:", "") };
}
const signed = (kit: Kit, siteDid: string, id: string) => ({ type: "https://didcomm.org/trusttasks/envelope", body: kit.vta.vtaAnswer(siteDid, id) });
const settle = () => new Promise((r) => setTimeout(r, 20));

test("the code is one Keyring's reader accepts, and names the site, the id, an expiry within 10 minutes and the agent", async () => {
  const kit = createKit();
  const { scan, siteDid, id } = await begin(kit);
  const now = Math.floor(kit.clock.now() / 1000);
  const read = readVtaAskLink(scan.link, now);
  assert.ok(read.ok);
  assert.equal(read.link.from, siteDid);
  assert.equal(read.link.id, id);
  assert.equal(read.link.exp, now + 600);
  assert.equal(read.link.site, true);
  assert.equal(read.link.agent, kit.identity.did);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(siteDid, /^did:peer:2\./);
  assert.ok(readVtaAskLink(scan.link, now + 600 + 60).ok === false, "past its expiry (and the skew) the reader refuses it");
  scan.cancel();
});

test("the link writer reproduces the shared vectors", () => {
  const v = load<{ accept: { name: string; now: number; link: string; read: { from: string; id: string; exp: number; label?: string; site?: boolean; agent?: string } }[] }>("vta-ask-link.json");
  let n = 0;
  for (const a of v.accept) {
    const r = readVtaAskLink(a.link, a.now);
    assert.ok(r.ok, a.name);
    assert.deepEqual(r.link, a.read, a.name);
    // What the writer would show for the same parts is accepted by the same reader and reads back the same.
    const mine = writeVtaAskLink({ from: a.read.from, id: a.read.id, exp: a.read.exp, ...(a.read.label ? { label: a.read.label } : {}), ...(a.read.site ? { site: true } : {}), ...(a.read.agent ? { agent: a.read.agent } : {}) });
    const back = readVtaAskLink(mine, a.now);
    assert.ok(back.ok, a.name);
    assert.deepEqual(back.link, a.read, a.name);
    if (!a.name.includes("agent") && !a.name.includes("_c=site")) assert.equal(mine, a.link, a.name);
    n++;
  }
  assert.ok(n >= 6);
});

test("the number the site shows is Keyring's, from the thread and the grant client", async () => {
  const kit = createKit();
  const { scan } = await begin(kit);
  assert.equal(scan.number, matchNumber(scan.threadId, kit.identity.did));
  assert.match(scan.number, /^[0-9]{4}$/);
  for (const c of load<{ cases: { threadId: string; clientVid: string; number: string }[] }>("match-number.json").cases) {
    assert.equal(matchNumber(c.threadId, c.clientVid), c.number);
  }
  scan.cancel();
});

test("a signed answer starts the request on the code's thread, the person approves, and the grant arrives", async () => {
  const kit = createKit();
  const { scan, inbox, siteDid, id } = await begin(kit);
  inbox.deliver(signed(kit, siteDid, id));
  const pending = await scan.answered();
  assert.equal(pending.state, "pending");
  assert.equal(pending.vta, kit.vta.did);
  assert.equal(kit.client.threadOf(pending.id), `urn:uuid:${id}`);
  assert.ok(kit.vta.holds.has(`urn:uuid:${id}`));
  assert.equal(inbox.closed, true);
  kit.provider.decide(pending.id, "approve");
  const granted = await kit.client.waitForGrant(pending.id);
  assert.equal(granted.state, "granted");
  assert.equal(granted.confirmed, false);
});

test("a second answer to one code changes nothing", async () => {
  const kit = createKit();
  const other = new FakeVta(kit.clock, { did: "did:web:other.example.com", seed: 0x42 });
  const { scan, inbox, siteDid, id } = await begin(kit);
  inbox.deliver(signed(kit, siteDid, id));
  const pending = await scan.answered();
  inbox.deliver({ type: "x", body: other.vtaAnswer(siteDid, id) });
  await settle();
  assert.equal(kit.client.connections().length, 1);
  assert.equal(kit.client.connections()[0]?.vta, kit.vta.did);
  assert.equal(other.received.length, 0, "the second VTA is never contacted");
  assert.deepEqual(kit.contacted.resolved.filter((d) => d === other.did), []);
  assert.equal(scan.connection?.id, pending.id);
});

test("an answer with no proof, a proof that does not verify, or for another code or site is ignored, and the code is still open", async () => {
  const kit = createKit();
  const { scan, inbox, siteDid, id } = await begin(kit);
  const good = kit.vta.vtaAnswer(siteDid, id);
  const tampered = JSON.parse(JSON.stringify(good)) as typeof good;
  (tampered.payload as { requestId: string }).requestId = id; // same payload ...
  tampered["issuedAt"] = "2026-11-25T10:00:01Z"; // ... another issuedAt: the signature no longer covers it
  const wrongKey = new FakeVta(kit.clock, { did: kit.vta.did, seed: 0x55 }).vtaAnswer(siteDid, id); // signed by a key the VTA's document does not list
  const badAnswers = [
    kit.vta.vtaAnswer(siteDid, id, { unsigned: true }),
    tampered,
    wrongKey,
    kit.vta.vtaAnswer(siteDid, "11111111-1111-4111-8111-111111111111"),
    kit.vta.vtaAnswer("did:peer:2.Ez6LSother", id),
    kit.vta.vtaAnswer(siteDid, id, { issuedAt: kit.clock.now() + 3_600_000 }),
  ];
  for (const b of badAnswers) inbox.deliver({ type: "x", body: b });
  await settle();
  assert.equal(scan.state, "waiting");
  assert.equal(kit.vta.received.length, 0, "nothing was sent to a VTA");
  inbox.deliver({ type: "x", body: good });
  assert.equal((await scan.answered()).state, "pending");
});

test("an answer after the code's expiry is ignored and the scan ends expired", async () => {
  const kit = createKit();
  const { scan, inbox, siteDid, id } = await begin(kit);
  kit.clock.advance(601);
  inbox.deliver(signed(kit, siteDid, id));
  await assert.rejects(scan.answered(), (e: { code?: string }) => e.code === "expired");
  assert.equal(kit.vta.received.length, 0);
  assert.equal(kit.client.connections().length, 0);
});

test("Keyring's private answer is taken while the signed task is not published, and a no ends the scan with no grant", async () => {
  const kit = createKit();
  const a = await begin(kit);
  a.inbox.deliver({ type: `https://didcomm.org/${LEGACY_ANSWER_TYPE}`, body: { id: a.id, vtaDid: kit.vta.did, decision: "yes" } });
  assert.equal((await a.scan.answered()).vta, kit.vta.did);

  const b = await begin(kit);
  b.inbox.deliver({ type: LEGACY_ANSWER_TYPE, body: { id: b.id, decision: "no" } });
  await assert.rejects(b.scan.answered(), (e: { code?: string }) => e.code === "declined");
  assert.equal(kit.vta.grants.length, 0);

  const c = await begin(kit, { acceptLegacyAnswer: false });
  c.inbox.deliver({ type: LEGACY_ANSWER_TYPE, body: { id: c.id, vtaDid: kit.vta.did, decision: "yes" } });
  await settle();
  assert.equal(c.scan.state, "waiting");
  c.scan.cancel();
});

test("a wrong number, expiry, a no and a decline each leave no grant", async () => {
  const outcomes: { name: string; run: (kit: Kit, id: string) => Promise<void>; code: string; reason?: string }[] = [
    { name: "a wrong number", run: async (k, id) => void (await k.provider.decide(id as never, "deny")), code: "not-connected", reason: "denied" },
    { name: "a no", run: async (k, id) => void (await k.provider.decide(id as never, "decline")), code: "declined" },
    { name: "expiry", run: async (k) => void (await k.provider.advance(301)), code: "expired" },
  ];
  for (const o of outcomes) {
    const kit = createKit();
    const { scan, inbox, siteDid, id } = await begin(kit);
    inbox.deliver(signed(kit, siteDid, id));
    const pending = await scan.answered();
    await o.run(kit, pending.id);
    await assert.rejects(kit.client.waitForGrant(pending.id), (e: { code?: string; reason?: string }) => e.code === o.code && e.reason === o.reason, o.name);
    assert.equal(kit.vta.grants.length, 0, `${o.name}: the VTA issued no grant`);
    assert.equal(kit.vta.tokens.length, 0, `${o.name}: no token exists`);
    const c = kit.client.connections()[0];
    assert.equal(c?.state, "ended", o.name);
    assert.equal(c?.access, undefined, o.name);
  }
});

test("a VTA DID that breaks the host rules is not resolved or contacted, whichever form the answer takes", async () => {
  const kit = createKit();
  const { scan, inbox, siteDid, id } = await begin(kit);
  for (const did of ["did:web:localhost", "did:web:127.0.0.1", "did:web:example.com%3A8443", "did:webvh:Qm:printer.local", "did:web:10.0.0.5"]) {
    inbox.deliver({ type: LEGACY_ANSWER_TYPE, body: { id, vtaDid: did, decision: "yes" } });
    const hostile = new FakeVta(kit.clock, { did });
    inbox.deliver({ type: "x", body: hostile.vtaAnswer(siteDid, id) });
  }
  await settle();
  assert.deepEqual(kit.contacted.resolved, [], "no DID was resolved");
  assert.deepEqual(kit.contacted.connected, []);
  assert.equal(scan.state, "waiting", "such answers do not use up the code");
  scan.cancel();
});

test("a mediator that breaks the host rules is not contacted", async () => {
  const clock = new VirtualClock(Date.parse("2026-11-25T10:00:00Z"));
  for (const mediator of ["did:web:localhost", "did:web:192.168.0.9", "did:web:m.example.com%3A9000", "did:webvh:Qm:mediator.local"]) {
    const vta = new FakeVta(clock, {
      did: "did:web:vta.example.com",
      services: [{ id: "#d", type: "DIDCommMessaging", serviceEndpoint: [{ uri: mediator }] }],
    });
    const kit = createKit({ vta, clock, leg: "didcomm" });
    const { scan, inbox, siteDid, id } = await begin(kit);
    inbox.deliver({ type: LEGACY_ANSWER_TYPE, body: { id, vtaDid: vta.did, decision: "yes" } });
    await settle();
    assert.equal(kit.contacted.connected.length, 0, `${mediator}: no wire was opened`);
    assert.equal(vta.received.length, 0, `${mediator}: nothing was sent`);
    assert.equal(scan.state, "waiting");
    void siteDid;
    scan.cancel();
    await assert.rejects(kit.client.requestAccess({ ...REQUEST, target: { vta: vta.did } }), (e: { code?: string }) => e.code === "unreachable");
    assert.equal(kit.contacted.connected.length, 0);
  }
});

test("a VTA that advertises neither TSP nor DIDComm is not contacted", async () => {
  const clock = new VirtualClock(Date.parse("2026-11-25T10:00:00Z"));
  const vta = new FakeVta(clock, { did: "did:web:vta.example.com", services: [{ id: "#r", type: "VTARest", serviceEndpoint: "https://vta.example.com" }] });
  const kit = createKit({ vta, clock });
  await assert.rejects(kit.client.requestAccess({ ...REQUEST, target: { vta: vta.did } }), (e: { code?: string }) => e.code === "unreachable");
  assert.deepEqual(kit.contacted.connected, []);
});
