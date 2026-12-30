import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  HCP_LINK_MAX_BYTES,
  matchNumber,
  numberMatches,
  readConnectLink,
  readConnectLinkClaims,
  readVtaAskLink,
  writeConnectLink,
} from "../src/links.js";

const SPEC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors");
const load = <T>(name: string): T => JSON.parse(readFileSync(join(SPEC, name), "utf8")) as T;

interface NumberCase { threadId: string; clientVid: string; number: string }
const numbers = load<{ cases: NumberCase[] }>("match-number.json").cases;

test("match number vectors (Keyring compatibility)", () => {
  assert.ok(numbers.length >= 5);
  for (const c of numbers) {
    assert.equal(matchNumber(c.threadId, c.clientVid), c.number);
    assert.equal(numberMatches(c.number, c.threadId, c.clientVid), true);
  }
});

test("control: a changed thread or client gives another number", () => {
  const first = numbers[0] as NumberCase;
  assert.notEqual(matchNumber(first.threadId.slice(0, -1) + "2", first.clientVid), first.number);
  assert.equal(numberMatches(first.number, first.threadId.slice(0, -1) + "2", first.clientVid), false);
});

test("the typed number is exactly four ASCII digits", () => {
  const first = numbers[0] as NumberCase;
  for (const typed of ["264", "26444", "26 4", "٢٦٤٤", " 2644", "2644 ", "", "+644"]) {
    assert.equal(numberMatches(typed, first.threadId, first.clientVid), false, JSON.stringify(typed));
  }
  assert.equal(numberMatches("2644", first.threadId, first.clientVid), true);
});

interface ConnectAccept { name: string; link: string; parts: { clientVid: string; uuid: string; threadId: string }; claims?: object }
test("connect link vectors: accepted", () => {
  const v = load<{ maxBytes: number; accept: ConnectAccept[] }>("hcp-connect-link.json");
  assert.equal(v.maxBytes, HCP_LINK_MAX_BYTES);
  for (const c of v.accept) {
    assert.deepEqual(readConnectLink(c.link), c.parts, c.name);
    if (c.claims) assert.deepEqual(readConnectLinkClaims(c.link), c.claims, c.name);
  }
});

test("connect link vectors: refused", () => {
  const v = load<{ refuse: { name: string; link: string }[] }>("hcp-connect-link.json");
  assert.ok(v.refuse.length >= 20);
  for (const c of v.refuse) assert.equal(readConnectLink(c.link), undefined, c.name);
});

test("a written connect link reads back, and the writer refuses what the reader would", () => {
  for (const c of numbers) {
    const uuid = c.threadId.slice("urn:uuid:".length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/.test(uuid)) continue;
    assert.deepEqual(readConnectLink(writeConnectLink({ clientVid: c.clientVid, uuid })), { clientVid: c.clientVid, uuid, threadId: c.threadId });
  }
  assert.throws(() => writeConnectLink({ clientVid: "did:web:example.org", uuid: "7c2a9e41-5b3d-4f6a-8e1c-0a9b8d7c6e51" }));
});

test("'which VTA?' link vectors", () => {
  const v = load<{
    accept: { name: string; now: number; link: string; read: object }[];
    refuse: { name: string; now: number; link: string; refusal: string }[];
  }>("vta-ask-link.json");
  for (const c of v.accept) {
    const r = readVtaAskLink(c.link, c.now);
    assert.equal(r.ok, true, c.name);
    if (r.ok) assert.deepEqual(r.link, c.read, c.name);
  }
  for (const c of v.refuse) {
    const r = readVtaAskLink(c.link, c.now);
    assert.deepEqual(r.ok ? "accepted" : r.refusal, c.refusal, c.name);
  }
});

// The hcp-demo-ts parties: each key is 32 bytes of one repeated value, the VID the did:key of its public key.
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}
function didKeyOfSeed(seedByte: number): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seedByte)]);
  const pub = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" });
  return "did:key:z" + base58(Buffer.concat([Buffer.from([0xed, 0x01]), pub.subarray(-32)]));
}
test("hcp-demo-ts party vectors derive from their seed bytes", () => {
  const v = load<{ parties: { name: string; ed25519SeedByte: number; vid: string }[] }>("demo-parties.json");
  assert.equal(v.parties.length, 3);
  for (const p of v.parties) assert.equal(didKeyOfSeed(p.ed25519SeedByte), p.vid, p.name);
});
