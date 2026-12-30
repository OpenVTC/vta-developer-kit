/** The service's DID document, as the body only: making a `did:webvh` log and publishing it is the caller's. */
import type { Json } from "./wire.js";

export const TRUST_TASK_BASE_PATH = "/v1";
export const PORTAL_PATH = "/signin";

/**
 * The document for the service's key (one Multikey as `#key-0`, listed for `authentication` and `assertionMethod`) with the
 * `TrustTaskHTTPS` (`<origin>/v1`) and `SignInPortal` (`<origin>/signin`) services. Requires an `https` URL.
 */
export function didDocument(did: string, publicUrl: string, publicKeyMultibase: string): Json {
  if (!did.startsWith("did:")) throw new Error(`not a DID: ${did}`);
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch (e) {
    throw new Error(`bad public URL: ${(e as Error).message}`);
  }
  if (url.protocol !== "https:") throw new Error("the sign-in portal must be an https URL");
  const key = `${did}#key-0`;
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/multikey/v1"],
    id: did,
    verificationMethod: [{ id: key, type: "Multikey", controller: did, publicKeyMultibase }],
    authentication: [key],
    assertionMethod: [key],
    service: [
      { id: `${did}#trust-tasks`, type: "TrustTaskHTTPS", serviceEndpoint: `${url.origin}${TRUST_TASK_BASE_PATH}` },
      { id: `${did}#sign-in-portal`, type: "SignInPortal", serviceEndpoint: `${url.origin}${PORTAL_PATH}` },
    ],
  };
}
