/**
 * Verifies the proof, or the proof set (SPEC §4.7.4), of a document. A person whose VTA holds an Ed25519 and an ML-DSA key sends
 * documents with a proof by each. The rules are those of `packages/hcp/src/proof.ts`; keep the two the same
 * (`requireMethod` is only here: only a sign-in has a grant).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { base64urlnopad } from "@scure/base";
import { jcsCanonicalize, resolveRelationshipKey, type DidDocument, type DidDocumentResolver, type VerificationMethod } from "@openvtc/rp-sdk";
import { base58Length, decodeBase58 } from "./base58.js";
import type { Json } from "./wire.js";

export type ProofPurpose = "authentication" | "assertionMethod";

/** How a proof of one cryptosuite is checked: the key's multicodec, the hash of its hash data, and the signature. */
type Suite = {
  codec: readonly [number, number];
  digest: (data: Uint8Array) => Uint8Array;
  verify: (signature: Uint8Array, data: Uint8Array, key: Uint8Array) => boolean;
};

const ED25519 = "eddsa-jcs-2022";

const SUITES: ReadonlyMap<string, Suite> = new Map([
  [ED25519, { codec: [0xed, 0x01], digest: sha256, verify: (s, d, k) => s.length === 64 && ed25519.verify(s, d, k, { zip215: false }) }],
  ["mldsa44-jcs-2024", { codec: [0x90, 0x24], digest: sha256, verify: (s, d, k) => ml_dsa44.verify(s, d, k) }],
  ["mldsa65-jcs-2024", { codec: [0x91, 0x24], digest: sha384, verify: (s, d, k) => ml_dsa65.verify(s, d, k) }],
  ["mldsa87-jcs-2024", { codec: [0x92, 0x24], digest: sha512, verify: (s, d, k) => ml_dsa87.verify(s, d, k) }],
] satisfies [string, Suite][]);

/** Most proofs one document may carry. */
const MAX_PROOFS = 8;

/** The longest key or signature is an ML-DSA-87 signature. */
const MAX_BYTES = 4_627;

/** Most entries of one relationship of a DID document. One listed twice counts twice. */
const MAX_LISTED_KEYS = 64;
/** Most of them that may be long, as post-quantum keys are. */
const MAX_LONG_KEYS = 8;
/** A multikey of more characters is long. An Ed25519 key has 48. */
const LONG_KEY_CHARS = 200;

/**
 * Check every proof of `doc`, each made for `purpose` by a key that its issuer's DID document lists for it.
 *
 * - Every proof must be valid. One that is not, or whose suite this package does not know, refuses the document.
 * - None may have been made in the future, or have expired.
 * - The Ed25519 proof must be there.
 * - An issuer whose DID document declares the `pq` posture must also send a proof for each ML-DSA suite it lists a key for.
 *
 * `requireMethod`, when given, also decides about the key of each proof, and throws for one that may not sign this document.
 *
 * Returns the proven signer, the document's issuer. Throws if the document is refused.
 */
export async function verifyProofs(
  doc: Json,
  purpose: ProofPurpose,
  resolver: DidDocumentResolver,
  nowMs: number,
  requireMethod?: (document: DidDocument, methodId: string) => void,
): Promise<string> {
  const issuer = doc.issuer;
  if (typeof issuer !== "string") throw new Error("no issuer");
  const proofs: Json[] = Array.isArray(doc.proof) ? doc.proof : [doc.proof];
  if (proofs.length > MAX_PROOFS) throw new Error("too many proofs");
  for (const proof of proofs) {
    if (typeof proof !== "object" || proof === null || proof.type !== "DataIntegrityProof" ) throw new Error("not a proof");
    if (!SUITES.has(proof.cryptosuite)) throw new Error("unsupported cryptosuite");
    if ("previousProof" in proof) throw new Error("a proof chain is not supported");
    if (proof.proofPurpose !== purpose) throw new Error("wrong proof purpose");
    const vm = proof.verificationMethod;
    if (typeof vm !== "string" || !vm.startsWith(`${issuer}#`)) throw new Error("verification method is not the issuer's");
    if (typeof proof.proofValue !== "string") throw new Error("no proofValue");
    if (!isCurrent(proof, nowMs)) throw new Error("the proof was made in the future, or has expired");
  }
  const suites = new Set(proofs.map((p) => p.cryptosuite));
  if (!suites.has(ED25519)) throw new Error("an Ed25519 proof is required");

  const document = await resolver.resolveDidDocument(issuer);
  if (document.id !== issuer) throw new Error("the resolved document is another DID's");
  const { proof: _p, ...body } = doc;
  for (const proof of proofs) {
    requireMethod?.(document, proof.verificationMethod);
    const key = proof.cryptosuite === ED25519 ? await resolveRelationshipKey({ resolveDidDocument: async () => document }, issuer, proof.verificationMethod, purpose) : keyIn(document, proof, purpose);
    if (!signatureVerifies(body, proof, key)) throw new Error("signature does not verify");
  }
  if (!requiredSuites(document, purpose).every((s) => suites.has(s))) throw new Error("a proof is missing");
  return issuer;
}

/**
 * The suites an issuer that declares the `pq` posture must sign with: each one it lists a key for under `purpose`
 * (`vta/dids/_shared/0.5` §21, SPEC §4.7.4 "published-algorithm rule"). Without it, removing the ML-DSA proof goes unnoticed.
 *
 * Throws for more than `MAX_LISTED_KEYS` keys or `MAX_LONG_KEYS` long ones, before any is decoded, and for an ML-DSA key in a JWK,
 * which the kit does not read.
 */
function requiredSuites(document: DidDocument, purpose: ProofPurpose): string[] {
  if ((document as Json).cryptoPosture !== "pq") return [];
  const ids = (document[purpose] ?? []).map((entry) => absolute(document, typeof entry === "string" ? entry : entry.id));
  if (ids.length > MAX_LISTED_KEYS) throw new Error(`more than ${MAX_LISTED_KEYS} keys`);
  const methods = ids.map((id) => methodIn(document, id, purpose));
  if (methods.filter((m) => (m?.publicKeyMultibase?.length ?? 0) > LONG_KEY_CHARS).length > MAX_LONG_KEYS) throw new Error(`more than ${MAX_LONG_KEYS} keys of over ${LONG_KEY_CHARS} characters`);
  const keys = methods.map((method) => {
    if (method?.publicKeyJwk?.kty === "AKP") throw new Error("an ML-DSA key in a JWK");
    return method?.publicKeyMultibase === undefined ? null : decodeMultibase(method.publicKeyMultibase);
  });
  return [...SUITES].filter(([, suite]) => keys.some((k) => k && isOfType(k, suite))).map(([name]) => name);
}

/** How far ahead of the service's clock a proof may be made, as in the Trust Tasks library's verifier. */
const PROOF_SKEW_MS = 60_000;

/** Whether the proof was not made in the future and has not expired, which it has at `expires` itself. Each time may be absent; one that cannot be read refuses. */
function isCurrent({ created, expires }: Json, nowMs: number): boolean {
  return (created === undefined || instant(created) <= nowMs + PROOF_SKEW_MS) && (expires === undefined || instant(expires) > nowMs);
}

/** The milliseconds of a date and time with an offset (RFC 3339), or NaN, which no comparison accepts. */
function instant(text: unknown): number {
  const m = typeof text === "string" ? /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.exec(text) : null;
  // `Date.parse` makes 2 March of 30 February: the day must come back as it was written.
  const midnight = m ? Date.parse(`${m[1]}T00:00:00Z`) : NaN;
  if (!m || Number.isNaN(midnight) || !new Date(midnight).toISOString().startsWith(m[1]!)) return NaN;
  return Date.parse(m[0]);
}

/** Whether the signature of `proof` over `body` (a document without its `proof`) verifies with the raw public key `key`. */
export function signatureVerifies(body: Json, proof: Json, key: Uint8Array): boolean {
  const suite = SUITES.get(proof.cryptosuite);
  if (!suite) return false;
  const { proofValue, ...config } = proof;
  const hash = (value: Json) => suite.digest(new TextEncoder().encode(jcsCanonicalize(value)));
  return suite.verify(decodeMultibase(proofValue), new Uint8Array([...hash(config), ...hash(body)]), key);
}

const absolute = (document: DidDocument, ref: string): string => (ref.startsWith("#") ? document.id + ref : ref);

/** The verification method `id` in `document`, when the document lists it under `purpose`. */
function methodIn(document: DidDocument, id: string, purpose: ProofPurpose): VerificationMethod | undefined {
  const wanted = absolute(document, id);
  const isIt = (entry: string | VerificationMethod) => absolute(document, typeof entry === "string" ? entry : entry.id) === wanted;
  const listed = (document[purpose] ?? []).find(isIt);
  return typeof listed === "string" ? (document.verificationMethod ?? []).find(isIt) : listed;
}

/** The ML-DSA key of `proof` in the issuer's document, which must list it under `purpose`. (rp-sdk reads Ed25519 keys only.) */
function keyIn(document: DidDocument, proof: Json, purpose: ProofPurpose): Uint8Array {
  const multikey = methodIn(document, proof.verificationMethod, purpose)?.publicKeyMultibase;
  if (!multikey) throw new Error(`the key is not listed under ${purpose}`);
  return publicKeyOf(multikey, proof.cryptosuite);
}

const isOfType = (multikey: Uint8Array, suite: Suite): boolean => suite.codec.every((b, i) => multikey[i] === b);

/** The raw public key in a multikey, which must be of the type `cryptosuite` signs with. */
export function publicKeyOf(multikey: string, cryptosuite: string): Uint8Array {
  const bytes = decodeMultibase(multikey);
  const suite = SUITES.get(cryptosuite);
  if (!suite || !isOfType(bytes, suite)) throw new Error("the key is of another type");
  return bytes.slice(2);
}

/** Multibase base58btc (`z`) or base64url without padding (`u`), the two that proofs and keys use. */
function decodeMultibase(text: string): Uint8Array {
  if (text.length > 1 + base58Length(MAX_BYTES)) throw new Error("too long");
  if (text.startsWith("z")) return decodeBase58(text.slice(1), MAX_BYTES);
  if (text.startsWith("u")) return base64urlnopad.decode(text.slice(1));
  throw new Error("not base58btc or base64url multibase");
}
