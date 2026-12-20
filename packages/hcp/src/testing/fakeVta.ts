/**
 * A local fake VTA: the provider side of the HCP Trust Tasks the client uses, in one process, with a clock the test
 * moves. It follows `hcp-demo-ts`'s toy provider (a hold with a next step, a grant, a token it keeps only a digest of)
 * and adds what the kit's contract needs: scope checks, idempotent create by document id, versions, withdrawal,
 * directives, revocation notices. It is for tests and demos. It is not a reference provider.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519.js";
import { canonicalize, signerFromPrivateKey, signTrustTask, toMultibase, type Signer } from "@openvtc/trust-tasks-proof";

import type { VirtualClock } from "../clock.js";
import { iso } from "../clock.js";
import { verifyProof, type DidDocument } from "../proof.js";
import { URI, requestIsValid } from "../tasks.js";
import type { Doc } from "../wire.js";

export const PURPOSE = "https://purposes.example/travel-booking";
const NEUTRAL = "The request is not authorized.";
export const HOLD_LIFETIME = 300;
const SEED_ENTRIES = [
  { ref: "hcp-ref-0001", category: "travel_preferences", value: "Prefers aisle seats and early-morning flights." },
  { ref: "hcp-ref-0002", category: "travel_preferences", value: "Avoids overnight layovers." },
  { ref: "hcp-ref-0003", category: "health_context", value: "Severe peanut allergy." },
];

type Failure = "invalid-token" | "credential-invalid" | "subject-unavailable" | "rate-limited" | "unsupported-version";
const FAILURE_WIRE: Record<Failure, { code: string; retryAfterSeconds?: number }> = {
  "invalid-token": { code: "hcp:invalidToken" },
  "credential-invalid": { code: "hcp:credentialInvalid" },
  "subject-unavailable": { code: "unavailable" },
  "rate-limited": { code: "unavailable", retryAfterSeconds: 30 },
  "unsupported-version": { code: "unsupportedVersion" },
};

interface Hold {
  issuer: string;
  canonical: string;
  heldAt: number;
  state: "pending" | "approved" | "declined" | "denied" | "granted" | "expired";
  payload: any;
  grantId?: string;
}
interface Grant {
  grantId: string;
  client: string;
  thread: string;
  digests: Set<string>;
  access: any[];
  categories: string[];
  purposes: string[];
  actions: string[];
  issuedAt: number;
  expiresAt: number;
  status: "active" | "revoked" | "relinquished";
  directives: { id: string; text: string }[];
}
interface Entry {
  ref: string;
  category: string;
  value: string;
  version: number;
  withdrawn: boolean;
}

export class FakeVta {
  readonly did: string;
  readonly signer: Signer;
  readonly encPub: Uint8Array;
  readonly sigPub: Uint8Array;
  readonly decryptionKey: Uint8Array;
  readonly signingKey: Uint8Array;
  reachable = true;
  /** Documents the VTA received, by type, for tests. Payloads are as received (they hold the token). */
  readonly received: Doc[] = [];
  /** Tokens it has issued, for the no-token search. A client never sees this. */
  readonly tokens: string[] = [];
  writes = 0;
  #fail: Failure | undefined;
  readonly holds = new Map<string, Hold>();
  readonly grants: Grant[] = [];
  readonly entries: Entry[] = SEED_ENTRIES.map((e) => ({ ...e, version: 1, withdrawn: false }));
  readonly #creates = new Map<string, { canonical: string; ref: string }>();
  #nextRef = 4;
  /** A push toward the client: set by the loopback. */
  pusher: ((doc: Doc) => Promise<void>) | undefined;
  readonly acks: Doc[] = [];
  readonly #docKey: string;
  readonly #didDoc: DidDocument;

  constructor(
    readonly clock: VirtualClock,
    opts: { did?: string; seed?: number; services?: unknown[] } = {},
  ) {
    this.did = opts.did ?? "did:example:vta";
    this.signingKey = new Uint8Array(32).fill(opts.seed ?? 0x11);
    this.decryptionKey = ed25519.utils.toMontgomerySecret(this.signingKey);
    this.sigPub = ed25519.getPublicKey(this.signingKey);
    this.encPub = ed25519.utils.toMontgomery(this.sigPub);
    const base = signerFromPrivateKey("ed25519", this.signingKey);
    this.#docKey = `${this.did}#key-1`;
    // The VTA signs as its own DID (not a did:key), so the client must resolve its document to verify the proof.
    this.signer = { curve: "ed25519", verificationMethod: this.#docKey, did: this.did, sign: (h) => base.sign(h) };
    this.#didDoc = {
      id: this.did,
      verificationMethod: [{ id: this.#docKey, type: "Multikey", controller: this.did, publicKeyMultibase: toMultibase(new Uint8Array([0xed, 0x01, ...this.sigPub])) }],
      authentication: [this.#docKey],
      service: opts.services ?? [
        { id: "#tsp", type: "TSPTransport", serviceEndpoint: "did:web:mediator.example.com" },
        { id: "#didcomm", type: "DIDCommMessaging", serviceEndpoint: [{ uri: "did:web:mediator.example.com" }] },
      ],
    };
  }

  didDocument(): DidDocument {
    return JSON.parse(JSON.stringify(this.#didDoc)) as DidDocument;
  }

  failNext(code: Failure): void {
    this.#fail = code;
  }

  // ── The person ───────────────────────────────────────────────────────────

  decide(thread: string, decision: "approve" | "decline" | "deny"): void {
    const hold = this.holds.get(thread);
    if (!hold) throw new Error(`no request on ${thread}`);
    this.#expireIfDue(hold);
    if (hold.state !== "pending") return; // an ended thread stays ended
    hold.state = decision === "approve" ? "approved" : decision === "decline" ? "declined" : "denied";
  }

  addDirective(thread: string, text: string): void {
    const grant = this.#grantOfThread(thread);
    grant.directives.push({ id: `urn:uuid:${randomUUID()}`, text });
  }

  /** The person or the provider revokes the grant: the client is told with a notice, and answers it. */
  async revoke(thread: string): Promise<void> {
    const grant = this.#grantOfThread(thread);
    grant.status = "revoked";
    const id = `urn:uuid:${randomUUID()}`;
    const signed = this.#sign({
      id,
      type: URI.revoked,
      issuer: this.did,
      recipient: grant.client,
      issuedAt: iso(this.clock.now()),
      threadId: id,
      payload: { noticeId: `urn:uuid:${randomUUID()}`, grantId: grant.grantId, revokedAt: iso(this.clock.now()) },
    });
    if (this.pusher && this.reachable) await this.pusher(signed);
  }

  /** The signed answer to a "which VTA?" code (`hcp/grants/vta-answer` 0.1), as this VTA would send it. */
  vtaAnswer(recipient: string, requestId: string, opts: { unsigned?: boolean; issuedAt?: number } = {}): Doc {
    const at = opts.issuedAt ?? this.clock.now();
    const doc: Doc = {
      id: `urn:uuid:${randomUUID()}`,
      type: "https://trusttasks.org/spec/hcp/grants/vta-answer/0.1",
      issuer: this.did,
      recipient,
      issuedAt: iso(at),
      expiresAt: iso(at + 600_000),
      payload: { requestId },
    };
    return opts.unsigned ? doc : this.#sign(doc);
  }

  issuedTokens(): string[] {
    return [...this.tokens];
  }

  #grantOfThread(thread: string): Grant {
    const hold = this.holds.get(thread);
    const grant = this.grants.find((g) => g.grantId === hold?.grantId);
    if (!grant) throw new Error(`no grant on ${thread}`);
    return grant;
  }

  // ── Documents ────────────────────────────────────────────────────────────

  #sign<P>(doc: Doc & { payload: P }): Doc {
    return signTrustTask(doc, this.signer, { created: new Date(this.clock.now()) }) as Doc;
  }

  #reply(request: Doc, payload: unknown, type = `${request.type}#response`): Doc {
    return this.#sign({ id: `urn:uuid:${randomUUID()}`, type, issuer: this.did, recipient: request.issuer as string, issuedAt: iso(this.clock.now()), threadId: request.threadId ?? request.id, payload });
  }

  #refuse(request: Doc, code: string, extra: { retryAfterSeconds?: number; details?: object } = {}): Doc {
    const payload: Record<string, unknown> = { code, message: NEUTRAL, retryable: extra.retryAfterSeconds !== undefined, inResponseTo: { typeUri: request.type, id: request.id } };
    if (extra.retryAfterSeconds !== undefined) payload["retryAfter"] = iso(this.clock.now() + extra.retryAfterSeconds * 1000);
    if (extra.details) payload["details"] = extra.details;
    return this.#reply(request, payload, URI.error);
  }

  /** Handle one document from a client. Undefined when the VTA is not reachable. */
  async handle(doc: Doc): Promise<Doc> {
    this.received.push(JSON.parse(JSON.stringify(doc)) as Doc);
    if (doc.recipient !== this.did) return this.#refuse(doc, "wrongRecipient");
    if (!(await verifyProof(doc, doc.issuer as string, async () => ({}), this.clock.now))) return this.#refuse(doc, "proofInvalid");
    const type = doc.type;
    if (type === URI.request) return this.#request(doc);
    if (this.#fail) {
      const f = FAILURE_WIRE[this.#fail];
      this.#fail = undefined;
      return this.#refuse(doc, f.code, f.retryAfterSeconds !== undefined ? { retryAfterSeconds: f.retryAfterSeconds } : {});
    }
    const token = (doc.payload as { accessToken?: string }).accessToken;
    const grant = this.#grantOfToken(token, doc.issuer as string);
    if (grant === "invalid") return this.#refuse(doc, "hcp:invalidToken");
    if (grant === "other") return this.#refuse(doc, "permissionDenied");
    const p = doc.payload as Record<string, any>;
    const visible = (e: Entry | undefined): e is Entry => !!e && !e.withdrawn && grant.categories.includes(e.category);
    const purposeOk = (): boolean => grant.purposes.includes(p["purpose"]);
    const can = (action: string): boolean => grant.actions.includes(action);
    switch (type) {
      case URI.query: {
        const asked: string[] = p["categories"] ?? grant.categories;
        if (!purposeOk() || asked.some((c) => !grant.categories.includes(c))) return this.#refuse(doc, "permissionDenied");
        const list = this.entries.filter((e) => visible(e) && asked.includes(e.category));
        return this.#reply(doc, { entries: list.map((e) => this.#disclosure(e, grant)), retrievalId: `urn:uuid:${randomUUID()}`, minimization: { method: "lexical" }, categoriesSearched: asked, directives: this.#takeDirectives(grant), respondedAt: iso(this.clock.now()) });
      }
      case URI.get: {
        const e = this.entries.find((x) => x.ref === p["ref"]);
        if (!purposeOk() || !visible(e)) return this.#refuse(doc, "permissionDenied");
        return this.#reply(doc, { entry: this.#disclosure(e, grant), retrievalId: `urn:uuid:${randomUUID()}`, minimization: { method: "lexical" }, directives: this.#takeDirectives(grant), respondedAt: iso(this.clock.now()) });
      }
      case URI.create: {
        this.writes++;
        const category: string = p.classification?.categories?.[0];
        if (!can("write") || !purposeOk() || !grant.categories.includes(category)) return this.#refuse(doc, "permissionDenied");
        const { accessToken: _t, ...rest } = p;
        const canonical = canonicalize(rest);
        const known = this.#creates.get(doc.id);
        if (known) {
          if (known.canonical !== canonical) return this.#refuse(doc, "idConflict");
          return this.#reply(doc, { entry: this.#disclosure(this.entries.find((e) => e.ref === known.ref) as Entry, grant) });
        }
        const e: Entry = { ref: `hcp-ref-${String(this.#nextRef++).padStart(4, "0")}`, category, value: p.content.value, version: 1, withdrawn: false };
        this.entries.push(e);
        this.#creates.set(doc.id, { canonical, ref: e.ref });
        return this.#reply(doc, { entry: this.#disclosure(e, grant) });
      }
      case URI.revise: {
        this.writes++;
        const e = this.entries.find((x) => x.ref === p["ref"]);
        if (!can("write") || !purposeOk() || !visible(e)) return this.#refuse(doc, "permissionDenied");
        if (e.version !== p["expectedVersion"]) return this.#refuse(doc, "hcp:versionConflict");
        e.value = p["content"].value;
        e.version += 1;
        return this.#reply(doc, { entry: this.#disclosure(e, grant) });
      }
      case URI.withdraw: {
        this.writes++;
        const e = this.entries.find((x) => x.ref === p["ref"]);
        if (!can("write") || !purposeOk() || !visible(e)) return this.#refuse(doc, "permissionDenied");
        e.withdrawn = true;
        return this.#reply(doc, { status: "deleted", ref: e.ref, hardDeleted: false, respondedAt: iso(this.clock.now()) });
      }
      case URI.report: {
        this.writes++;
        const refsOk = (p["refs"] as string[]).every((r) => visible(this.entries.find((x) => x.ref === r)));
        if (!purposeOk() || !refsOk) return this.#refuse(doc, "permissionDenied");
        return this.#reply(doc, {});
      }
      case URI.readOwn:
        return this.#reply(doc, { grant: this.#grantObject(grant), directives: this.#takeDirectives(grant) });
      case URI.relinquish:
        if (p["grantId"] !== grant.grantId) return this.#refuse(doc, "permissionDenied");
        grant.status = "relinquished";
        return this.#reply(doc, {});
      default:
        return this.#refuse(doc, "unsupportedType");
    }
  }

  #grantOfToken(token: string | undefined, client: string): Grant | "invalid" | "other" {
    if (typeof token !== "string") return "invalid";
    const digest = createHash("sha256").update(token).digest("hex");
    const g = this.grants.find((x) => x.digests.has(digest));
    if (!g || g.status !== "active" || this.clock.now() >= g.expiresAt) return "invalid";
    return g.client === client ? g : "other";
  }

  #takeDirectives(grant: Grant): unknown[] {
    const out = grant.directives.splice(0).map((d) => ({
      directiveId: d.id,
      action: "share",
      effect: "deny",
      text: d.text,
      setBy: "context-subject",
      createdAt: iso(this.clock.now()),
    }));
    return out;
  }

  #disclosure(e: Entry, grant: Grant): unknown {
    return {
      ref: e.ref,
      version: e.version,
      content: { profile: "https://hcp.example/spec/profiles/general-context/2.0", value: e.value, language: "en" },
      assertion: { declarationType: "person-declared" },
      classification: { categories: [e.category] },
      standing: { assurance: "authenticated", confirmed: false },
      useUntil: iso(Math.min(this.clock.now() + 3600_000, grant.expiresAt)),
    };
  }

  #grantObject(g: Grant): unknown {
    return {
      grantId: g.grantId,
      subject: { id: "hcp-sub-demo-alex" },
      authorizingPrincipal: { id: "hcp-sub-demo-alex" },
      client: { id: g.client, name: "Test application", operator: { id: "app.example.com", name: "Test operator" } },
      access: g.access,
      grantType: "temporary",
      issuedAt: iso(g.issuedAt),
      expiresAt: iso(g.expiresAt),
      status: g.status,
    };
  }

  #expireIfDue(h: Hold): void {
    if (h.state === "pending" && this.clock.now() - h.heldAt > HOLD_LIFETIME * 1000) h.state = "expired";
  }

  #request(doc: Doc): Doc {
    const issuer = doc.issuer as string;
    const thread = doc.threadId as string;
    const canonical = canonicalize(doc.payload);
    const hold = this.holds.get(thread);
    if (!hold) {
      this.holds.set(thread, { issuer, canonical, heldAt: this.clock.now(), state: "pending", payload: doc.payload });
      return this.#nextStep(doc);
    }
    if (hold.issuer !== issuer) return this.#refuse(doc, "permissionDenied");
    if (hold.canonical !== canonical) return this.#refuse(doc, "malformedRequest");
    this.#expireIfDue(hold);
    switch (hold.state) {
      case "pending":
        return this.#nextStep(doc);
      case "declined":
      case "expired":
      case "granted":
        return this.#refuse(doc, "permissionDenied");
      case "denied":
        // A provider need not say why (request 0.3, "Errors"); this one marks a policy denial so the contract can tell it from a "no".
        return this.#refuse(doc, "permissionDenied", { details: { reason: "denied" } });
      case "approved": {
        const asked = hold.payload.access as any[];
        const seconds = Math.min(hold.payload.expiresIn ?? 4 * 3600, 24 * 3600);
        const grant: Grant = {
          grantId: `urn:uuid:${randomUUID()}`,
          client: issuer,
          thread,
          digests: new Set(),
          access: asked.map((a) => ({ type: a.type, actions: a.actions, categories: a.categories, purposes: a.purposes })),
          categories: asked.flatMap((a) => a.categories),
          purposes: asked.flatMap((a) => (a.purposes ?? []).map((x: any) => x.code)),
          actions: asked.flatMap((a) => a.actions),
          issuedAt: this.clock.now(),
          expiresAt: this.clock.now() + seconds * 1000,
          status: "active",
          directives: [],
        };
        const token = `hcp_at_${randomBytes(18).toString("hex")}`;
        grant.digests.add(createHash("sha256").update(token).digest("hex"));
        this.tokens.push(token);
        this.grants.push(grant);
        hold.state = "granted";
        hold.grantId = grant.grantId;
        return this.#reply(doc, { accessToken: token, tokenExpiresAt: iso(grant.expiresAt), grant: this.#grantObject(grant) });
      }
    }
  }

  #nextStep(doc: Doc): Doc {
    return this.#sign({
      id: `urn:uuid:${randomUUID()}`,
      type: URI.nextStep,
      issuer: this.did,
      recipient: doc.issuer as string,
      issuedAt: iso(this.clock.now()),
      threadId: doc.threadId as string,
      payload: {
        expects: [{ typeUri: `${URI.request}#request`, reason: "The request is with the person, who has not decided yet.", hint: { retryAfter: 1 } }],
        continuation: "resubmit",
        inResponseTo: { typeUri: doc.type, id: doc.id },
      },
    });
  }
}

export { requestIsValid };
