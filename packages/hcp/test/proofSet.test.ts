// A hybrid VTA (Ed25519 and ML-DSA under `authentication`) signs each document twice, so `proof` is a list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalBytes, signTrustTask, toMultibase } from "@openvtc/trust-tasks-proof";

import { VirtualClock, type Doc } from "../src/index.js";
import { signatureVerifies, verifyProof, type DidDocument } from "../src/proof.js";
import { START_MS } from "../src/testing/kit.js";
import { FakeVta, PURPOSE, createKit } from "../src/testing/index.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const] };

/** An answer as a hybrid VTA signs it, that VTA's DID document, and a check of the answer. */
async function answered(hybrid = true) {
  const clock = new VirtualClock(START_MS);
  const vta = new FakeVta(clock, { hybrid });
  const kit = createKit({ vta, clock });
  const answer = await vta.handle({ id: "urn:uuid:r1", type: "https://trusttasks.org/spec/x/0.1", issuer: kit.identity.did, recipient: "did:web:other.example" } as Doc);
  const document = vta.didDocument();
  const check = (doc: Doc, d: DidDocument = document) => verifyProof(doc, vta.did, async () => d, clock.now);
  return { answer: answer as Doc & { proof: any[] }, document, check, vta, clock };
}
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("a client works with a hybrid VTA, whose every document has two proofs", async () => {
  const clock = new VirtualClock(START_MS);
  const kit = createKit({ clock, vta: new FakeVta(clock, { hybrid: true }) });
  const { id } = await kit.client.requestAccess({ ...REQUEST, target: { vta: kit.vta.did } });
  await kit.provider.decide(id, "approve");
  await kit.client.waitForGrant(id);
  kit.client.confirm(id);
  assert.ok((await kit.client.query(id, { purpose: PURPOSE })).entries.length > 0);
});

test("both proofs are checked, and one proof from a VTA with two keys is still accepted", async () => {
  const { answer, check } = await answered();
  assert.ok(await check(answer));
  assert.ok(await check({ ...answer, proof: [...answer.proof].reverse() } as Doc));
  assert.ok(await check({ ...answer, proof: answer.proof[0] } as Doc));
});

test("one invalid proof refuses the document, whichever it is", async () => {
  const { answer, document, check } = await answered();
  const flip = (value: string) => value.slice(0, 20) + (value[20] === "A" ? "B" : "A") + value.slice(21);
  for (const i of [0, 1]) {
    const bad = copy(answer);
    bad.proof[i].proofValue = flip(bad.proof[i].proofValue);
    assert.equal(await check(bad), false, `the signature of proof ${i}`);
    const later = copy(answer);
    later.proof[i].created = "2026-11-25T09:59:59Z";
    assert.equal(await check(later), false, `the configuration of proof ${i}`);
  }
  assert.equal(await check({ ...answer, payload: { changed: true } } as Doc), false, "the document");
  const unlisted = copy(document);
  unlisted.authentication!.pop();
  assert.equal(await check(answer, unlisted), false, "a key the document lists for nothing");
  const other = copy(document) as any;
  other.verificationMethod[1].publicKeyMultibase = other.verificationMethod[0].publicKeyMultibase;
  assert.equal(await check(answer, other), false, "a key of another type");
});

test("the Ed25519 proof must be there, and the list must be one signer's independent proofs", async () => {
  const { answer, check, vta } = await answered();
  const [ed, pq] = answer.proof;
  const cases: [string, unknown][] = [
    ["empty", []],
    ["ML-DSA alone", [pq]],
    ["ML-DSA alone, not in a list", pq],
    ["not a proof", [ed, null]],
    ["another signer's", [ed, { ...pq, verificationMethod: "did:web:other.example#key-1" }]],
    ["another purpose", [ed, { ...pq, proofPurpose: "assertionMethod" }]],
    ["a chain", [ed, { ...pq, previousProof: "urn:uuid:p1" }]],
    ["too many", Array.from({ length: 9 }, () => ed)],
  ];
  for (const [name, proof] of cases) assert.equal(await check({ ...answer, proof } as Doc), false, name);
  assert.equal(await verifyProof({ ...answer, issuer: "did:web:other.example" } as Doc, vta.did, async () => ({}), () => START_MS), false);
});

test("a proof of a suite the kit does not know refuses the document, whatever stands beside it", async () => {
  const { answer, check } = await answered();
  const [ed, pq] = answer.proof;
  const unknown = { ...pq, cryptosuite: "new-2030" };
  for (const proof of [[ed, unknown], [unknown, ed], [ed, pq, unknown], unknown]) assert.equal(await check({ ...answer, proof } as Doc), false);
});

test("the key must be listed for the purpose that the proof states", async () => {
  const { answer, document, check } = await answered(false);
  assert.ok(await check(answer));
  assert.equal(await check(answer, { ...document, authentication: [], assertionMethod: document.authentication! }), false);
});

test("a proof that was made in the future, or has expired, refuses the document", async () => {
  const { vta, document } = await answered(false);
  const NOW = "2026-11-25T10:00:00Z";
  const accepted = (times: { created?: string; expires?: string }) => {
    const { proof, ...body } = signTrustTask({ id: "urn:uuid:t", type: "https://trusttasks.org/spec/x/0.1", issuer: vta.did, payload: {} } as Doc, vta.signer) as Doc & { proof: any };
    const { proofValue: _v, created: _c, ...rest } = proof;
    const config = { ...rest, ...times };
    const hash = new Uint8Array([...sha256(canonicalBytes(config)), ...sha256(canonicalBytes(body))]);
    const doc = { ...body, proof: { ...config, proofValue: toMultibase(ed25519.sign(hash, vta.signingKey)) } } as unknown as Doc;
    return verifyProof(doc, vta.did, async () => document, () => Date.parse(NOW));
  };
  for (const ok of [{}, { created: NOW }, { created: "2026-11-25T11:01:00+01:00" }, { created: "2026-11-25T10:00:00.123Z" }, { created: NOW, expires: "2026-11-25T10:00:01Z" }]) assert.ok(await accepted(ok), JSON.stringify(ok));
  for (const created of ["2026-11-25T10:01:01Z", "2026-02-30T10:00:00Z", "2026-13-01T10:00:00Z", "2026-11-25T10:00:00", "yesterday"]) assert.equal(await accepted({ created }), false, created);
  for (const expires of [NOW, "2026-11-25T09:59:59Z", "2027-02-30T10:00:00Z", "never"]) assert.equal(await accepted({ created: NOW, expires }), false, expires);
});

test("a signer that declares the pq posture must send a proof for each ML-DSA key it lists", async () => {
  const { answer, document, check } = await answered();
  const alone = { ...answer, proof: answer.proof[0] } as Doc;
  const pq: DidDocument = { ...document, cryptoPosture: "pq" };
  const [edKey, pqKey] = document.verificationMethod as { id: string }[];
  assert.ok(await check(answer, pq));
  assert.equal(await check(alone, pq), false);
  assert.equal(await check({ ...answer, proof: [answer.proof[0]] } as Doc, pq), false);
  assert.ok(await check(alone, { ...document, cryptoPosture: "hybrid" }));
  assert.ok(await check(alone, { ...pq, authentication: [edKey!.id] }), "it lists no ML-DSA key for this purpose");
  assert.equal(await check(alone, { ...pq, authentication: [edKey, pqKey].map((k) => k!.id.slice(k!.id.indexOf("#"))) }), false, "a relative reference");
  assert.equal(await check(alone, { ...pq, verificationMethod: [edKey], authentication: [edKey!.id, pqKey] }), false, "an embedded key");
  const renewed = { ...pqKey, id: `${pqKey!.id}-new` };
  assert.equal(await check(answer, { ...pq, verificationMethod: [edKey, renewed], authentication: [edKey!.id, renewed.id] }), false, "a proof by a key it does not list");
});

test("up to 64 listed keys of a pq signer are read, repeated ones included", async () => {
  const { answer, document, check } = await answered();
  const [edKey, pqKey] = document.verificationMethod as { id: string }[];
  const pq = (...ids: string[]): DidDocument => ({ ...document, cryptoPosture: "pq", authentication: [edKey!.id, pqKey!.id, ...ids] });
  const others = (n: number) => Array.from({ length: n }, (_, i) => `#other-${i}`);
  const again = (n: number, id: string) => Array<string>(n).fill(id);
  assert.ok(await check(answer, pq(...again(62, edKey!.id))));
  assert.equal(await check(answer, pq(...again(63, edKey!.id))), false);
  assert.ok(await check(answer, pq(...again(7, pqKey!.id))));
  assert.equal(await check(answer, pq(...again(8, pqKey!.id))), false, "a ninth long key");
  assert.ok(await check(answer, pq(...others(62))));
  assert.equal(await check(answer, pq(...others(63))), false);
  const long = (n: number, characters: number): DidDocument => {
    const more = others(n).map((id) => ({ id, type: "Multikey", controller: document.id, publicKeyMultibase: "u".padEnd(characters, "A") }));
    return { ...pq(...others(n)), verificationMethod: [edKey!, pqKey!, ...more] };
  };
  assert.ok(await check(answer, long(7, 201)));
  assert.equal(await check(answer, long(8, 201)), false, "a ninth long key");
  assert.ok(await check(answer, long(62, 199)));
});

test("a pq signer whose ML-DSA key is in a JWK is refused", async () => {
  const { answer, document, check } = await answered();
  const [edKey, pqKey] = document.verificationMethod as Record<string, unknown>[];
  const jwk = { id: pqKey!["id"], type: "JsonWebKey", controller: document.id, publicKeyJwk: { kty: "AKP" } };
  const alone = { ...answer, proof: answer.proof[0] } as Doc;
  assert.equal(await check(alone, { ...document, cryptoPosture: "pq", verificationMethod: [edKey, jwk] }), false);
});

for (const size of [44, 65]) {
  test(`the W3C example of mldsa${size}-jcs-2024 verifies`, () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors", "quantum-resistant", `signed-mldsa${size}-jcs-2024.json`);
    const { proof, ...body } = JSON.parse(readFileSync(path, "utf8"));
    const method = { publicKeyMultibase: proof.verificationMethod.slice("did:key:".length).split("#", 1)[0] };
    assert.ok(signatureVerifies(canonicalBytes(body), proof, method));
    assert.ok(!signatureVerifies(canonicalBytes({ ...body, name: "changed" }), proof, method));
  });
}
