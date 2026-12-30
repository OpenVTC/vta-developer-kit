import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFake } from "@vta-developer-kit/interface/fake";

import { createVisit } from "../app-core.js";
import { serve } from "../serve.mjs";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const sources = readdirSync(here).filter((f) => /\.(js|mjs|html|css)$/.test(f));

test("the demo's source holds no task URI, key or token", () => {
  assert.ok(sources.length >= 6);
  const patterns = {
    "a task URI": /\bhcp\/[a-z-]+(\/[a-z-]+)*\/\d|https?:\/\/[^\s"']*\/(vti|hcp|auth)\/|trusttasks\.org|trust-task|link\.trustoverip\.org/i,
    "a key": /did:key:|BEGIN [A-Z ]*KEY|\bz6Mk|\b[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9])|\b[0-9a-f]{32,}\b/,
    "a token": /\btok-|hcp_(tok|mt)|access_?token|bearer|secret/i,
  };
  for (const f of sources) {
    const text = readFileSync(join(here, f), "utf8");
    for (const [what, re] of Object.entries(patterns)) assert.doesNotMatch(text, re, `${f} holds ${what}`);
  }
});

test("control: the scan would catch a token, a key and a task URI", () => {
  assert.match("tok-1-abc", /\btok-/);
  assert.match("did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", /did:key:/);
  assert.match("https://x.example/hcp/entries/query/0.1", /\bhcp\/[a-z-]+(\/[a-z-]+)*\/\d/);
});

test("a visit: connect, approve, review, confirm, use, revoke (headless, on the fake)", async () => {
  const { client, provider } = createFake();
  const seen = [];
  const visit = createVisit({ client, vta: "did:web:vta.example.com", onChange: (s) => seen.push(s.phase) });
  await visit.connect();
  assert.equal(visit.state.phase, "waiting");
  await visit.poll();
  assert.equal(visit.state.phase, "waiting");
  provider.decide(visit.state.connection.id, "approve");
  await visit.poll();
  assert.equal(visit.state.phase, "review");
  assert.equal(visit.state.arrived.length, 2);
  assert.deepEqual(visit.state.used, [], "nothing is used before the visitor confirms");
  visit.confirm();
  assert.equal(visit.state.phase, "connected");
  assert.equal(visit.state.used.length, 2);
  await visit.save("Likes trains.");
  assert.equal(visit.state.used.length, 3);
  provider.revoke(visit.state.connection.id);
  assert.equal(visit.state.phase, "ended");
  assert.equal(visit.state.note, "The visitor revoked this connection.");
  const tokens = provider.issuedTokens();
  assert.equal(tokens.length, 1);
  assert.ok(!JSON.stringify(visit.state).includes(tokens[0]));
});

test("a visit that is declined ends with the declined code", async () => {
  const { client, provider } = createFake();
  const visit = createVisit({ client, vta: "did:web:vta.example.com", onChange: () => {} });
  await visit.connect();
  provider.decide(visit.state.connection.id, "decline");
  await visit.poll();
  assert.equal(visit.state.phase, "ended");
  assert.equal(visit.state.error.code, "declined");
});

test("the demo serves its page, its script and the kit's fake, and never its tests", async () => {
  const server = await serve(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/", "/main.js", "/app-core.js", "/kit/fake.js", "/kit/errors.js"]) {
      assert.equal((await fetch(base + path)).status, 200, path);
    }
    assert.equal((await fetch(base + "/test/demo.test.mjs")).status, 404);
    assert.equal((await fetch(base + "/kit/..%2f..%2fpackage.json")).status, 404);
  } finally {
    server.close();
  }
});
