/**
 * {@link OobHost}: the service as an `auth/oob` host (design note section 3.4), the TypeScript counterpart of
 * `crates/vta-kit-signin`'s `OobHost` on `vti-oob-server`. The state machine, its check order and every refusal follow that
 * library; the kit's part is the same as in Rust: one audience, a policy, the binding at the three points, and a session
 * whose id is fresh and issued only to the browser the request was bound to.
 */
import * as binding from "./binding.js";
import { SESSION_COOKIE, isSessionId, newSessionId, setCookie } from "./cookie.js";
import type { Crypto } from "./crypto.js";
import type { HttpContext } from "./http.js";
import {
  effectiveState,
  end,
  isFinal,
  type AcceptedIdStore,
  type OobRequest,
  type OobState,
  type RequestStore,
} from "./records.js";
import { digest, type SessionRecord, type SigninStore } from "./store.js";
import {
  ACCEPTANCE_MAX_AGE_SECS,
  AMR,
  CLAIM_WINDOW_SECS,
  CLOCK_SKEW_SECS,
  DECISION_WINDOW_SECS,
  EXCHANGES,
  MAX_PENDING_PER_ADDRESS,
  MAX_POLLS_PER_ADDRESS,
  OPERATIONAL_TYPES,
  SERVED,
  TRUST_TASK_ERROR_TYPE,
  TYPES,
  browserAndOs,
  code,
  contextDigest,
  epochOf,
  isEd25519DidKey,
  newMatchNumber,
  newRequestId,
  newUuidUrn,
  portalOrigin,
  rfc3339,
  sameDigest,
  sameNetwork,
  statusOf,
  type Exchange,
  type Json,
  type Task,
} from "./wire.js";

/** The `details.reason` of a refusal told to a proven DID. */
export const NOT_ADMITTED = "notAdmitted";
const NOT_ADMITTED_MESSAGE = "This account is not allowed to sign in here.";
const SESSION_EXT = "org.openvtc.session";

/** What the host needs to know about the service. */
export interface Settings {
  /** The service's DID: the `recipient` of every document sent to it. */
  serviceDid: string;
  /** The name a wallet shows. */
  serviceName: string;
  /** The public URL, whose origin is the only one `request` is taken from. */
  publicUrl: string;
  /** The longest a session lasts, in seconds (default 8 hours). 0 issues no session: `redeem` still returns the persona DID, once. */
  sessionMaxSecs?: number;
}

/** Who may sign in. Asked at the three gates, and again at `redeem`. A throw refuses (fail closed). */
export interface Policy {
  admits(did: string): Promise<boolean>;
}
/** The default: any DID that proves itself and is approved by its wallet may sign in. */
export const allowAll: Policy = { admits: async () => true };

export type Gate = "known" | "proved" | "decided";
type Eligibility =
  | { kind: "eligible" }
  | { kind: "refused"; reason: string }
  | { kind: "refusedTelling"; reason: string; told: string };

/** A wire answer, before the door signs it. */
export interface Outcome {
  status: number;
  body: Json;
}

export interface AuditEvent {
  stage: string;
  requestId: string;
  actor: string;
  /** Why a sign-in was declined: for the operator's log, never sent to a caller. */
  reason?: string;
}

export interface OobHostOptions {
  settings: Settings;
  /** The `auth/oob` request rows. */
  requests: RequestStore;
  /** Document ids accepted, for replay of outer and carried documents. */
  accepted: AcceptedIdStore;
  /** Bindings and sessions. */
  store: SigninStore;
  crypto: Crypto;
  policy?: Policy;
  /** An address's place, from a local database only. Default: unknown. */
  locate?: (ip: string) => string | null;
  /** The longest `redeem` waits before answering pending, in ms (default 25000). */
  redeemHoldMs?: number;
  /** Seconds since the epoch. */
  now?: () => number;
  onAudit?: (event: AuditEvent) => void;
}

interface Approved {
  http: HttpContext;
  record: OobRequest;
  subject: string;
  notAfter: number;
}
type Completion =
  | { kind: "issued"; displayName: string; endsAt: number }
  | { kind: "notAuthorized" }
  | { kind: "declined"; told: string };

class PollRefused extends Error {}

export class OobHost {
  readonly settings: Required<Settings>;
  readonly #requests: RequestStore;
  readonly #accepted: AcceptedIdStore;
  readonly #store: SigninStore;
  readonly #crypto: Crypto;
  readonly #policy: Policy;
  readonly #locate: (ip: string) => string | null;
  readonly #holdMs: number;
  readonly #now: () => number;
  readonly #onAudit: (event: AuditEvent) => void;
  readonly #waiters = new Map<string, Set<() => void>>();
  readonly #openPolls = new Set<string>();
  readonly #pollsPerAddress = new Map<string, number>();

  constructor(o: OobHostOptions) {
    this.settings = { sessionMaxSecs: 8 * 3600, ...o.settings };
    this.#requests = o.requests;
    this.#accepted = o.accepted;
    this.#store = o.store;
    this.#crypto = o.crypto;
    this.#policy = o.policy ?? allowAll;
    this.#locate = o.locate ?? (() => null);
    this.#holdMs = o.redeemHoldMs ?? 25_000;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#onAudit = o.onAudit ?? (() => {});
  }

  get store(): SigninStore {
    return this.#store;
  }
  get crypto(): Crypto {
    return this.#crypto;
  }
  get requests(): RequestStore {
    return this.#requests;
  }
  get accepted(): AcceptedIdStore {
    return this.#accepted;
  }
  now(): number {
    return this.#now();
  }

  /** The session a `__Host-vta_session` cookie value names, if it is live: how the application learns who is signed in. */
  async session(cookieValue: string): Promise<SessionRecord | null> {
    return isSessionId(cookieValue) ? this.#store.session(digest(cookieValue), this.#now()) : null;
  }

  // ── The answers ─────────────────────────────────────────────────────────

  #reply(doc: Json, payload: Json): Outcome {
    return {
      status: 200,
      body: {
        id: newUuidUrn(),
        type: `${doc.type}#response`,
        threadId: doc.threadId ?? doc.id,
        ...(doc.parentThreadId !== undefined ? { parentThreadId: doc.parentThreadId } : {}),
        issuer: doc.recipient,
        recipient: doc.issuer,
        issuedAt: rfc3339(this.#now()),
        payload,
      },
    };
  }

  /** A refusal. `codeName` is a standard code or `auth/oob...`. */
  reject(doc: Json, codeName: string, message: string, details?: Json): Outcome {
    const payload: Json = { code: codeName, message, inResponseTo: { type: doc.type, id: doc.id } };
    if (details !== undefined) payload.details = details;
    return {
      status: statusOf(codeName),
      body: {
        id: newUuidUrn(),
        type: TRUST_TASK_ERROR_TYPE,
        threadId: doc.threadId ?? doc.id,
        ...(doc.parentThreadId !== undefined ? { parentThreadId: doc.parentThreadId } : {}),
        issuer: doc.recipient,
        recipient: doc.issuer,
        issuedAt: rfc3339(this.#now()),
        payload,
      },
    };
  }

  /** A success payload, signed as the steps of `exchange` are. */
  async #signed(doc: Json, payload: Json, exchange: Exchange): Promise<Outcome> {
    const out = this.#reply(doc, payload);
    try {
      if (EXCHANGES[exchange].proofPurpose === "assertionMethod") await this.#crypto.signStep(out.body);
      else await this.#crypto.signResponse(out.body);
    } catch (e) {
      return this.reject(doc, "internalError", `could not sign: ${(e as Error).message}`);
    }
    return out;
  }

  #notFound(doc: Json, task: Task): Outcome {
    return this.reject(doc, code(task, "requestNotFound"), "no such sign-in request");
  }
  #expired(doc: Json, task: Task): Outcome {
    return this.reject(
      doc,
      code(task, "requestExpired"),
      "this sign-in request has expired; refresh the code on the website and scan again",
    );
  }
  /** The one refusal for an identity the service does not accept, a bad signature, a stale or replayed carried document, or a mismatched lock. */
  #notAuthorized(doc: Json, task: Task): Outcome {
    return this.reject(doc, code(task, "notAuthorized"), "this sign-in was not authorised");
  }

  // ── Records ─────────────────────────────────────────────────────────────

  async #transition<T>(
    id: string,
    fn: (draft: OobRequest) => T | { refuse: string },
  ): Promise<{ ok: true; rec: OobRequest; value: T } | { ok: false; reason: "notFound" | "refused"; refusal?: string }> {
    for (;;) {
      const cur = await this.#requests.get(id);
      if (!cur) return { ok: false, reason: "notFound" };
      const draft = structuredClone(cur);
      const out = fn(draft);
      if (typeof out === "object" && out !== null && "refuse" in out) {
        return { ok: false, reason: "refused", refusal: (out as { refuse: string }).refuse };
      }
      draft.rev = cur.rev + 1;
      if (await this.#requests.replace(id, cur.rev, draft)) {
        this.#wake(id);
        return { ok: true, rec: draft, value: out as T };
      }
    }
  }

  #wake(id: string): void {
    const set = this.#waiters.get(id);
    if (!set) return;
    this.#waiters.delete(id);
    for (const f of set) f();
  }

  async #settleExpiry(id: string): Promise<boolean> {
    const now = this.#now();
    const r = await this.#transition(id, (rec) => {
      if (isFinal(rec.state) || effectiveState(rec, now) !== "expired") return { refuse: "no" };
      end(rec, "expired", now);
      return true;
    });
    return r.ok;
  }

  /** Remove requests that ended more than ten minutes ago. Call it from a timer. */
  sweep(): Promise<number> {
    return this.#requests.sweep(this.#now());
  }

  async #audit(actor: string, stage: string, rec: OobRequest, http: HttpContext | null): Promise<void> {
    this.#onAudit({ stage, requestId: rec.requestId, actor });
    if (stage !== "requested") return;
    const now = this.#now();
    // The binding outlives the request's own clocks by a minute, so a late `redeem` still finds it.
    const expires = rec.claimDeadline + DECISION_WINDOW_SECS + 60;
    try {
      // Fail closed: the request stands but can never get a session, because `complete` finds no binding.
      await binding.bind(this.#store, http, rec.requestId, expires, now);
    } catch {
      /* the request cannot complete */
    }
  }

  /** A policy answer as a gate result: a throw refuses and says nothing of why. */
  async #gate(gate: Gate, did: string): Promise<Eligibility> {
    try {
      if (await this.#policy.admits(did)) return { kind: "eligible" };
    } catch (e) {
      return { kind: "refused", reason: (e as Error).message };
    }
    if (gate === "known") return { kind: "refused", reason: "not admitted" };
    return { kind: "refusedTelling", reason: "not admitted", told: NOT_ADMITTED };
  }

  async #decline(rec: OobRequest, from: OobState, reason: string, starterReason: string | null = null): Promise<void> {
    const now = this.#now();
    const lock = rec.approverKey;
    const r = await this.#transition(rec.requestId, (r) => {
      if (r.state !== from || r.approverKey !== lock) return { refuse: "no" };
      r.declineReason = starterReason;
      end(r, "declined", now);
      return true;
    });
    if (r.ok) this.#onAudit({ stage: "proofFailed", requestId: rec.requestId, actor: lock ?? "unknown", reason });
  }

  /**
   * A carried, approver-signed document, checked as the door checks an outer one: its type, its recipient, its age, its `id`
   * not seen before, and a proof by its own issuer: an `identify` for `authentication`, a `grant` as its version requires.
   * Returns the reason on failure.
   */
  async #verifyCarried(
    received: Json,
    exchange: Exchange,
    carried: "identify" | "grant",
    issuer: string,
  ): Promise<string | null> {
    const expectedType = EXCHANGES[exchange].types[carried];
    const purpose = carried === "identify" ? "authentication" : EXCHANGES[exchange].proofPurpose;
    if (typeof received !== "object" || received === null || received.type !== expectedType) return "wrong carried document type";
    if (received.issuer !== issuer) return "carried document issuer mismatch";
    if (received.recipient !== this.settings.serviceDid) return "carried document not addressed to this community";
    const now = this.#now();
    if (!this.fresh(received, now)) return "carried document is stale";
    const proofs = Array.isArray(received.proof) ? received.proof : received.proof ? [received.proof] : [];
    if (proofs.length === 0) return "carried document is unsigned";
    if (proofs.some((p: Json) => p?.proofPurpose !== purpose)) return "carried document signed for the wrong purpose";
    let signer: string;
    try {
      signer = carried === "grant" ? await this.#crypto.verifyGrant(received, expectedType) : await this.#crypto.verifyAuthentication(received);
    } catch {
      return "carried document proof does not verify";
    }
    if (signer !== issuer) return "carried document signed by another DID";
    if (typeof received.id !== "string" || !(await this.#accepted.claim(received.id, now + ACCEPTANCE_MAX_AGE_SECS + 2 * CLOCK_SKEW_SECS, now))) {
      return "carried document replayed";
    }
    return null;
  }

  /** The acceptance window: `issuedAt` required, at most ten minutes old, at most a minute ahead; a stated `expiresAt` is honoured. */
  fresh(doc: Json, now: number): boolean {
    const issued = epochOf(doc.issuedAt);
    if (issued === null) return false;
    if (issued > now + CLOCK_SKEW_SECS) return false;
    if (doc.expiresAt !== undefined) {
      const exp = epochOf(doc.expiresAt);
      return exp !== null && now < exp + CLOCK_SKEW_SECS;
    }
    return now <= issued + ACCEPTANCE_MAX_AGE_SECS + CLOCK_SKEW_SECS;
  }

  // ── Dispatch ────────────────────────────────────────────────────────────

  /**
   * Handle one `auth/oob` document the door has verified (type, recipient, freshness, proof and id replay). `signer` is the
   * proven issuer. `null` for a type not served.
   */
  async dispatch(doc: Json, http: HttpContext, signer: string): Promise<Outcome | null> {
    switch (doc.type) {
      case TYPES.request:
        return this.#request(doc, http, signer);
      case TYPES.claim:
        return this.#claim(doc, signer, "attested");
      case OPERATIONAL_TYPES.claim:
        return this.#claim(doc, signer, "operational");
      case TYPES.prove:
        return this.#prove(doc, http, signer, "attested");
      case OPERATIONAL_TYPES.prove:
        return this.#prove(doc, http, signer, "operational");
      case TYPES.respond:
        return this.#respond(doc, signer, "attested");
      case OPERATIONAL_TYPES.respond:
        return this.#respond(doc, signer, "operational");
      case TYPES.redeem:
        return this.#redeem(doc, http, signer);
      case TYPES.cancel:
        return this.#cancel(doc, signer);
      default:
        return null;
    }
  }

  /** The door's check for the served types: the signer must be an Ed25519 `did:key` (decided from the identifier alone). */
  precheck(doc: Json): Outcome | null {
    if (!SERVED.includes(doc.type)) return null;
    if (!isEd25519DidKey(doc.issuer)) {
      return this.reject(doc, code(taskOf(doc.type), "keyUnsupported"), "the issuer must be an Ed25519 did:key generated for this exchange");
    }
    return null;
  }

  #payload(doc: Json): Json | null {
    const p = doc.payload;
    return typeof p === "object" && p !== null && !Array.isArray(p) ? p : null;
  }
  #malformed(doc: Json, what: string): Outcome {
    return this.reject(doc, "malformedRequest", what);
  }

  // ── request ─────────────────────────────────────────────────────────────

  async #request(doc: Json, http: HttpContext, startKey: string): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    if (typeof p.purpose === "string" && p.purpose !== "login") {
      return this.reject(doc, code("request", "purposeUnsupported"), `purpose \`${p.purpose}\` is not served; v1 serves \`login\``);
    }
    if (typeof p.mode === "string" && p.mode !== "scan") {
      return this.reject(doc, code("request", "modeUnsupported"), `mode \`${p.mode}\` is not served; v1 serves \`scan\``);
    }
    if (p.purpose !== "login" || p.mode !== "scan") return this.reject(doc, "malformedRequest", "payload needs purpose and mode");
    if (p.ext !== undefined && (typeof p.ext !== "object" || p.ext === null || SESSION_EXT in p.ext)) {
      return this.reject(doc, "malformedRequest", "this service has one audience");
    }
    // Only the service's own page may open a request, so another website cannot start one through the person's browser.
    const origin = portalOrigin(this.settings.publicUrl);
    if (origin === null || http.origin !== origin) {
      return this.reject(doc, "permissionDenied", "auth/oob/request is accepted only from this service's own origin");
    }
    const now = this.#now();
    const address = http.clientIp;
    if ((await this.#requests.countPendingFrom(address, now)) >= MAX_PENDING_PER_ADDRESS) {
      return this.reject(
        doc,
        code("request", "rateLimited"),
        "too many sign-in codes are open from this network; use one or wait for it to expire",
      );
    }
    const [browser, os] = browserAndOs(http.userAgent);
    const rec: OobRequest = {
      requestId: newRequestId(),
      state: "pending",
      startKey,
      startNetwork: address,
      approverKey: null,
      purpose: p.purpose,
      mode: p.mode,
      origin,
      matchNumber: null,
      matchNumberDelivered: false,
      requester: { location: this.#locate(http.clientIp) ?? "unknown", browser, os, createdAt: rfc3339(now) },
      identifiedDid: null,
      step2Digest: null,
      step1: null,
      createdAt: now,
      claimDeadline: now + CLAIM_WINDOW_SECS,
      decisionDeadline: null,
      grant: null,
      endedAt: null,
      declineReason: null,
      signingScope: null,
      rev: 0,
    };
    await this.#requests.insert(rec);
    await this.#audit(startKey, "requested", rec, http);
    return this.#reply(doc, { requestId: rec.requestId, claimClosesAt: rfc3339(rec.claimDeadline) });
  }

  // ── claim ───────────────────────────────────────────────────────────────

  async #claim(doc: Json, approver: string, exchange: Exchange): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    const requestId = p.requestId;
    if (typeof requestId !== "string" || requestId === "") return this.#malformed(doc, "payload.requestId must be a string");
    // VTI-LNK-054: the first request carries the handle as `parentThreadId`.
    if (doc.parentThreadId !== requestId) {
      return this.reject(doc, "malformedRequest", "parentThreadId must equal payload.requestId (VTI-LNK-054)");
    }
    const rec = await this.#requests.get(requestId);
    if (!rec) return this.#notFound(doc, "claim");
    const now = this.#now();
    switch (effectiveState(rec, now)) {
      case "pending":
        break;
      case "expired":
        if (await this.#settleExpiry(rec.requestId)) this.#onAudit({ stage: "expired", requestId: rec.requestId, actor: approver });
        return this.#expired(doc, "claim");
      default:
        // No details: a bystander learns nothing about who holds it.
        return this.reject(doc, code("claim", "alreadyClaimed"), "this code was already used by another device");
    }
    const decisionDeadline = now + DECISION_WINDOW_SECS;
    const step1: Json = {
      requestId: rec.requestId,
      service: { did: this.settings.serviceDid, name: this.settings.serviceName || this.settings.serviceDid.slice(0, 128) },
      origin: rec.origin,
      purpose: rec.purpose,
      decisionClosesAt: rfc3339(decisionDeadline),
    };
    // Signed before the lock is taken, so a request is never claimed with no response to show for it.
    const outcome = await this.#signed(doc, step1, exchange);
    if (outcome.status !== 200) return outcome;
    const number = newMatchNumber();
    const res = await this.#transition(rec.requestId, (r) => {
      if (effectiveState(r, this.#now()) !== "pending") return { refuse: "no" };
      r.state = "claimed";
      r.approverKey = approver;
      r.matchNumber = number;
      r.decisionDeadline = decisionDeadline;
      r.step1 = step1;
      r.exchange = exchange;
      return true;
    });
    if (res.ok) {
      this.#onAudit({ stage: "claimed", requestId: rec.requestId, actor: approver });
      return outcome;
    }
    return res.reason === "notFound"
      ? this.#notFound(doc, "claim")
      : this.reject(doc, code("claim", "alreadyClaimed"), "this code was already used by another device");
  }

  // ── prove ───────────────────────────────────────────────────────────────

  async #prove(doc: Json, http: HttpContext, approver: string, exchange: Exchange): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    const identify = p.identify;
    if (typeof identify !== "object" || identify === null) return this.reject(doc, "malformedRequest", "payload.identify must be a document");
    const requestId = doc.parentThreadId ?? identify.payload?.requestId;
    if (typeof requestId !== "string") return this.#notFound(doc, "prove");
    const rec = await this.#requests.get(requestId);
    if (!rec) return this.#notFound(doc, "prove");

    // 1. The outer document is the lock holder's, and the request is claimed and inside its decision window.
    if (rec.approverKey !== approver) {
      return this.reject(doc, code("prove", "notClaimant"), "this device does not hold this sign-in request");
    }
    switch (effectiveState(rec, this.#now())) {
      case "claimed":
        break;
      case "expired":
        if (await this.#settleExpiry(rec.requestId)) this.#onAudit({ stage: "expired", requestId: rec.requestId, actor: approver });
        return this.#expired(doc, "prove");
      default:
        return this.#notAuthorized(doc, "prove");
    }
    const fail = (reason: string): Promise<void> => this.#decline(rec, "claimed", reason);

    // The exchange is fixed at the claim, so one request never mixes the two.
    if (exchangeOf(rec) !== exchange) {
      await fail(`prove of the ${exchange} exchange on a request claimed in the ${exchangeOf(rec)} one`);
      return this.#notAuthorized(doc, "prove");
    }
    const member = identify.issuer;
    const ip = identify.payload;
    if (typeof member !== "string" || typeof ip !== "object" || ip === null) {
      await fail("identify is malformed");
      return this.#notAuthorized(doc, "prove");
    }
    if (ip.requestId !== rec.requestId || ip.approverKey !== approver) {
      await fail("identify names another request or lock");
      return this.#notAuthorized(doc, "prove");
    }
    // 2. The policy, before anything about this DID is resolved.
    const known = await this.#gate("known", member);
    if (known.kind !== "eligible") {
      await fail(known.reason);
      return this.#notAuthorized(doc, "prove");
    }
    // 3. The carried document: type, recipient, age, replay and its proof by its own issuer for `authentication`.
    const bad = await this.#verifyCarried(identify, exchange, "identify", member);
    if (bad !== null) {
      await fail(bad);
      return this.#notAuthorized(doc, "prove");
    }
    // 4. The number.
    if (ip.enteredNumber !== rec.matchNumber) {
      await fail("wrong number");
      return this.reject(
        doc,
        code("prove", "numberMismatch"),
        "that is not the number on the screen; refresh the code on the website and scan again",
      );
    }
    // 5. The policy again, now the DID has proved itself.
    const proved = await this.#gate("proved", member);
    // A refusal here is told to no one: the person has only chosen an identity and typed the number, not approved
    // (VTI-OPS-035). A telling refusal is read as a plain one; the one that tells is at the `decided` gate.
    if (proved.kind === "refused" || proved.kind === "refusedTelling") {
      await fail(proved.reason);
      return this.#notAuthorized(doc, "prove");
    }
    if (!rec.step1) return this.reject(doc, "internalError", "claimed request has no step 1");
    const step2: Json = {
      ...rec.step1,
      sessionKey: rec.startKey,
      requester: { ...rec.requester, sameNetwork: sameNetwork(rec.startNetwork, http.clientIp) },
      identifiedAs: member,
    };
    const outcome = await this.#signed(doc, step2, exchange);
    if (outcome.status !== 200) return outcome;
    const digestOfStep2 = contextDigest(outcome.body);
    const res = await this.#transition(rec.requestId, (r) => {
      if (effectiveState(r, this.#now()) !== "claimed" || r.approverKey !== approver) return { refuse: "no" };
      r.state = "identified";
      r.identifiedDid = member;
      r.step2Digest = digestOfStep2;
      r.signingScope = null;
      return true;
    });
    if (res.ok) {
      this.#onAudit({ stage: "proved", requestId: rec.requestId, actor: member });
      return outcome;
    }
    return this.#expired(doc, "prove");
  }

  // ── respond ─────────────────────────────────────────────────────────────

  async #respond(doc: Json, approver: string, exchange: Exchange): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    const grantDoc = p.grant;
    if (typeof grantDoc !== "object" || grantDoc === null) return this.reject(doc, "malformedRequest", "payload.grant must be a document");
    const requestId = doc.parentThreadId ?? grantDoc.payload?.requestId;
    if (typeof requestId !== "string") return this.#notFound(doc, "respond");
    const rec = await this.#requests.get(requestId);
    if (!rec) return this.#notFound(doc, "respond");
    if (rec.approverKey !== approver) {
      return this.reject(doc, code("respond", "notClaimant"), "this device does not hold this sign-in request");
    }
    switch (effectiveState(rec, this.#now())) {
      case "identified":
        break;
      case "expired":
        if (await this.#settleExpiry(rec.requestId)) this.#onAudit({ stage: "expired", requestId: rec.requestId, actor: approver });
        return this.#expired(doc, "respond");
      case "claimed":
        return this.#notAuthorized(doc, "respond");
      default:
        return this.reject(doc, code("respond", "alreadyDecided"), "this sign-in request has already been decided");
    }
    const member = rec.identifiedDid;
    if (member === null) return this.#notAuthorized(doc, "respond");
    const fail = (reason: string): Promise<void> => this.#decline(rec, "identified", reason);

    if (grantDoc.issuer !== member) {
      await fail("grant from another identity");
      return this.#notAuthorized(doc, "respond");
    }
    // `prove`, `grant` and `respond` are versioned together. An older `respond` is told the version to use, and the request stays.
    if (exchange === "attested" && exchangeOf(rec) === "operational") {
      return this.reject(
        doc,
        "unsupportedVersion",
        `this sign-in request was identified with ${OPERATIONAL_TYPES.prove}, so it is answered only by ${OPERATIONAL_TYPES.respond} carrying ${OPERATIONAL_TYPES.grant}`,
      );
    }
    if (exchangeOf(rec) !== exchange) {
      await fail(`respond of the ${exchange} exchange on a request claimed in the ${exchangeOf(rec)} one`);
      return this.#notAuthorized(doc, "respond");
    }
    const bad = await this.#verifyCarried(grantDoc, exchange, "grant", member);
    if (bad !== null) {
      await fail(bad);
      return this.#notAuthorized(doc, "respond");
    }
    const g = grantDoc.payload;
    const sessionEndsAt = epochOf(g?.sessionEndsAt);
    const decision = g?.decision;
    // A `grant/0.5` names its purpose. One to enrol a device has no end, but an `aclScope`; no request here is for that.
    const names = exchange === "attested" ? "login" : g?.purpose;
    const loginOk = names === "login" && sessionEndsAt !== null && (exchange === "attested" || g.aclScope === undefined);
    if (typeof g !== "object" || g === null || (decision !== "approve" && decision !== "decline") || !(loginOk || names === "deviceEnrol")) {
      await fail("grant payload is malformed");
      return this.#notAuthorized(doc, "respond");
    }
    const contextOk =
      names === rec.purpose &&
      g.requestId === rec.requestId &&
      g.approverKey === approver &&
      g.sessionKey === rec.startKey &&
      g.origin === rec.origin &&
      rec.step2Digest !== null &&
      typeof g.contextDigest === "string" &&
      sameDigest(rec.step2Digest, g.contextDigest) &&
      g.signingScope === undefined;
    if (!contextOk) {
      await fail("grant context mismatch");
      return this.reject(doc, code("respond", "contextMismatch"), "the grant does not match this sign-in request");
    }
    const approve = decision === "approve";
    if (approve) {
      if (sessionEndsAt === null || sessionEndsAt <= this.#now()) {
        await fail("grant sessionEndsAt has passed");
        return this.#notAuthorized(doc, "respond");
      }
      const decided = await this.#gate("decided", member);
      if (decided.kind === "refused") {
        await fail(decided.reason);
        return this.#notAuthorized(doc, "respond");
      }
      if (decided.kind === "refusedTelling") {
        await this.#decline(rec, "identified", decided.reason, decided.told);
        // The page is told why, at `redeem`; the wallet is not (CONVENTIONS 0.2 §5 rule 7).
        return this.#notAuthorized(doc, "respond");
      }
    }
    const now = this.#now();
    const res = await this.#transition(rec.requestId, (r) => {
      if (effectiveState(r, now) !== "identified" || r.approverKey !== approver) return { refuse: "no" };
      r.grant = grantDoc;
      if (approve) r.state = "approved";
      else end(r, "declined", now);
      return true;
    });
    if (!res.ok) return this.reject(doc, code("respond", "alreadyDecided"), "this sign-in request has already been decided");
    const stage = approve ? "approved" : "declined";
    this.#onAudit({ stage, requestId: rec.requestId, actor: member });
    return this.#signed(doc, { status: stage }, exchange);
  }

  // ── cancel ──────────────────────────────────────────────────────────────

  async #cancel(doc: Json, signer: string): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    const requestId = p.requestId;
    if (typeof requestId !== "string" || requestId === "") return this.#malformed(doc, "payload.requestId must be a string");
    const now = this.#now();
    const res = await this.#transition(requestId, (r) => {
      if (r.startKey !== signer && r.approverKey !== signer) return { refuse: "notAuthorized" };
      if (isFinal(r.state)) return { refuse: "alreadyDecided" };
      if (effectiveState(r, now) === "expired") {
        end(r, "expired", now);
        return "expired" as const;
      }
      end(r, "cancelled", now);
      return "cancelled" as const;
    });
    if (res.ok) {
      this.#onAudit({ stage: res.value, requestId, actor: signer });
      return res.value === "cancelled" ? this.#signed(doc, { status: "cancelled" }, exchangeOf(res.rec)) : this.#expired(doc, "cancel");
    }
    if (res.reason === "notFound") return this.#notFound(doc, "cancel");
    if (res.refusal === "notAuthorized") return this.#notAuthorized(doc, "cancel");
    return this.reject(doc, code("cancel", res.refusal ?? "alreadyDecided"), "this sign-in request has already ended");
  }

  // ── redeem ──────────────────────────────────────────────────────────────

  #pending(doc: Json, rec: OobRequest, now: number): Outcome {
    const details: Json = { state: effectiveState(rec, now) };
    if (rec.matchNumber !== null) details.matchNumber = rec.matchNumber;
    return this.reject(doc, code("redeem", "pending"), "waiting for the wallet; poll again", details);
  }

  #declined(doc: Json, reason: string | null): Outcome {
    const details: Json = { state: "declined" };
    let message = "the sign-in was declined";
    if (reason !== null) {
      details.reason = reason;
      if (reason === NOT_ADMITTED) message = NOT_ADMITTED_MESSAGE;
    }
    return this.reject(doc, code("redeem", "declined"), message, details);
  }

  #openPoll(requestId: string, ip: string): (() => void) | null {
    if (this.#openPolls.has(requestId)) return null;
    const n = this.#pollsPerAddress.get(ip) ?? 0;
    if (n >= MAX_POLLS_PER_ADDRESS) throw new PollRefused();
    this.#openPolls.add(requestId);
    this.#pollsPerAddress.set(ip, n + 1);
    return () => {
      this.#openPolls.delete(requestId);
      const left = (this.#pollsPerAddress.get(ip) ?? 1) - 1;
      if (left <= 0) this.#pollsPerAddress.delete(ip);
      else this.#pollsPerAddress.set(ip, left);
    };
  }

  async #redeem(doc: Json, http: HttpContext, starter: string): Promise<Outcome> {
    const p = this.#payload(doc);
    if (p === null) return this.#malformed(doc, "payload must be an object");
    const requestId = p.requestId;
    if (typeof requestId !== "string" || requestId === "") return this.#malformed(doc, "payload.requestId must be a string");
    const rec = await this.#requests.get(requestId);
    if (!rec) return this.#notFound(doc, "redeem");
    if (rec.startKey !== starter) {
      return this.reject(doc, code("redeem", "notStarter"), "only the browser that started this sign-in can redeem it");
    }
    let release: (() => void) | null;
    try {
      release = this.#openPoll(rec.requestId, http.clientIp);
    } catch {
      return this.reject(doc, code("redeem", "rateLimited"), "too many sign-in polls are open from this network");
    }
    try {
      const deadline = Date.now() + this.#holdMs;
      const entryState = effectiveState(rec, this.#now());
      for (;;) {
        // Registered before the read, so a change between the read and the wait is not missed.
        const changed = release !== null ? this.#subscribe(rec.requestId) : null;
        const cur = await this.#requests.get(rec.requestId);
        if (!cur) {
          changed?.cancel();
          return this.#notFound(doc, "redeem");
        }
        const now = this.#now();
        const state = effectiveState(cur, now);
        switch (state) {
          case "approved":
            changed?.cancel();
            return this.#redeemApproved(doc, http, cur);
          case "consumed":
            changed?.cancel();
            return this.reject(doc, code("redeem", "alreadyDecided"), "this sign-in has already been used");
          case "declined":
            changed?.cancel();
            return this.#declined(doc, cur.declineReason);
          case "cancelled":
            changed?.cancel();
            return this.reject(doc, code("redeem", "declined"), "the sign-in was cancelled", { state: "cancelled" });
          case "expired":
            changed?.cancel();
            if (await this.#settleExpiry(cur.requestId)) this.#onAudit({ stage: "expired", requestId: cur.requestId, actor: starter });
            return this.#expired(doc, "redeem");
          default: {
            const numberOwed = state === "claimed" && !cur.matchNumberDelivered;
            if (state !== entryState || numberOwed || release === null) {
              changed?.cancel();
              if (cur.matchNumber !== null && !cur.matchNumberDelivered) {
                await this.#transition(cur.requestId, (r) => {
                  r.matchNumberDelivered = true;
                  return true;
                });
              }
              return this.#pending(doc, cur, now);
            }
          }
        }
        const left = deadline - Date.now();
        const woke = left > 0 && changed !== null ? await changed.wait(left) : false;
        if (!woke) {
          changed?.cancel();
          const last = await this.#requests.get(rec.requestId);
          return last ? this.#pending(doc, last, this.#now()) : this.#notFound(doc, "redeem");
        }
      }
    } finally {
      release?.();
    }
  }

  #subscribe(requestId: string): { wait(ms: number): Promise<boolean>; cancel(): void } {
    const set = this.#waiters.get(requestId) ?? new Set<() => void>();
    this.#waiters.set(requestId, set);
    let woken = false;
    let notify: (() => void) | null = null;
    const wake = (): void => {
      woken = true;
      notify?.();
    };
    set.add(wake);
    return {
      cancel: () => {
        set.delete(wake);
      },
      wait: (ms: number) =>
        new Promise<boolean>((resolve) => {
          if (woken) return resolve(true);
          const timer = setTimeout(() => {
            set.delete(wake);
            resolve(false);
          }, ms);
          notify = () => {
            clearTimeout(timer);
            resolve(true);
          };
        }),
    };
  }

  async #redeemApproved(doc: Json, http: HttpContext, rec: OobRequest): Promise<Outcome> {
    const now = this.#now();
    // Once: the first `redeem` of an approved request spends it, whatever it is answered.
    const res = await this.#transition(rec.requestId, (r) => {
      if (effectiveState(r, now) !== "approved") return { refuse: "no" };
      end(r, "consumed", now);
      return true;
    });
    if (!res.ok) return this.reject(doc, code("redeem", "alreadyDecided"), "this sign-in has already been used");
    const consumed = res.rec;
    const subject = consumed.identifiedDid;
    if (subject === null) return this.#notAuthorized(doc, "redeem");
    const notAfter = epochOf(consumed.grant?.payload?.sessionEndsAt) ?? now;
    if (notAfter <= now) return this.#notAuthorized(doc, "redeem");
    let completion: Completion;
    try {
      completion = await this.#complete({ http, record: consumed, subject, notAfter });
    } catch (e) {
      return this.reject(doc, "internalError", (e as Error).message);
    }
    switch (completion.kind) {
      case "issued":
        this.#onAudit({ stage: "redeemed", requestId: consumed.requestId, actor: subject });
        return this.#reply(doc, {
          subject,
          displayName: completion.displayName,
          sessionEndsAt: rfc3339(completion.endsAt),
          amr: AMR,
        });
      case "notAuthorized":
        return this.#notAuthorized(doc, "redeem");
      case "declined":
        return this.#declined(doc, completion.told);
    }
  }

  /** The kit's part: the binding, the policy once more, and a fresh session. */
  async #complete(approved: Approved): Promise<Completion> {
    const now = this.#now();
    // The cookie on the `redeem` connection must be the one the request was bound to. A missing or different cookie, or a
    // missing binding, is refused, and the request is spent.
    if (!(await binding.boundToThisBrowser(this.#store, approved.http, approved.record.requestId, now))) {
      return { kind: "notAuthorized" };
    }
    try {
      if (!(await this.#policy.admits(approved.subject))) return { kind: "declined", told: NOT_ADMITTED };
    } catch {
      return { kind: "notAuthorized" };
    }
    let endsAt = approved.notAfter;
    const max = this.settings.sessionMaxSecs;
    if (max > 0) {
      endsAt = Math.min(endsAt, now + max);
      // Any session the browser's cookie named before is deleted, never reused.
      const old = approved.http.cookie(SESSION_COOKIE);
      if (old !== undefined && isSessionId(old)) await this.#store.deleteSession(digest(old));
      const sessionId = newSessionId();
      await this.#store.putSession(digest(sessionId), { did: approved.subject, authTime: now, endsAt });
      approved.http.setCookies([setCookie(SESSION_COOKIE, sessionId, endsAt - now)]);
    }
    return { kind: "issued", displayName: this.settings.serviceName, endsAt };
  }
}

/** The exchange a request was claimed in. One not claimed yet, or claimed by an earlier release, reads as `attested`. */
function exchangeOf(rec: OobRequest): Exchange {
  return rec.exchange ?? "attested";
}

function taskOf(type: string): Task {
  switch (type) {
    case TYPES.request:
      return "request";
    case TYPES.claim:
    case OPERATIONAL_TYPES.claim:
      return "claim";
    case TYPES.prove:
    case OPERATIONAL_TYPES.prove:
      return "prove";
    case TYPES.respond:
    case OPERATIONAL_TYPES.respond:
      return "respond";
    case TYPES.redeem:
      return "redeem";
    default:
      return "cancel";
  }
}
