import { FetchCode, didPeer2Document } from "../src/index.js";
import { verifyProof, type DidDocument } from "../src/proof.js";
import type { Doc } from "../src/wire.js";

export { FetchCode, didPeer2Document };

/** Whether `doc`'s proof verifies as `issuer`, resolving it through `resolve`. */
export function verifyProofFor(doc: Doc, issuer: string, resolve: (did: string) => Promise<DidDocument>): Promise<boolean> {
  return verifyProof(doc, issuer, resolve, () => Date.parse("2027-01-15T08:00:05Z"));
}
