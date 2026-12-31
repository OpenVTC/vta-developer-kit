/** What the host needs of the service's keys, and the real implementation over Ed25519 `did:key` and `eddsa-jcs-2022`. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import {
  attachEddsaJcsProof,
  DidKeyDocumentResolver,
  isoSeconds,
  type DidDocumentResolver,
} from "@openvtc/rp-sdk";
import { verifyProofs, type ProofPurpose } from "./proof.js";
import type { Json } from "./wire.js";

export interface Crypto {
  /** Sign a step or answer for `assertionMethod`, in place (steps 1 and 2, `respond`, `cancel`). */
  signStep(response: Json): Promise<void>;
  /** Sign a response document for `authentication`, in place (the door's other responses). */
  signResponse(response: Json): Promise<void>;
  /** Verify a document's proof, made for `authentication`. Returns the proven signer DID; throws if it does not verify. */
  verifyAuthentication(received: Json): Promise<string>;
  /** Verify a carried document's proof, made for `assertionMethod`. Returns the proven signer DID; throws if it does not verify. */
  verifyAssertion(received: Json, typeUri: string): Promise<string>;
}

export interface RealCryptoOptions {
  /** The service's DID, whose document lists `#key-0`. */
  serviceDid: string;
  /** The 32-byte Ed25519 seed of the service's key. */
  seed: Uint8Array;
  /**
   * Resolves the DID documents of personas. Default: `did:key` only.
   * Return the document whole: without its `cryptoPosture` member, a missing ML-DSA proof is not noticed.
   */
  resolver?: DidDocumentResolver;
  now?: () => number;
}

/** The service's multibase public key, for its DID document. */
export function publicKeyMultibase(seed: Uint8Array): string {
  return `z${base58.encode(new Uint8Array([0xed, 0x01, ...ed25519.getPublicKey(seed)]))}`;
}

/** Signs with the service's key and verifies carried proofs through a DID resolver. */
export class RealCrypto implements Crypto {
  readonly #opts: RealCryptoOptions;
  readonly #resolver: DidDocumentResolver;
  constructor(opts: RealCryptoOptions) {
    this.#opts = opts;
    this.#resolver = opts.resolver ?? new DidKeyDocumentResolver();
  }

  #nowMs(): number {
    return (this.#opts.now?.() ?? Date.now() / 1000) * 1000;
  }

  async #sign(doc: Json, purpose: ProofPurpose): Promise<void> {
    const signer = {
      verificationMethod: `${this.#opts.serviceDid}#key-0`,
      sign: (input: Uint8Array) => ed25519.sign(input, this.#opts.seed),
    };
    const created = isoSeconds(new Date(this.#nowMs()));
    const signed = await attachEddsaJcsProof(doc, signer, { proofPurpose: purpose, created });
    doc.proof = signed.proof;
  }
  signStep(response: Json): Promise<void> {
    return this.#sign(response, "assertionMethod");
  }
  signResponse(response: Json): Promise<void> {
    return this.#sign(response, "authentication");
  }

  verifyAuthentication(received: Json): Promise<string> {
    return verifyProofs(received, "authentication", this.#resolver, this.#nowMs());
  }
  verifyAssertion(received: Json, _typeUri: string): Promise<string> {
    return verifyProofs(received, "assertionMethod", this.#resolver, this.#nowMs());
  }
}
