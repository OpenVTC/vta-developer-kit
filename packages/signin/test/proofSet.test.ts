// A person whose VTA holds an Ed25519 and an ML-DSA key sends documents with a proof by each, so `proof` is a list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { attachEddsaJcsProof, jcsCanonicalize } from "@openvtc/rp-sdk";
import { base58, base64urlnopad } from "@scure/base";
import { RealCrypto, publicKeyMultibase, type Json } from "../src/index.js";
import { base58Length, decodeBase58 } from "../src/base58.js";
import { publicKeyOf, signatureVerifies } from "../src/proof.js";
import { sameDigest } from "../src/wire.js";
import { TYPES } from "../src/wire.js";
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
const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors");
const copy = (v: Json): Json => JSON.parse(JSON.stringify(v));

const NOW = "2026-12-31T10:00:00Z";

async function signed(proofPurpose: "authentication" | "assertionMethod"): Promise<Json> {
  const body = { id: "urn:uuid:1", type: TYPES.grant, issuer: ALICE, recipient: SERVICE, payload: { a: 1 } };
  const { proof: ed } = (await attachEddsaJcsProof(body, { verificationMethod: ED, sign: (i) => ed25519.sign(i, SEED) }, { proofPurpose, created: NOW })) as Json;
  const { proofValue: _v, ...rest } = ed;
  const config = { ...rest, cryptosuite: "mldsa65-jcs-2024", verificationMethod: ML };
  const hash = (v: Json) => sha384(new TextEncoder().encode(jcsCanonicalize(v)));
  const proofValue = `u${base64urlnopad.encode(ml_dsa65.sign(new Uint8Array([...hash(config), ...hash(body)]), PQ.secretKey))}`;
  return { ...body, proof: [ed, { ...config, proofValue }] };
}

function crypto(document = DOCUMENT) {
  const c = new RealCrypto({ serviceDid: SERVICE, seed: SEED, now: () => Date.parse(NOW) / 1000, resolver: { resolveDidDocument: async () => document as never } });
  return { verify: (doc: Json) => c.verifyAuthentication(doc), c };
}

test("a document with an Ed25519 and an ML-DSA proof is accepted, for either purpose", async () => {
  const { c } = crypto();
  assert.equal(await c.verifyAuthentication(await signed("authentication")), ALICE);
  assert.equal(await c.verifyGrant(await signed("assertionMethod"), TYPES.grant), ALICE);
  await assert.rejects(c.verifyGrant(await signed("authentication"), TYPES.grant));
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

test("up to 64 listed keys of a pq signer are read, repeated ones included", async () => {
  const doc = await signed("authentication");
  const pq = (...ids: string[]) => crypto({ ...DOCUMENT, cryptoPosture: "pq", authentication: [...KEYS, ...ids] });
  const others = (n: number) => Array.from({ length: n }, (_, i) => `#other-${i}`);
  const again = (n: number, id: string) => Array<string>(n).fill(id);
  assert.equal(await pq(...again(62, ED)).verify(doc), ALICE);
  await assert.rejects(pq(...again(63, ED)).verify(doc), /more than 64 keys/);
  assert.equal(await pq(...again(7, ML)).verify(doc), ALICE);
  await assert.rejects(pq(...again(8, ML)).verify(doc), /more than 8 keys/);
  assert.equal(await pq(...others(62)).verify(doc), ALICE);
  await assert.rejects(pq(...others(63)).verify(doc), /more than 64 keys/);
  const long = (n: number, characters: number) => {
    const more = others(n).map((id) => ({ id, type: "Multikey", controller: ALICE, publicKeyMultibase: "u".padEnd(characters, "A") }));
    return crypto({ ...DOCUMENT, cryptoPosture: "pq", verificationMethod: [...DOCUMENT.verificationMethod, ...more], authentication: [...KEYS, ...others(n)] });
  };
  assert.equal(await long(7, 201).verify(doc), ALICE);
  await assert.rejects(long(8, 201).verify(doc), /more than 8 keys of over 200 characters/);
  assert.equal(await long(62, 199).verify(doc), ALICE);
});

test("a pq signer whose ML-DSA key is in a JWK is refused", async () => {
  const doc = await signed("authentication");
  const jwk = { id: ML, type: "JsonWebKey", controller: ALICE, publicKeyJwk: { kty: "AKP" } };
  const document = { ...DOCUMENT, cryptoPosture: "pq", verificationMethod: [DOCUMENT.verificationMethod[0], jwk] };
  await assert.rejects(crypto(document).verify({ ...doc, proof: doc.proof[0] }));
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

/** `@scure/base` writes no value this long. */
function encodeBase58(bytes: Uint8Array): string {
  let text = "";
  for (let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`); n > 0n; n /= 58n) text = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(n % 58n)] + text;
  return text;
}

test("an mldsa87-jcs-2024 proof is accepted beside the Ed25519 proof", async () => {
  const { secretKey, publicKey } = ml_dsa87.keygen(SEED);
  const doc = await signed("authentication");
  const { proof, ...body } = doc;
  const { proofValue: _v, ...rest } = proof[1];
  const config = { ...rest, cryptosuite: "mldsa87-jcs-2024" };
  const hash = (v: Json) => sha512(new TextEncoder().encode(jcsCanonicalize(v)));
  const signature = ml_dsa87.sign(new Uint8Array([...hash(config), ...hash(body)]), secretKey);
  const pq = { ...config, proofValue: `z${encodeBase58(signature)}` };
  const key = `z${encodeBase58(new Uint8Array([0x92, 0x24, ...publicKey]))}`;
  const [edKey, pqKey] = DOCUMENT.verificationMethod;
  const c = crypto({ ...DOCUMENT, cryptoPosture: "pq", verificationMethod: [edKey, { ...pqKey, publicKeyMultibase: key }] });
  assert.equal(await c.verify({ ...body, proof: [proof[0], pq] }), ALICE);
  await assert.rejects(c.verify({ ...body, payload: { a: 2 }, proof: [proof[0], pq] }));
  await assert.rejects(c.verify({ ...body, proof: [proof[0], { ...pq, proofValue: pq.proofValue + "11" }] }), /too long|not verify/);
});

test("a proof made by the Rust library that signs for a VTA verifies (mldsa87-jcs-2024)", () => {
  const made = JSON.parse(readFileSync(join(VECTORS, "tdk", "mldsa87-jcs-2024.json"), "utf8"));
  const { publicKey } = ml_dsa87.keygen(Buffer.from(made.seed_hex, "hex"));
  assert.ok(signatureVerifies(made.document, made.expected_proof, publicKey));
  assert.ok(!signatureVerifies({ ...made.document, name: "changed" }, made.expected_proof, publicKey));
});

test("a value is read up to the length it can have", () => {
  for (const size of [34, 2594, 4627]) {
    const largest = new Uint8Array(size).fill(255);
    const text = encodeBase58(largest);
    assert.equal(text.length, base58Length(size));
    assert.deepEqual(decodeBase58(text, size), largest);
    assert.throws(() => decodeBase58(`${text}1`, size), /too long/);
  }
  assert.equal(base58Length(4627), 6319);
  assert.throws(() => decodeBase58("0", 34), /not a base58/);
  assert.ok(sameDigest(`z${"11".repeat(17)}`, `z${"11".repeat(17)}`));
  assert.ok(!sameDigest(`z${"z".repeat(48)}`, `z${"z".repeat(48)}`));
});

test("a proof that was made in the future, or has expired, refuses the document", async () => {
  const accepted = async (times: Json): Promise<boolean> => {
    const { proof, ...body } = await signed("authentication");
    const { proofValue: _v, created: _c, ...rest } = proof[0];
    const config = { ...rest, ...times };
    const hash = (v: Json) => sha256(new TextEncoder().encode(jcsCanonicalize(v)));
    const proofValue = `z${base58.encode(ed25519.sign(new Uint8Array([...hash(config), ...hash(body)]), SEED))}`;
    return crypto().verify({ ...body, proof: { ...config, proofValue } }).then(() => true, () => false);
  };
  for (const ok of [{}, { created: NOW }, { created: "2026-12-31T11:01:00+01:00" }, { created: NOW, expires: "2026-12-31T10:00:01Z" }]) assert.ok(await accepted(ok), JSON.stringify(ok));
  for (const created of ["2026-12-31T10:01:01Z", "2026-02-30T10:00:00Z", "2026-12-31T10:00:00", "yesterday"]) assert.ok(!(await accepted({ created })), created);
  for (const expires of [NOW, "2026-12-31T09:59:59Z", "never"]) assert.ok(!(await accepted({ created: NOW, expires })), expires);
});

for (const size of [44, 65]) {
  test(`the W3C example of mldsa${size}-jcs-2024 verifies`, () => {
    const path = join(VECTORS, "quantum-resistant", `signed-mldsa${size}-jcs-2024.json`);
    const { proof, ...body } = JSON.parse(readFileSync(path, "utf8"));
    const key = publicKeyOf(proof.verificationMethod.slice("did:key:".length).split("#", 1)[0], proof.cryptosuite);
    assert.ok(signatureVerifies(body, proof, key));
    assert.ok(!signatureVerifies({ ...body, name: "changed" }, proof, key));
  });
}
