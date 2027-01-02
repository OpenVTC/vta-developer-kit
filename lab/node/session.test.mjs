import assert from "node:assert/strict";
import { test } from "node:test";
import { RenewingSession, SESSION_MS, REOPEN_GAP_MS } from "./session.mjs";

/** A clock, and an opener that numbers its sessions and logs what happens to them. */
function rig() {
  const r = { time: 1_000_000, log: [], sessions: [], fail: 0 };
  r.link = new RenewingSession(async (lost) => {
    if (r.fail > 0) { r.fail--; throw new Error("no mediator"); }
    const n = r.sessions.length + 1;
    const session = { n, lost, close: () => void r.log.push(`close ${n}`) };
    r.sessions.push(session); r.log.push(`open ${n}`);
    return session;
  }, { now: () => r.time, sleep: async (ms) => { r.time += ms; } });
  return r;
}
const number = (s) => s.n;

test("a session is kept while young and replaced, old one closed first, before the mediator would close it", async () => {
  const r = rig();
  await r.link.connect();
  r.time += SESSION_MS - 1;
  assert.equal(await r.link.use(number), 1);
  r.time += 1;
  assert.equal(await r.link.use(number), 2);
  assert.deepEqual(r.log, ["open 1", "close 1", "open 2"]);
  assert.ok(SESSION_MS < 15 * 60_000);
});

test("a session the mediator dropped is replaced at the next use, no sooner than the gap", async () => {
  const r = rig();
  await r.link.connect();
  const opened = r.time;
  r.sessions[0].lost();
  assert.equal(await r.link.use(number), 2);
  assert.equal(r.time, opened + REOPEN_GAP_MS);
  r.sessions[0].lost(); // a late close of a session already replaced changes nothing
  assert.equal(await r.link.use(number), 2);
});

test("an old session is not replaced under a request that waits for its reply", async () => {
  const r = rig();
  await r.link.connect();
  await r.link.use(async () => {
    r.time += SESSION_MS;
    await r.link.ready();
    assert.deepEqual(r.log, ["open 1"]);
  });
  await r.link.ready();
  assert.equal(r.link.current.n, 2);
});

test("a reopen that fails is tried again at the next use", async () => {
  const r = rig();
  await r.link.connect();
  r.time += SESSION_MS;
  r.fail = 1;
  await assert.rejects(r.link.ready(), /no mediator/);
  assert.equal(await r.link.use(number), 2);
});

test("a closed session is not reopened", async () => {
  const r = rig();
  await r.link.connect();
  r.link.close();
  r.time += SESSION_MS;
  await r.link.ready();
  assert.deepEqual(r.log, ["open 1", "close 1"]);
});
