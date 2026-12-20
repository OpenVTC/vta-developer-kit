import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";

import { FileBackend, MemoryBackend, RecordError, RecordStore, SealKey } from "../src/index.js";

const SECRET = "hcp_at_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const key = (n: number): SealKey => new SealKey(new Uint8Array(32).fill(n));
const tmp = (): string => mkdtempSync(join(tmpdir(), "kit-records-"));
const raw = (dir: string): string => readFileSync(join(dir, "sessions.json"), "utf8");
const text = (b: Buffer | undefined): string => (b ? b.toString("utf8") : "<none>");

test("a sealed record on the file backend is not in the clear, and the file is owner-only", () => {
  const dir = tmp();
  try {
    const store = RecordStore.file(dir).withSealKey(key(7));
    store.put("k", Buffer.from(SECRET));
    assert.ok(!raw(dir).includes(SECRET));
    assert.ok(!raw(dir).includes(Buffer.from(SECRET).toString("base64url")));
    assert.equal(statSync(join(dir, "sessions.json")).mode & 0o777, 0o600);
    assert.equal(text(store.get("k")), SECRET);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no seal key the file backend writes nothing", () => {
  const dir = tmp();
  try {
    const store = RecordStore.file(dir);
    assert.equal(store.canKeep(), false);
    assert.throws(() => store.put("k", Buffer.from(SECRET)), (e: RecordError) => e.kind === "seal-key-required");
    assert.throws(() => readFileSync(join(dir, "sessions.json")), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a backend that does not say it is a secret store is treated as plaintext", () => {
  const store = new RecordStore(new MemoryBackend());
  assert.equal(store.canKeep(), false);
  assert.throws(() => store.put("k", Buffer.from("v")), (e: RecordError) => e.kind === "seal-key-required");
});

test("two writes of one record use different nonces", () => {
  const dir = tmp();
  try {
    const store = RecordStore.file(dir).withSealKey(key(7));
    const nonces = new Set<string>();
    for (let i = 0; i < 8; i++) {
      store.put("k", Buffer.from(SECRET));
      const env = (JSON.parse(raw(dir)) as Record<string, { sealed: string }>)["record:k"];
      assert.ok(env);
      nonces.add(Buffer.from(env.sealed, "base64url").subarray(0, 12).toString("hex"));
    }
    assert.equal(nonces.size, 8, "no nonce repeats when a record is rewritten");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record moved to another key does not open", () => {
  const backend = new MemoryBackend();
  const store = new RecordStore(backend).withSealKey(key(7));
  store.put("a", Buffer.from("one"));
  backend.map.set("record:b", backend.map.get("record:a") as string);
  assert.throws(() => store.get("b"), (e: RecordError) => e.kind === "unreadable");
  assert.equal(text(store.get("a")), "one");
});

test("the wrong key does not open, and no key says so", () => {
  const dir = tmp();
  try {
    RecordStore.file(dir).withSealKey(key(7)).put("k", Buffer.from("v"));
    assert.throws(() => RecordStore.file(dir).withSealKey(key(8)).get("k"), (e: RecordError) => e.kind === "unreadable");
    assert.throws(() => RecordStore.file(dir).get("k"), (e: RecordError) => e.kind === "sealed-without-key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a secret store keeps a record without a seal key", () => {
  const store = new RecordStore(new MemoryBackend("secret-store"));
  assert.equal(store.canKeep(), true);
  store.put("k", Buffer.from("v"));
  assert.equal(text(store.get("k")), "v");
  store.remove("k");
  assert.equal(store.get("k"), undefined);
});

test("with a seal key, a planted clear record is refused", () => {
  const backend = new MemoryBackend("secret-store");
  backend.save("record:k", JSON.stringify({ v: 1, clear: Buffer.from("planted").toString("base64url") }));
  assert.throws(() => new RecordStore(backend).withSealKey(key(7)).get("k"), (e: RecordError) => e.kind === "unreadable");
});

test("a record does not collide with a session key", () => {
  const backend = new MemoryBackend("secret-store");
  backend.save("k", '"a session"');
  assert.equal(new RecordStore(backend).get("k"), undefined);
});

test("a seal key is 32 bytes and never printed", () => {
  assert.throws(() => new SealKey(new Uint8Array(5)), (e: RecordError) => e.kind === "bad-seal-key");
  const k = key(9);
  for (const out of [String(k), JSON.stringify(k), inspect(k, { showHidden: true, depth: 5 }), inspect(new RecordStore(new MemoryBackend()).withSealKey(k), { showHidden: true, depth: 5 })]) {
    assert.ok(!/9{3,}|\\t\\t|\[ *9, *9/.test(out) && !out.includes("<Buffer"), out);
  }
});

test("an unreadable file is a record that does not open, not an empty store", () => {
  const dir = tmp();
  try {
    RecordStore.file(dir).withSealKey(key(7)).put("k", Buffer.from("v"));
    writeFileSync(join(dir, "sessions.json"), "{not json");
    assert.throws(() => RecordStore.file(dir).withSealKey(key(7)).get("k"), (e: RecordError) => e.kind === "unreadable");
    // A write over it would replace what may be recoverable: it fails instead.
    assert.throws(() => RecordStore.file(dir).withSealKey(key(7)).put("j", Buffer.from("w")));
    assert.equal(readFileSync(join(dir, "sessions.json"), "utf8"), "{not json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
