/**
 * Checking a document's proof when its issuer is not a `did:key`. The published `DataIntegrityProofVerifier` verifies
 * `did:key` only; a VTA's DID is a `did:webvh`, whose keys come from its DID document. This follows the verifier's
 * rules (the proof configuration and the document minus its proof, each hashed, signature over the
 * concatenation; the verification method must belong to the issuer) with the key taken from a resolved document.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { canonicalBytes, DataIntegrityProofVerifier } from "@openvtc/trust-tasks-proof";
import { base58btcDecode } from "@openvtc/vti-didcomm-js/multibase";

import type { Doc } from "./wire.js";

export type DidDocument = { id?: string; verificationMethod?: unknown[]; authentication?: unknown[]; assertionMethod?: unknown[]; service?: unknown[]; cryptoPosture?: unknown };

/** How the kit checks a proof of one cryptosuite: the key's multicodec, the hash of its hash data, and the signature. */
type Suite = {
  codec: readonly number[];
  digest: (data: Uint8Array) => Uint8Array;
  verify: (signature: Uint8Array, data: Uint8Array, key: Uint8Array) => boolean;
};

const ED25519 = "eddsa-jcs-2022";

/** W3C Data Integrity EdDSA and Quantum-Resistant Cryptosuites v1.0; `mldsa87-jcs-2024` is the VTA's own. */
const SUITES: ReadonlyMap<string, Suite> = new Map([
  [ED25519, { codec: [0xed, 0x01], digest: sha256, verify: (s, d, k) => ed25519.verify(s, d, k, { zip215: false }) }],
  ["mldsa44-jcs-2024", { codec: [0x90, 0x24], digest: sha256, verify: (s, d, k) => ml_dsa44.verify(s, d, k) }],
  ["mldsa65-jcs-2024", { codec: [0x91, 0x24], digest: sha384, verify: (s, d, k) => ml_dsa65.verify(s, d, k) }],
  ["mldsa87-jcs-2024", { codec: [0x92, 0x24], digest: sha512, verify: (s, d, k) => ml_dsa87.verify(s, d, k) }],
] satisfies [string, Suite][]);

/** Most proofs one document may carry. A signer has a key or two; the bound keeps a long list from buying work. */
const MAX_PROOFS = 8;

/** The longest key or signature is an ML-DSA-87 signature, 4,627 bytes. Base58 takes quadratic time, so more is not decoded. */
const MAX_MULTIBASE = 6_500;

/** Most keys read from one relationship of a DID document. */
const MAX_LISTED_KEYS = 64;
/** Most of them that may be long, as post-quantum keys are. */
const MAX_LONG_KEYS = 8;
/** A multikey of more characters is long. An Ed25519 key has 48. */
const LONG_KEY_CHARS = 200;

/** Multibase base58btc (`z`) or base64url without padding (`u`), the two that proofs and keys use. */
function decodeMultibase(text: string): Uint8Array {
  if (text.length > MAX_MULTIBASE) throw new Error("too long");
  if (text.startsWith("z")) return base58btcDecode(text.slice(1));
  if (!text.startsWith("u")) throw new Error("not base58btc or base64url multibase");
  const bytes = Buffer.from(text.slice(1), "base64url");
  if (bytes.toString("base64url") !== text.slice(1)) throw new Error("not base64url");
  return new Uint8Array(bytes);
}

/** The key bytes of a verification method, when the key is of the type `suite` signs with. */
function keyOf(method: Record<string, unknown>, suite: Suite): Uint8Array | null {
  const mb = method["publicKeyMultibase"];
  if (typeof mb === "string") {
    const bytes = decodeMultibase(mb);
    return suite.codec.every((b, i) => bytes[i] === b) ? bytes.slice(suite.codec.length) : null;
  }
  const jwk = method["publicKeyJwk"] as { kty?: string; crv?: string; x?: string } | undefined;
  if (suite.codec[0] === 0xed && jwk?.kty === "OKP" && jwk.crv === "Ed25519" && typeof jwk.x === "string") return new Uint8Array(Buffer.from(jwk.x, "base64url"));
  return null;
}

/** The verification method `id` in `document`, when the document lists it under `purpose`. */
function methodIn(document: DidDocument, id: string, purpose: Purpose): Record<string, unknown> | null {
  const did = document.id;
  if (typeof did !== "string") return null;
  const isIt = (m: unknown): m is Record<string, unknown> => typeof m === "object" && m !== null && absolute(did, (m as { id?: unknown }).id) === id;
  const listed = (document[purpose] ?? []).find((e) => isIt(e) || (typeof e === "string" && absolute(did, e) === id));
  if (typeof listed === "string") return (document.verificationMethod ?? []).find(isIt) ?? null;
  return isIt(listed) ? listed : null;
}

const absolute = (did: string, id: unknown): string => (typeof id !== "string" ? "" : id.startsWith("#") ? did + id : id);

/** How far ahead of the kit's clock a proof may be made, as in the published verifier. */
const CLOCK_SKEW_MS = 60_000;

/** Whether the proof was not made in the future and has not expired, which it has at `expires` itself. Each time may be absent; one that cannot be read refuses. */
function isCurrent({ created, expires }: Proof, nowMs: number): boolean {
  return (created === undefined || instant(created) <= nowMs + CLOCK_SKEW_MS) && (expires === undefined || instant(expires) > nowMs);
}

/** The milliseconds of a date and time with an offset (RFC 3339), or NaN, which no comparison accepts. */
function instant(text: unknown): number {
  const m = typeof text === "string" ? /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.exec(text) : null;
  // `Date.parse` makes 2 March of 30 February: the day must come back as it was written.
  const midnight = m ? Date.parse(`${m[1]}T00:00:00Z`) : NaN;
  if (!m || Number.isNaN(midnight) || !new Date(midnight).toISOString().startsWith(m[1]!)) return NaN;
  return Date.parse(m[0]);
}

/**
 * Whether the proofs of `doc`, whose issuer must be `expectedIssuer`, are valid: one proof, or a proof set (SPEC §4.7.4) such as
 * the Ed25519 and ML-DSA proofs of a hybrid VTA. Each is made over the document without its `proof`.
 *
 * - Every proof must be valid. One that is not, or whose suite the kit does not know, refuses the document.
 * - Each is made by a key that the issuer's DID document lists for the proof's purpose, not in the future, and has not expired.
 * - The Ed25519 proof must be there.
 * - An issuer whose DID document declares the `pq` posture must also send a proof for each ML-DSA suite it lists a key for.
 *
 * A single Ed25519 proof is accepted from any other issuer whose document lists a second key: some VTAs sign that way.
 *
 * A `did:key` issuer has one key and goes to the published verifier; any other needs `resolve`, which answers the issuer's
 * DID document.
 */
export async function verifyProof(doc: Doc, expectedIssuer: string, resolve: (did: string) => Promise<DidDocument>, now: () => number): Promise<boolean> {
  if (doc.issuer !== expectedIssuer || !doc.proof) return false;
  if (expectedIssuer.startsWith("did:key:")) return new DataIntegrityProofVerifier({ now }).verify(doc);
  const proofs = [doc.proof].flat() as unknown[];
  if (proofs.length > MAX_PROOFS || !proofs.every((p) => wellFormed(p, expectedIssuer))) return false;
  const suites = new Set(proofs.map((p) => p.cryptosuite));
  const purpose = proofs[0]?.proofPurpose;
  if (!purpose || proofs.some((p) => p.proofPurpose !== purpose) || !suites.has(ED25519)) return false;
  if (!proofs.every((p) => isCurrent(p, now()))) return false;
  try {
    const document = await resolve(expectedIssuer);
    const { proof: _p, ...body } = doc;
    const bodyBytes = canonicalBytes(body);
    const valid = proofs.every((proof) => {
      const method = methodIn(document, proof.verificationMethod, purpose);
      return method !== null && signatureVerifies(bodyBytes, proof, method);
    });
    return valid && requiredSuites(document, purpose).every((s) => suites.has(s));
  } catch {
    return false;
  }
}

/**
 * The suites an issuer that declares the `pq` posture must sign with: each one it lists a key for under `purpose`
 * (`vta/dids/_shared/0.5` §21, SPEC §4.7.4 "published-algorithm rule"). Without it, removing the ML-DSA proof goes unnoticed.
 *
 * A key that is listed more than once is read once. Throws for more than `MAX_LISTED_KEYS` keys or `MAX_LONG_KEYS` long ones, before any is decoded, and for an ML-DSA key in a JWK,
 * which the kit does not read.
 */
function requiredSuites(document: DidDocument, purpose: Purpose): string[] {
  if (document.cryptoPosture !== "pq") return [];
  const ids = new Set((document[purpose] ?? []).map((e) => absolute(document.id ?? "", typeof e === "string" ? e : (e as { id?: unknown } | null)?.id)));
  if (ids.size > MAX_LISTED_KEYS) throw new Error(`more than ${MAX_LISTED_KEYS} keys`);
  const methods = [...ids].map((id) => methodIn(document, id, purpose));
  const isLong = (mb: unknown) => typeof mb === "string" && mb.length > LONG_KEY_CHARS;
  if (methods.filter((m) => isLong(m?.["publicKeyMultibase"])).length > MAX_LONG_KEYS) throw new Error(`more than ${MAX_LONG_KEYS} keys of over ${LONG_KEY_CHARS} characters`);
  const keys = methods.map((method) => {
    if ((method?.["publicKeyJwk"] as { kty?: unknown } | undefined)?.kty === "AKP") throw new Error("an ML-DSA key in a JWK");
    const mb = method?.["publicKeyMultibase"];
    return typeof mb === "string" ? decodeMultibase(mb) : null;
  });
  return [...SUITES].filter(([, { codec }]) => keys.some((k) => k && codec.every((b, i) => k[i] === b))).map(([name]) => name);
}

/** Whether the signature of `proof` over `body` (canonical, without its `proof`) verifies with the key of `method`. */
export function signatureVerifies(body: Uint8Array, proof: Proof, method: Record<string, unknown>): boolean {
  const { proofValue, ...config } = proof;
  const suite = SUITES.get(config.cryptosuite);
  const key = suite && keyOf(method, suite);
  if (!suite || !key) return false;
  const hash = new Uint8Array([...suite.digest(canonicalBytes(config)), ...suite.digest(body)]);
  return suite.verify(decodeMultibase(proofValue), hash, key);
}

type Purpose = "authentication" | "assertionMethod";
type Proof = { type: string; cryptosuite: string; verificationMethod: string; proofPurpose: Purpose; proofValue: string; created?: unknown; expires?: unknown };

/** A proof in a suite the kit knows, by a key of `issuer`, for a purpose a document is signed for, and not a link of a proof chain. */
function wellFormed(proof: unknown, issuer: string): proof is Proof {
  if (typeof proof !== "object" || proof === null || "previousProof" in proof) return false;
  const p = proof as Record<string, unknown>;
  return (
    p["type"] === "DataIntegrityProof" &&
    typeof p["cryptosuite"] === "string" &&
    SUITES.has(p["cryptosuite"]) &&
    typeof p["proofValue"] === "string" &&
    typeof p["verificationMethod"] === "string" &&
    p["verificationMethod"].split("#", 1)[0] === issuer &&
    (p["proofPurpose"] === "authentication" || p["proofPurpose"] === "assertionMethod")
  );
}
