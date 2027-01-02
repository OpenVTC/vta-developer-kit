/** Helpers for tests of a service built on this package: simulated browsers and wallets, and a crypto that trusts `issuer`. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { attachEddsaJcsProof, ed25519DidKey, isoSeconds } from "@openvtc/rp-sdk";
import type { Crypto } from "./crypto.js";
import { EXCHANGES, TYPES, contextDigest, newUuidUrn, rfc3339, type Exchange, type Json } from "./wire.js";

/** An Ed25519 key a test holds: a browser's `K_b`, a wallet's `K_a`, or a persona. */
export interface TestKey {
  seed: Uint8Array;
  did: string;
  /** The proof's `verificationMethod`. */
  vm: string;
}

export function keyFromSeed(byte: number): TestKey {
  const seed = new Uint8Array(32).fill(byte);
  const did = ed25519DidKey(ed25519.getPublicKey(seed));
  return { seed, did, vm: `${did}#${did.slice("did:key:".length)}` };
}

/** A proof that is shaped like one but proves nothing. */
export function fakeProof(issuer: string, purpose: string, now: number): Json {
  return {
    type: "DataIntegrityProof",
    cryptosuite: "eddsa-jcs-2022",
    verificationMethod: `${issuer}#key-0`,
    created: rfc3339(now),
    proofPurpose: purpose,
    proofValue: "zTestOnly",
  };
}

/**
 * A `Crypto` that trusts a carried document's `issuer` and checks only the purpose the host asked for, so a test exercises the
 * state machine and the binding, not proofs (as `vti-oob-server`'s own flow test does).
 */
export class TrustingCrypto implements Crypto {
  constructor(
    private readonly serviceDid: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}
  async signStep(response: Json): Promise<void> {
    response.proof = fakeProof(this.serviceDid, "assertionMethod", this.now());
  }
  async signResponse(response: Json): Promise<void> {
    response.proof = fakeProof(this.serviceDid, "authentication", this.now());
  }
  async verifyAuthentication(received: Json): Promise<string> {
    return signedFor(received, "authentication");
  }
  async verifyGrant(received: Json, typeUri: string): Promise<string> {
    return signedFor(received, typeUri === EXCHANGES.operational.types.grant ? "authentication" : "assertionMethod");
  }
}

function signedFor(received: Json, purpose: string): string {
  if (received.proof?.proofPurpose !== purpose) throw new Error("wrong purpose");
  return String(received.issuer ?? "");
}

/** Builds documents addressed to `service`, those of a wallet in `exchange`. With `signer`, they carry real proofs; without, a fake one. */
export class DocBuilder {
  constructor(
    readonly service: string,
    readonly now: () => number = () => Math.floor(Date.now() / 1000),
    readonly exchange: Exchange = "attested",
  ) {}

  async doc(
    issuer: TestKey | string,
    task: keyof typeof TYPES,
    payload: Json,
    opts: { parent?: string; purpose?: "authentication" | "assertionMethod"; real?: boolean } = {},
  ): Promise<Json> {
    const did = typeof issuer === "string" ? issuer : issuer.did;
    const purpose = opts.purpose ?? "authentication";
    const d: Json = {
      id: newUuidUrn(),
      type: { ...TYPES, ...EXCHANGES[this.exchange].types }[task],
      issuer: did,
      recipient: this.service,
      issuedAt: rfc3339(this.now()),
      payload,
    };
    if (opts.parent !== undefined) d.parentThreadId = opts.parent;
    if (opts.real && typeof issuer !== "string") {
      const signed = await attachEddsaJcsProof(d, { verificationMethod: issuer.vm, sign: (i) => ed25519.sign(i, issuer.seed) }, {
        proofPurpose: purpose,
        created: isoSeconds(new Date(this.now() * 1000)),
      });
      return signed;
    }
    d.proof = fakeProof(did, purpose, this.now());
    return d;
  }

  identify(who: TestKey | string, requestId: string, approverKey: string, number: string, real = false): Promise<Json> {
    return this.doc(who, "identify", { requestId, approverKey, enteredNumber: number }, { real });
  }

  /** A grant over `step2`, signed as its version requires. */
  grant(
    who: TestKey | string,
    p: { requestId: string; decision?: "approve" | "decline"; sessionKey: string; approverKey: string; origin: string; step2: Json; sessionEndsAt: number },
    real = false,
  ): Promise<Json> {
    return this.doc(
      who,
      "grant",
      {
        requestId: p.requestId,
        ...(this.exchange === "operational" ? { purpose: "login" } : {}),
        decision: p.decision ?? "approve",
        sessionKey: p.sessionKey,
        approverKey: p.approverKey,
        origin: p.origin,
        contextDigest: contextDigest(p.step2),
        sessionEndsAt: rfc3339(p.sessionEndsAt),
      },
      { purpose: EXCHANGES[this.exchange].proofPurpose, real },
    );
  }
}
