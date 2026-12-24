/**
 * `did:peer:2` as the kit mints it for a site (`mintSiteIdentity`): an authentication key (`V`), a key agreement key
 * (`E`) and a `dm` service (`S`). A VTA verifies the site's proofs against this document, and the site verifies nothing
 * else of its own, so the document is built from the DID text alone (no network).
 *
 * Verification methods are numbered `#key-1`, `#key-2` in the order the keys appear in the DID, as the did:peer method
 * numbers them.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { signerFromPrivateKey, type Signer } from "@openvtc/trust-tasks-proof";

import type { SiteIdentity } from "./connect.js";
import type { DidDocument } from "./proof.js";

/** The `did:peer:2` document the DID text names, or `undefined` when it is not one this reader understands. */
export function didPeer2Document(did: string): DidDocument | undefined {
  if (!did.startsWith("did:peer:2.")) return undefined;
  const verificationMethod: unknown[] = [];
  const authentication: string[] = [];
  const keyAgreement: string[] = [];
  const service: unknown[] = [];
  let n = 0;
  for (const part of did.slice("did:peer:2.".length).split(".")) {
    const purpose = part[0];
    const value = part.slice(1);
    if (purpose === "V" || purpose === "E") {
      n += 1;
      const id = `${did}#key-${n}`;
      verificationMethod.push({ id, type: "Multikey", controller: did, publicKeyMultibase: value });
      (purpose === "V" ? authentication : keyAgreement).push(id);
    } else if (purpose === "S") {
      try {
        const s = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { t?: string; s?: unknown };
        service.push({ id: `#service-${service.length + 1}`, type: s.t === "dm" ? "DIDCommMessaging" : String(s.t), serviceEndpoint: s.s });
      } catch {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  return { id: did, verificationMethod, authentication, ...(keyAgreement.length ? { keyAgreement } : {}), service } as DidDocument;
}

/** The verification method id of the site's authentication key in its own `did:peer:2`. */
export function siteVerificationMethod(site: SiteIdentity): string {
  const doc = didPeer2Document(site.did);
  const id = doc?.authentication?.[0];
  if (typeof id !== "string") throw new Error("the site's DID has no authentication key");
  return id;
}

/** A signer that signs as the site's `did:peer`, with its authentication key. */
export function siteSigner(site: SiteIdentity): Signer {
  const base = signerFromPrivateKey("ed25519", site.authentication.privateKey);
  if (!ed25519.utils.isValidSecretKey(site.authentication.privateKey)) throw new Error("the site's key is not usable");
  return { curve: "ed25519", verificationMethod: siteVerificationMethod(site), did: site.did, sign: (h) => base.sign(h) };
}
