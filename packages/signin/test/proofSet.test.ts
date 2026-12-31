// A person whose VTA holds an Ed25519 and an ML-DSA key sends documents with a proof by each, so `proof` is a list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { attachEddsaJcsProof, jcsCanonicalize } from "@openvtc/rp-sdk";
import { base64urlnopad } from "@scure/base";
import { RealCrypto, publicKeyMultibase, type Json } from "../src/index.js";
import { publicKeyOf, signatureVerifies } from "../src/proof.js";
import { ALICE, SERVICE } from "./rig.js";

const SEED = new Uint8Array(32).fill(3);
const PQ = ml_dsa65.keygen(SEED);
const ED = `${ALICE}#key-1`;
const ML = `${ALICE}#key-5`;
const KEYS = [ED, ML];
const DOCUMENT: Json = {
  id: ALICE,
  verificationMethod: [
    { id: ED, type: "Multikey", controller: ALICE, publicKeyMultibase: publicKeyMultibase(SEED) },
    { id: ML, type: "Multikey", controller: ALICE, publicKeyMultibase: `u${base64urlnopad.encode(new Uint8Array([0x91, 0x24, ...PQ.publicKey]))}` },
  ],
  authentication: KEYS,
  assertionMethod: KEYS,
};
const copy = (v: Json): Json => JSON.parse(JSON.stringify(v));

async function signed(proofPurpose: "authentication" | "assertionMethod"): Promise<Json> {
  const body = { id: "urn:uuid:1", type: "https://trusttasks.org/spec/x/0.1", issuer: ALICE, recipient: SERVICE, payload: { a: 1 } };
  const { proof: ed } = (await attachEddsaJcsProof(body, { verificationMethod: ED, sign: (i) => ed25519.sign(i, SEED) }, { proofPurpose, created: "2026-12-31T10:00:00Z" })) as Json;
  const { proofValue: _v, ...rest } = ed;
  const config = { ...rest, cryptosuite: "mldsa65-jcs-2024", verificationMethod: ML };
  const hash = (v: Json) => sha384(new TextEncoder().encode(jcsCanonicalize(v)));
  const proofValue = `u${base64urlnopad.encode(ml_dsa65.sign(new Uint8Array([...hash(config), ...hash(body)]), PQ.secretKey))}`;
  return { ...body, proof: [ed, { ...config, proofValue }] };
}

function crypto(document = DOCUMENT) {
  const c = new RealCrypto({ serviceDid: SERVICE, seed: SEED, resolver: { resolveDidDocument: async () => document as never } });
  return { verify: (doc: Json) => c.verifyAuthentication(doc), c };
}

test("a document with an Ed25519 and an ML-DSA proof is accepted, for either purpose", async () => {
  const { c } = crypto();
  assert.equal(await c.verifyAuthentication(await signed("authentication")), ALICE);
  assert.equal(await c.verifyAssertion(await signed("assertionMethod"), ""), ALICE);
  await assert.rejects(c.verifyAssertion(await signed("authentication"), ""));
});

test("one Ed25519 proof from a signer with two keys is still accepted", async () => {
  const doc = await signed("authentication");
  assert.equal(await crypto().verify({ ...doc, proof: doc.proof[0] }), ALICE);
  assert.equal(await crypto().verify({ ...doc, proof: [doc.proof[0]] }), ALICE);
});

test("one invalid proof refuses the document, whichever it is", async () => {
  const doc = await signed("authentication");
  for (const i of [0, 1]) {
    const bad = copy(doc);
    const v: string = bad.proof[i].proofValue;
    bad.proof[i].proofValue = v.slice(0, 20) + (v[20] === "A" ? "B" : "A") + v.slice(21);
    await assert.rejects(crypto().verify(bad), `the signature of proof ${i}`);
    const later = copy(doc);
    later.proof[i].created = "2026-12-31T10:00:01Z";
    await assert.rejects(crypto().verify(later), `the configuration of proof ${i}`);
  }
  await assert.rejects(crypto().verify({ ...doc, payload: { a: 2 } }), "the document");
  await assert.rejects(crypto({ ...DOCUMENT, authentication: [ED] }).verify(doc), "a key that is not listed for the purpose");
  await assert.rejects(crypto({ ...DOCUMENT, id: SERVICE }).verify(doc), "another DID's document");
  const other = copy(DOCUMENT);
  other.verificationMethod[1].publicKeyMultibase = other.verificationMethod[0].publicKeyMultibase;
  await assert.rejects(crypto(other).verify(doc), "a key of another type");
});

test("the Ed25519 proof must be there, and the list must be one signer's independent proofs", async () => {
  const doc = await signed("authentication");
  const [ed, pq] = doc.proof;
  const cases: [string, unknown][] = [
    ["none", undefined],
    ["empty", []],
    ["ML-DSA alone", [pq]],
    ["with a null", [ed, null]],
    ["another signer's", [ed, { ...pq, verificationMethod: `${SERVICE}#key-1` }]],
    ["another purpose", [ed, { ...pq, proofPurpose: "assertionMethod" }]],
    ["a chain", [ed, { ...pq, previousProof: "urn:uuid:p1" }]],
    ["too many", Array.from({ length: 9 }, () => ed)],
  ];
  for (const [name, proof] of cases) await assert.rejects(crypto().verify({ ...doc, proof }), name);
});

test("a proof of a suite the package does not know refuses the document, whatever stands beside it", async () => {
  const doc = await signed("authentication");
  const [ed, pq] = doc.proof;
  const unknown = { ...pq, cryptosuite: "new-2030" };
  for (const proof of [[ed, unknown], [unknown, ed], [ed, pq, unknown], unknown]) await assert.rejects(crypto().verify({ ...doc, proof }));
});

test("a signer that declares the pq posture must send a proof for each ML-DSA key it lists", async () => {
  const doc = await signed("authentication");
  const alone = { ...doc, proof: doc.proof[0] };
  const pq = { ...DOCUMENT, cryptoPosture: "pq" };
  const [edKey, pqKey] = DOCUMENT.verificationMethod;
  assert.equal(await crypto(pq).verify(doc), ALICE);
  await assert.rejects(crypto(pq).verify(alone));
  assert.equal(await crypto({ ...DOCUMENT, cryptoPosture: "hybrid" }).verify(alone), ALICE);
  assert.equal(await crypto({ ...pq, authentication: [ED] }).verify(alone), ALICE, "it lists no ML-DSA key for this purpose");
  await assert.rejects(crypto({ ...pq, authentication: ["#key-1", "#key-5"] }).verify(alone), "relative references");
  await assert.rejects(crypto({ ...pq, verificationMethod: [edKey], authentication: [ED, pqKey] }).verify(alone), "an embedded key");
  const renewed = { ...pqKey, id: `${ML}-new` };
  await assert.rejects(crypto({ ...pq, verificationMethod: [edKey, renewed], authentication: [ED, renewed.id] }).verify(doc), "a proof by a key it does not list");
});

for (const size of [44, 65]) {
  test(`the W3C example of mldsa${size}-jcs-2024 verifies`, () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors", "quantum-resistant", `signed-mldsa${size}-jcs-2024.json`);
    const { proof, ...body } = JSON.parse(readFileSync(path, "utf8"));
    const key = publicKeyOf(proof.verificationMethod.slice("did:key:".length).split("#", 1)[0], proof.cryptosuite);
    assert.ok(signatureVerifies(body, proof, key));
    assert.ok(!signatureVerifies({ ...body, name: "changed" }, proof, key));
  });
}
