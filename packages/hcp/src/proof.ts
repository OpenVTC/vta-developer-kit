/**
 * Checking a document's proof when its issuer is not a `did:key`. The published `DataIntegrityProofVerifier` verifies
 * `did:key` only; a VTA's DID is a `did:webvh`, whose keys come from its DID document. This follows the verifier's
 * rules (eddsa-jcs-2022: the proof configuration and the document minus its proof, each hashed, signature over the
 * concatenation; the verification method must belong to the issuer) with the key taken from a resolved document.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalBytes, DataIntegrityProofVerifier, fromMultibase, publicKeyFromDidKey, type PublicKey } from "@openvtc/trust-tasks-proof";

import type { Doc } from "./wire.js";

export type DidDocument = { id?: string; verificationMethod?: unknown[]; authentication?: unknown[]; assertionMethod?: unknown[]; service?: unknown[] };

function keyOf(method: Record<string, unknown>): PublicKey | null {
  const mb = method["publicKeyMultibase"];
  if (typeof mb === "string") return publicKeyFromDidKey(`did:key:${mb}`);
  const jwk = method["publicKeyJwk"] as { kty?: string; crv?: string; x?: string } | undefined;
  if (jwk?.kty === "OKP" && jwk.crv === "Ed25519" && typeof jwk.x === "string") return { curve: "ed25519", bytes: new Uint8Array(Buffer.from(jwk.x, "base64url")) };
  return null;
}

/** The Ed25519 key of `verificationMethod` in `document`, when the document lists it for authentication or assertion. */
export function keyFromDocument(document: DidDocument, verificationMethod: string): PublicKey | null {
  const did = document.id;
  if (typeof did !== "string") return null;
  const abs = (id: string): string => (id.startsWith("#") ? did + id : id);
  const authorised = new Set<string>();
  for (const rel of [document.authentication, document.assertionMethod]) {
    for (const e of rel ?? []) {
      if (typeof e === "string") authorised.add(abs(e));
      else if (e && typeof e === "object" && typeof (e as { id?: unknown }).id === "string") authorised.add(abs((e as { id: string }).id));
    }
  }
  if (!authorised.has(verificationMethod)) return null;
  for (const m of document.verificationMethod ?? []) {
    if (m && typeof m === "object" && abs(String((m as { id?: unknown }).id)) === verificationMethod) return keyOf(m as Record<string, unknown>);
  }
  for (const rel of [document.authentication, document.assertionMethod]) {
    for (const e of rel ?? []) {
      if (e && typeof e === "object" && abs(String((e as { id?: unknown }).id)) === verificationMethod) return keyOf(e as Record<string, unknown>);
    }
  }
  return null;
}

/**
 * Whether `doc`'s proof verifies and its issuer is `expectedIssuer`. A `did:key` issuer goes to the published verifier;
 * any other issuer needs `resolve`, which answers the issuer's DID document.
 */
export async function verifyProof(
  doc: Doc,
  expectedIssuer: string,
  resolve: (did: string) => Promise<DidDocument>,
  now: () => number,
): Promise<boolean> {
  if (doc.issuer !== expectedIssuer) return false;
  const proof = doc.proof;
  if (!proof || Array.isArray(proof)) return false;
  if (expectedIssuer.startsWith("did:key:")) return new DataIntegrityProofVerifier({ now }).verify(doc);
  if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") return false;
  if (proof.verificationMethod.split("#", 1)[0] !== expectedIssuer) return false;
  if (proof.proofPurpose !== "authentication" && proof.proofPurpose !== "assertionMethod") return false;
  let key: PublicKey | null;
  try {
    key = keyFromDocument(await resolve(expectedIssuer), proof.verificationMethod);
  } catch {
    return false;
  }
  if (!key || key.curve !== "ed25519") return false;
  try {
    const { proofValue, ...config } = proof;
    const { proof: _p, ...body } = doc;
    const hash = new Uint8Array([...sha256(canonicalBytes(config)), ...sha256(canonicalBytes(body))]);
    return ed25519.verify(fromMultibase(proofValue), hash, key.bytes, { zip215: false });
  } catch {
    return false;
  }
}
