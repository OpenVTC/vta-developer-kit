/** What the host needs of the service's keys, and the real implementation over Ed25519 `did:key` and `eddsa-jcs-2022`. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import {
  attachEddsaJcsProof,
  DidKeyDocumentResolver,
  isoSeconds,
  type DidDocumentResolver,
} from "@openvtc/rp-sdk";
import { requireApproverMethod } from "./approver.js";
import { verifyProofs, type ProofPurpose } from "./proof.js";
import { EXCHANGES, type Json } from "./wire.js";

export interface Crypto {
  /** Sign a step or answer of the attested exchange for `assertionMethod`, in place (steps 1 and 2, `respond`, `cancel`). */
  signStep(response: Json): Promise<void>;
  /** Sign a response document for `authentication`, in place (the operational exchange's steps, and the door's other responses). */
  signResponse(response: Json): Promise<void>;
  /** Verify a document's proof, made for `authentication`. Returns the proven signer DID; throws if it does not verify. */
  verifyAuthentication(received: Json): Promise<string>;
  /**
   * Verify the proof of a `grant` of the type `typeUri`, made for the purpose that this version names, by a key that may sign the
   * person's decision (`requireApproverMethod`). Returns the proven signer DID; throws if it does not verify.
   */
  verifyGrant(received: Json, typeUri: string): Promise<string>;
}

export interface RealCryptoOptions {
  /** The service's DID, whose document lists `#key-0`. */
  serviceDid: string;
  /** The 32-byte Ed25519 seed of the service's key. */
  seed: Uint8Array;
  /**
   * Resolves the DID documents of personas. Default: `did:key` only.
   * Return the document whole: without its `cryptoPosture` member, a missing ML-DSA proof is not noticed, and without `keyRoles`
   * and `keyAssurance`, a grant signed with the wrong key.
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
  async verifyGrant(received: Json, typeUri: string): Promise<string> {
    const exchange = Object.values(EXCHANGES).find((e) => e.types.grant === typeUri);
    if (exchange === undefined || received.type !== typeUri) throw new Error("not a grant of a known version");
    return verifyProofs(received, exchange.proofPurpose, this.#resolver, this.#nowMs(), requireApproverMethod);
  }
}
