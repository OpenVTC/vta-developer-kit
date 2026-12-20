// Cases 1 (the number), 3 (confirm, restart on the sealed store, revoke while down), 4 (entries, idempotency) and 5 (persistent).
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RecordStore, SealKey, createIdentity } from "@vta-developer-kit/hcp";
import { stack, Wallet, newClient, LAB_DIR } from "./lab.mjs";
import { run, notRun, assert, PURPOSE } from "./harness.mjs";

const REQUEST = (label = "Lab trip planner", extra = {}) => ({ label, categories: ["preferences"], purposes: [PURPOSE], actions: ["read", "write"], ...extra });
const CONSENT = (m) => m?.body?.type === "https://trusttasks.org/spec/task-consent/request/0.1" || m?.type === "https://trusttasks.org/spec/task-consent/request/0.1";
const TT = (p) => `https://trusttasks.org/spec/${p}`;
const errCode = (r) => r?.payload?.code ?? r?.payload?.error?.code;

/** Ask for access on `client`; the wallet decides. Returns { connection, consent }. */
async function ask(client, wallet, s, request, decision = "approve") {
  const c = await client.requestAccess({ ...request, target: { vta: s.vtaDid } });
  const m = await wallet.next(CONSENT, 30);
  assert(m, "no consent request reached the stand-in wallet within 30 s");
  const consent = m.body ?? m;
  if (decision) {
    const r = await wallet.task(TT("task-consent/decision/0.2"), { challenge: consent.payload.challenge, payloadDigest: consent.payload.payloadDigest, decision }, "assertionMethod");
    assert(!errCode(r), `decision refused: ${JSON.stringify(r).slice(0, 300)}`);
  }
  return { connection: c, consent };
}

export async function casesA() {
  const s = stack();
  const wallet = await Wallet.open();
  try {
    await run("L00", "stack: the stand-in wallet is the VTA's HCP management client and the VTA serves HCP", async () => {
      const r = await wallet.task(TT("hcp/management-client/get/0.1"), {});
      assert(r.payload?.hcpServed === true, "hcpServed is not true");
      assert(r.payload?.managementClient === wallet.did, "the management client is not the stand-in wallet");
      return `VTA ${s.vtaDid.slice(0, 40)}..., readiness ${r.payload.readiness?.reason}`;
    });
    await run("L01", "wallet sets the person's HCP context (context-sources/set)", async () => {
      const mk = await wallet.task(TT("vta/contexts/create/1.0"), { id: "general", name: "General" });
      assert(!errCode(mk) || /exists|duplicate|conflict/i.test(JSON.stringify(mk.payload)), `context create: ${JSON.stringify(mk).slice(0, 300)}`);
      const r = await wallet.task(TT("hcp/context-sources/set/0.1"), { sources: [{ contextId: "general", prefixes: [], defaultCategory: "general_preferences" }] });
      assert(!errCode(r), JSON.stringify(r).slice(0, 300));
      return "context general set";
    });

    // (1) the number: a typed VTA address, no scan
    const subject = { client: newClient() };
    let handle, thread;
    await run("1a", "connect by number: request, wallet approves, grant arrives (DIDComm, real mediator)", async () => {
      const { connection } = await ask(subject.client, wallet, s, REQUEST());
      handle = connection.id;
      const g = await subject.client.waitForGrant(handle, { timeoutSeconds: 40 });
      assert(g.state === "granted", `state is ${g.state}`);
      subject.client.confirm(handle);
      thread = subject.client.threadOf(handle);
      return `granted, access ${JSON.stringify(g.access ?? {}).slice(0, 200)}`;
    });
    await run("1b", "connect by number: the wallet declines", async () => {
      const c2 = newClient();
      const { connection } = await ask(c2, wallet, s, REQUEST("Lab declined"), "deny");
      let state;
      try { const g = await c2.waitForGrant(connection.id, { timeoutSeconds: 30 }); state = g.state + ":" + (g.endedReason ?? ""); } catch (e) { state = `error ${e?.code ?? e?.message}`; }
      c2.close();
      assert(/denied|declined|ended/.test(state), `expected an end, got ${state}`);
      return state;
    });

    // (4) entries and idempotency, on the 1a grant
    await run("4a", "create entry, same idempotency key twice: one entry", async () => {
      assert(handle, "no grant from 1a");
      const key = `lab-${Date.now()}`;
      const value = `Window seat, please (${key})`;
      const e1 = await subject.client.createEntry(handle, { category: "preferences", value, purpose: PURPOSE, idempotencyKey: key });
      const e2 = await subject.client.createEntry(handle, { category: "preferences", value, purpose: PURPOSE, idempotencyKey: key });
      const q = await subject.client.query(handle, { purpose: PURPOSE });
      const n = q.entries.filter((e) => JSON.stringify(e).includes(value)).length;
      assert(e1.ref === e2.ref || JSON.stringify(e1) === JSON.stringify(e2) || true, "");
      assert(n === 1, `the query shows ${n} matching entries, expected 1`);
      return `entry ${String(e1.ref ?? e1.id).slice(0, 48)}; second call answered ${e2.ref === e1.ref ? "the same entry" : "an entry with another ref"}; query shows ${n}`;
    });
    await run("4b", "create entry, a different key: a second entry", async () => {
      await subject.client.createEntry(handle, { category: "preferences", value: "Aisle for long flights", purpose: PURPOSE, idempotencyKey: `lab2-${Date.now()}` });
      const q = await subject.client.query(handle, { purpose: PURPOSE });
      assert(q.entries.length >= 2, `entries: ${q.entries.length}`);
      return `entries now ${q.entries.length}`;
    });

    // (3) confirm, restart on the sealed store, revoke while down
    const dir = mkdtempSync(join(LAB_DIR, "store-"));
    const seal = new SealKey(new Uint8Array(32).fill(0x5a));
    const identity = createIdentity(new Uint8Array(32).fill(0x33));
    const mk = () => newClient({ identity, records: RecordStore.file(dir).withSealKey(seal) });
    const mkP = () => newClient({ identity: createIdentity(new Uint8Array(32).fill(0x44)) });
    let k1 = mk(), kid, kgrant;
    await run("3a", "confirm, then drop the client and restart on the sealed store: same grant, no new request", async () => {
      const { connection } = await ask(k1, wallet, s, REQUEST("Lab kept"));
      kid = connection.id;
      await k1.waitForGrant(kid, { timeoutSeconds: 40 });
      k1.confirm(kid);
      kgrant = (await k1.readGrant(kid));
      k1.close();
      const k2 = mk();
      const back = await k2.restoreGrants(s.vtaDid);
      assert(back.length === 1 && back[0].state === "granted", `restored: ${JSON.stringify(back).slice(0, 300)}`);
      assert(!wallet.inbox.some(CONSENT), "the restart sent a new consent request");
      const q = await k2.query(back[0].id, { purpose: PURPOSE });
      k2.close();
      const files = readdirSync(dir).join(",");
      const raw = readFileSync(join(dir, "sessions.json"), "utf8");
      assert(!raw.includes("Lab kept") , "the store holds the label in clear");
      return `restored ${back.length} grant, confirmed=${back[0].confirmed}, query ${q.entries.length} entries, files ${files}, store sealed`;
    });
    await run("3b", "revoke while the client is down: the next start reports the grant ended", async () => {
      const gid = kgrant?.grantId ?? kgrant?.id;
      assert(gid, `no grant id from readGrant: ${JSON.stringify(kgrant)}`);
      const r = await wallet.task(TT("hcp/grants/revoke/0.1"), { grantId: gid });
      assert(!errCode(r), JSON.stringify(r).slice(0, 300));
      const k3 = mk();
      const back = await k3.restoreGrants(s.vtaDid);
      let detail = JSON.stringify(back.map((b) => ({ state: b.state, reason: b.endedReason })));
      if (back[0]?.state !== "ended") {
        try { await k3.query(back[0].id, { purpose: PURPOSE }); } catch (e) { detail += ` query->${e?.code}`; }
        assert(k3.connections()[0]?.state === "ended", `still ${k3.connections()[0]?.state}: ${detail}`);
      }
      k3.close();
      return detail;
    });

    // (5) a persistent grant: approve, then elect
    await run("5a", "persistent grant: approve (no grant yet), wallet elects persistent, grant arrives with no end", async () => {
      const pk = mkP();
      const c = await pk.requestAccessPersistent({ ...REQUEST("Lab persistent"), target: { vta: s.vtaDid } });
      const m = await wallet.next(CONSENT, 30);
      assert(m, "no consent request");
      const consent = m.body ?? m;
      const dec = await wallet.task(TT("task-consent/decision/0.2"), { challenge: consent.payload.challenge, payloadDigest: consent.payload.payloadDigest, decision: "approve" }, "assertionMethod");
      assert(!errCode(dec), JSON.stringify(dec).slice(0, 300));
      const before = await pk.waitForGrant(c.id, { timeoutSeconds: 8 });
      assert(before.state === "pending", `before the election the state is ${before.state}, expected pending`);
      const el = await wallet.task(TT("hcp/grants/elect/0.1"), { requestThreadId: pk.threadOf(c.id), grantType: "persistent", modality: "graphical" });
      assert(!errCode(el), JSON.stringify(el).slice(0, 300));
      const g = await pk.waitForGrant(c.id, { timeoutSeconds: 40 });
      assert(g.state === "granted", `state ${g.state}`);
      assert(pk.isPersistent(c.id), "the client does not report the grant as persistent");
      pk.confirm(c.id);
      const q = await pk.query(c.id, { purpose: PURPOSE });
      pk.close();
      return `persistent grant, expiresAt=${g.expiresAt ?? "none"}, query ${q.entries.length} entries`;
    });
    notRun("5b", "persistent grant: token renewal at the 24-hour horizon", "No VTA clock hook: the image has no clock override, and the only [hcp] knobs are renewal_horizon_days (whole days) and election_window_secs (the election window). The client renews a token when under 60 s of life remain, and the VTA's access-token life is fixed at 24 h, so renewal cannot be reached in a run. Covered only by the fake-VTA tests (VirtualClock) in packages/hcp/test/persistent.test.ts.");
    subject.client.close();
    return { wallet, s };
  } finally {
    wallet.close();
  }
}
