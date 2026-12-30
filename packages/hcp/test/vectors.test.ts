import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { matchNumber, numberMatches, readConnectLink, readVtaAskLink } from "@vta-developer-kit/interface";

import { createIdentity } from "../src/index.js";

// The shared vectors (spec/vectors), run here through the helpers this package's connect scan uses.
const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors");
const load = <T>(name: string): T => JSON.parse(readFileSync(join(DIR, name), "utf8")) as T;

test("match number vectors", () => {
  const cases = load<{ cases: { threadId: string; clientVid: string; number: string }[] }>("match-number.json").cases;
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    assert.equal(matchNumber(c.threadId, c.clientVid), c.number);
    assert.equal(numberMatches(c.number, c.threadId, c.clientVid), true);
  }
});

test("which-VTA code vectors: what the wallet reads is what the site can show, and what it refuses", () => {
  const v = load<{ accept: { name: string; now: number; link: string; read: object }[]; refuse: { name: string; now: number; link: string; refusal: string }[] }>("vta-ask-link.json");
  assert.ok(v.accept.length >= 5 && v.refuse.length >= 8);
  for (const a of v.accept) {
    const r = readVtaAskLink(a.link, a.now);
    assert.ok(r.ok, a.name);
    assert.deepEqual(r.link, a.read, a.name);
  }
  for (const a of v.refuse) {
    const r = readVtaAskLink(a.link, a.now);
    assert.ok(!r.ok, a.name);
    assert.equal(r.refusal, a.refusal, a.name);
  }
});

test("connect link vectors", () => {
  const v = load<{ accept: { name: string; link: string; parts: object }[]; refuse: { name: string; link: string }[] }>("hcp-connect-link.json");
  for (const c of v.accept) assert.deepEqual(readConnectLink(c.link), c.parts, c.name);
  for (const c of v.refuse) assert.equal(readConnectLink(c.link), undefined, c.name);
});

test("the demo parties' VIDs are the did:key of their seed bytes, as this package derives them", () => {
  const parties = load<{ parties: { name: string; ed25519SeedByte: number; vid: string }[] }>("demo-parties.json").parties;
  assert.equal(parties.length, 3);
  for (const p of parties) assert.equal(createIdentity(new Uint8Array(32).fill(p.ed25519SeedByte)).did, p.vid, p.name);
});
