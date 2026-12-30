/** What the host needs of the service's keys, and the real implementation over Ed25519 `did:key` and `eddsa-jcs-2022`. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import {
  attachEddsaJcsProof,
  DidKeyDocumentResolver,
  eddsaJcsHashInput,
  isoSeconds,
  resolveRelationshipKey,
  type DidDocumentResolver,
} from "@openvtc/rp-sdk";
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
  /** Resolves the DID documents of personas. Default: `did:key` only. */
  resolver?: DidDocumentResolver;
  now?: () => number;
}

/** The service's multibase public key, for its DID document. */
export function publicKeyMultibase(seed: Uint8Array): string {
  return `z${base58.encode(new Uint8Array([0xed, 0x01, ...ed25519.getPublicKey(seed)]))}`;
}

type ProofPurpose = "authentication" | "assertionMethod";

/** Signs with the service's key and verifies carried proofs through a DID resolver. */
export class RealCrypto implements Crypto {
  readonly #opts: RealCryptoOptions;
  readonly #resolver: DidDocumentResolver;
  constructor(opts: RealCryptoOptions) {
    this.#opts = opts;
    this.#resolver = opts.resolver ?? new DidKeyDocumentResolver();
  }

  async #sign(doc: Json, purpose: ProofPurpose): Promise<void> {
    const signer = {
      verificationMethod: `${this.#opts.serviceDid}#key-0`,
      sign: (input: Uint8Array) => ed25519.sign(input, this.#opts.seed),
    };
    const created = isoSeconds(new Date((this.#opts.now?.() ?? Date.now() / 1000) * 1000));
    const signed = await attachEddsaJcsProof(doc, signer, { proofPurpose: purpose, created });
    doc.proof = signed.proof;
  }
  signStep(response: Json): Promise<void> {
    return this.#sign(response, "assertionMethod");
  }
  signResponse(response: Json): Promise<void> {
    return this.#sign(response, "authentication");
  }

  async #verify(doc: Json, purpose: ProofPurpose): Promise<string> {
    const issuer = doc.issuer;
    if (typeof issuer !== "string") throw new Error("no issuer");
    const proofs = Array.isArray(doc.proof) ? doc.proof : [doc.proof];
    if (proofs.length !== 1 || typeof proofs[0] !== "object" || proofs[0] === null) throw new Error("one proof required");
    const proof = proofs[0] as Json;
    if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") throw new Error("unsupported proof");
    if (proof.proofPurpose !== purpose) throw new Error("wrong proof purpose");
    const vm = proof.verificationMethod;
    if (typeof vm !== "string" || !vm.startsWith(`${issuer}#`)) throw new Error("verification method is not the issuer's");
    const value = proof.proofValue;
    if (typeof value !== "string" || !value.startsWith("z")) throw new Error("proofValue must be base58btc");
    const sig = base58.decode(value.slice(1));
    const key = await resolveRelationshipKey(this.#resolver, issuer, vm, purpose);
    const input = eddsaJcsHashInput(doc, proof);
    if (sig.length !== 64 || !ed25519.verify(sig, input, key, { zip215: false })) throw new Error("signature does not verify");
    return issuer;
  }
  verifyAuthentication(received: Json): Promise<string> {
    return this.#verify(received, "authentication");
  }
  verifyAssertion(received: Json, _typeUri: string): Promise<string> {
    return this.#verify(received, "assertionMethod");
  }
}
