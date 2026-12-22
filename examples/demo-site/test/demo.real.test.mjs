import assert from "node:assert/strict";
import test from "node:test";

import { createVisit } from "../app-core.js";
import { createSetup } from "../setup.real.js";

// The demo's flows, the same as the fake's (demo.test.mjs), on the real client. The only difference is that the phone's
// controls return a promise here (a real provider sends documents), so the test awaits them.

test("a visit on the real client: connect, approve, review, confirm, use, revoke", async () => {
  const { client, vta, phone } = createSetup();
  const seen = [];
  const visit = createVisit({ client, vta, onChange: (s) => seen.push(s.phase) });
  await visit.connect();
  assert.equal(visit.state.phase, "waiting");
  await visit.poll();
  assert.equal(visit.state.phase, "waiting");
  await phone.decide(visit.state.connection.id, "approve");
  await visit.poll();
  assert.equal(visit.state.phase, "review");
  assert.equal(visit.state.arrived.length, 2);
  assert.deepEqual(visit.state.used, [], "nothing is used before the visitor confirms");
  visit.confirm();
  assert.equal(visit.state.phase, "connected");
  assert.equal(visit.state.used.length, 2);
  await visit.save("Likes trains.");
  assert.equal(visit.state.used.length, 3);
  await phone.revoke(visit.state.connection.id);
  assert.equal(visit.state.phase, "ended");
  assert.equal(visit.state.note, "The visitor revoked this connection.");
  const tokens = phone.issuedTokens();
  assert.equal(tokens.length, 1);
  assert.ok(!JSON.stringify(visit.state).includes(tokens[0]));
  client.close();
});

test("a visit that is declined, or has a wrong number, or expires, ends with no grant", async () => {
  for (const [decision, code] of [["decline", "declined"], ["deny", "not-connected"]]) {
    const { client, vta, phone } = createSetup();
    const visit = createVisit({ client, vta, onChange: () => {} });
    await visit.connect();
    await phone.decide(visit.state.connection.id, decision);
    await visit.poll();
    assert.equal(visit.state.phase, "ended");
    assert.equal(visit.state.error.code, code);
    assert.equal(phone.issuedTokens().length, 0);
    client.close();
  }
  const { client, vta, phone } = createSetup();
  const visit = createVisit({ client, vta, onChange: () => {} });
  await visit.connect();
  await phone.advance(301);
  await visit.poll();
  assert.equal(visit.state.error.code, "expired");
  assert.equal(phone.issuedTokens().length, 0);
  client.close();
});
