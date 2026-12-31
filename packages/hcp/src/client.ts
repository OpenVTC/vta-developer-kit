/**
 * The real client: the kit's `HcpClient` interface over Trust Tasks on TSP or DIDComm. Everything the application sees
 * is in the interface's terms (a handle, a state, an error code); the Trust Task URIs, the token and the wire stay here.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519.js";
import { signerFromPrivateKey, signTrustTask, type Signer } from "@openvtc/trust-tasks-proof";
import {
  HcpError,
  type ErrorCode,
  type AccessRequest,
  type ConnectionId,
  type ConnectionInfo,
  type CreateEntryRequest,
  type Directive,
  type EndedReason,
  type Entry,
  type EntryResult,
  type GetEntryRequest,
  type GrantInfo,
  type HcpClient,
  type HcpEvent,
  type QueryRequest,
  type QueryResult,
  type ReportSharingRequest,
  type ReviseEntryRequest,
  type WithdrawEntryRequest,
  matchNumber,
} from "@vta-developer-kit/interface";

import { iso, systemClock, type Clock } from "./clock.js";
import { GrantStore, GrantStoreError, Secret, type GrantRecord } from "./grants.js";
import { assertContactable, HostRuleError } from "./hostRules.js";
import { verifyProof, type DidDocument } from "./proof.js";
import type { RecordStore } from "./store.js";
import {
  AUTHORIZATION_TYPE,
  ENTRY_SCHEMA,
  GENERAL_CONTEXT_PROFILE,
  URI,
  isErrorType,
  isInvalidToken,
  isPermissionDenied,
  isRevocationCode,
  keepsHeldRequest,
  replyIsValid,
  requestRefusal,
  requestIsValid,
  saysGrantIsGone,
  toHcpError,
  uuidFrom,
} from "./tasks.js";
import type { Doc, HcpWire } from "./wire.js";

/** The client's own identity: the `did:key` it signs as, and the key its TSP and DIDComm legs decrypt with. */
export interface ClientIdentity {
  did: string;
  signer: Signer;
  signingKey: Uint8Array;
  decryptionKey: Uint8Array;
}

/** A new identity from a 32-byte seed (random when none). Keeping it across restarts is the host's. */
export function createIdentity(seed: Uint8Array = randomBytes(32)): ClientIdentity {
  const signer = signerFromPrivateKey("ed25519", seed);
  return { did: signer.did, signer, signingKey: seed, decryptionKey: ed25519.utils.toMontgomerySecret(seed) };
}

export type Leg = "tsp" | "didcomm";

/** What the host supplies to reach a VTA. */
export interface HcpClientConfig {
  identity: ClientIdentity;
  /** The VTA's DID document. Called only after the DID meets the host rules. Return the document whole: without its `cryptoPosture` member, a missing ML-DSA proof is not noticed. */
  resolveDid(did: string): Promise<DidDocument>;
  /** Open a wire to the VTA on `leg`, through `mediator`. Called only after every host named met the rules. */
  connect(target: { vtaDid: string; leg: Leg; mediator: string; document: DidDocument }): Promise<HcpWire>;
  /** The legs this client can open, in preference order. Default TSP then DIDComm. */
  legs?: Leg[];
  clock?: Clock;
  /** Where grants are kept across a restart. With none, a restart means connecting again. */
  records?: RecordStore;
  /** How long the provider holds an undecided request, for telling an expiry from a refusal. Default 300 s. */
  holdLifetimeSeconds?: number;
  /** Told when a grant could not be kept (never the token). */
  onNotKept?(connection: ConnectionId, reason: string): void;
}

const HOLD_LIFETIME_DEFAULT = 300;
const DEFAULT_RETRY_SECONDS = 1;
const MAX_GRANT_SECONDS = 24 * 3600;
/** A persistent grant's token is renewed when it has less than this left (the Rust client's margin). */
const RENEW_MARGIN_MS = 60_000;
/** The wait after a first temporary refusal of a renewal or a check; it doubles with each further one, up to the longest. */
const RETRY_FIRST_MS = 1_000;
const RETRY_LONGEST_MS = 5 * 60_000;
/** The longest wait taken from a VTA's `retryAfter`: a longer one would shut the connection out. */
const RETRY_AFTER_LONGEST_MS = 60 * 60_000;

type Slot = {
  id: ConnectionId;
  label: string;
  vta: string;
  thread: string;
  request: Record<string, unknown>;
  requestedAt: number;
  retryAt: number;
  state: "pending" | "granted" | "ended";
  confirmed: boolean;
  endedReason?: EndedReason;
  access?: ConnectionInfo["access"];
  expiresAt?: number;
  grantId?: string;
  grant?: Record<string, unknown>;
  token?: Secret;
  tokenExpiresAt?: string;
  /** The person elected persistence: the token is renewed when it runs out, with the client's key. */
  persistent?: boolean;
  /** A renewal in flight, so two calls at once renew once. */
  renewing?: Promise<void>;
  /** The VTA put off a renewal, a check or a held request: it is not asked again before `until`. Calls that need it fail with `error` till then; a held request waits. */
  putOff?: { until: number; times: number; error: ErrorCode };
  /** False for a grant restored from the store until the VTA has answered under it. */
  checked: boolean;
  kept: boolean;
  seenDirectives: Set<string>;
  createIds: Map<string, { id: string; issuedAt: string; fingerprint: string }>;
};

type Reply =
  | { kind: "response"; payload: Record<string, unknown> }
  | { kind: "nextStep"; retryAfterSeconds: number }
  | { kind: "error"; payload: { code: string; retryAfter?: string; details?: unknown } };

const ACTIONS = new Set(["read", "write"]);

/** The `hcp/grants/request` payload for what the application asks, or `malformed-request` / `not-supported`. */
export function requestPayload(request: Omit<AccessRequest, "target">, options: { persistent?: boolean } = {}): Record<string, unknown> {
  const bad = (): never => {
    throw new HcpError("malformed-request");
  };
  if (typeof request?.label !== "string" || request.label.trim() === "") bad();
  for (const list of [request.categories, request.purposes, request.actions]) {
    if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== "string" || x === "")) bad();
  }
  if (request.actions.some((a) => !ACTIONS.has(a))) bad();
  if (options.persistent) {
    // Asking for a persistent grant says so itself; a request that says it wants another kind contradicts the call.
    if (request.grantType !== undefined && request.grantType !== "persistent") bad();
  } else if (request.grantType !== undefined && request.grantType !== "temporary") {
    // The interface's `requestAccess` stays temporary-only; `requestAccessPersistent` is the way to ask for more.
    if (request.grantType === "persistent") throw new HcpError("not-supported");
    bad();
  }
  const descriptions = request.purposeDescriptions ?? {};
  // A description for a code that is not asked for is a mistake the person would never see.
  if (typeof descriptions !== "object" || Array.isArray(descriptions)) bad();
  if (Object.keys(descriptions).some((code) => !request.purposes.includes(code))) bad();
  const payload = {
    access: [
      {
        type: AUTHORIZATION_TYPE,
        actions: request.actions,
        categories: request.categories,
        purposes: request.purposes.map((code) => ({ code, description: descriptions[code] ?? code })),
      },
    ],
    ...(request.requestingParty !== undefined ? { requestingParty: request.requestingParty } : {}),
    ...(options.persistent ? { grantType: "persistent" } : {}),
  };
  if (!requestIsValid(URI.request, payload)) bad();
  return payload;
}

export class HcpKitClient implements HcpClient {
  readonly #cfg: HcpClientConfig;
  readonly #clock: Clock;
  readonly #slots = new Map<string, Slot>();
  readonly #handlers = new Set<(event: HcpEvent) => void>();
  readonly #wires = new Map<string, { wire: HcpWire; off: () => void }>();
  readonly #notices = new Set<string>();
  readonly #stores = new Map<string, GrantStore>();
  #cancelTimer: (() => void) | undefined;

  constructor(config: HcpClientConfig) {
    this.#cfg = config;
    this.#clock = config.clock ?? systemClock;
  }

  // ── Interface: local ───────────────────────────────────────────────────────

  onEvent(handler: (event: HcpEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  connections(): ConnectionInfo[] {
    return [...this.#slots.values()].map((s) => this.#describe(s));
  }

  confirm(connection: ConnectionId): ConnectionInfo {
    const s = this.#slot(connection);
    this.#checkExpiry(s);
    if (s.state === "pending") throw new HcpError("not-connected", { reason: "pending" });
    if (s.state === "ended") throw this.#endedError(s);
    if (!s.confirmed) {
      s.confirmed = true;
      this.#keep(s);
    }
    return this.#describe(s);
  }

  /** The client's identity (its `did:key` is the grant client the connect scan names in its code). */
  get identity(): ClientIdentity {
    return this.#cfg.identity;
  }
  /** The client's clock, in milliseconds. */
  now(): number {
    return this.#clock.now();
  }
  /** Run `fn` after `ms` on the client's clock; returns the cancel function. */
  after(ms: number, fn: () => void): () => void {
    return this.#clock.after ? this.#clock.after(Math.max(0, ms), fn) : () => undefined;
  }
  /** Resolve a DID through the host. Nothing here applies the host rules: callers check the DID first. */
  resolveDid(did: string): Promise<DidDocument> {
    return this.#cfg.resolveDid(did);
  }
  /**
   * Whether a VTA may be contacted: its DID meets the host rules, then (and only then) its document is resolved and every
   * mediator and endpoint it names meets them, and it advertises a leg this client can open. Throws `unreachable`.
   * Nothing is connected.
   */
  async checkContactable(vtaDid: string): Promise<void> {
    await this.#preflight(vtaDid);
  }

  /** For tests and the connect scan: the thread a handle's request is on. */
  threadOf(connection: ConnectionId): string | undefined {
    return this.#slots.get(connection)?.thread;
  }

  /** Whether a grant's record is in the store. */
  isKept(connection: ConnectionId): boolean {
    return this.#slots.get(connection)?.kept === true;
  }

  /** End what the clock ended (grant expiry), and say so. Called on use, on a timer, and by a test after it moves time. */
  checkClocks(): void {
    for (const s of this.#slots.values()) this.#checkExpiry(s);
    this.#schedule();
  }

  /** Stop timers and close the wires. Grants stay in the store. */
  close(): void {
    this.#cancelTimer?.();
    for (const { wire, off } of this.#wires.values()) {
      off();
      wire.close();
    }
    this.#wires.clear();
  }

  // ── Interface: remote ──────────────────────────────────────────────────────

  async requestAccess(request: AccessRequest): Promise<ConnectionInfo> {
    return this.requestAccessOn(request, `urn:uuid:${randomUUID()}`);
  }

  /** `requestAccess` on a thread the caller chose (the connect scan shows it to the person first). */
  async requestAccessOn(request: AccessRequest, threadId: string): Promise<ConnectionInfo> {
    return this.#requestOn(request, threadId, false);
  }

  /**
   * Ask for a connection to keep (`grantType: persistent`). The person decides separately whether to keep it: a grant that
   * comes back not elected stays temporary (its token kept, ending with it). A kept grant stores no token and is renewed
   * with the client's key. A `request.grantType` other than `persistent` is `malformed-request`.
   */
  async requestAccessPersistent(request: AccessRequest): Promise<ConnectionInfo> {
    return this.requestAccessPersistentOn(request, `urn:uuid:${randomUUID()}`);
  }

  /** `requestAccessPersistent` on a thread the caller chose. */
  async requestAccessPersistentOn(request: AccessRequest, threadId: string): Promise<ConnectionInfo> {
    return this.#requestOn(request, threadId, true);
  }

  /** Whether a connection is a kept (persistent) grant. */
  isPersistent(connection: ConnectionId): boolean {
    return this.#slots.get(connection)?.persistent === true;
  }

  async #requestOn(request: AccessRequest, threadId: string, persistent: boolean): Promise<ConnectionInfo> {
    const vta = request?.target?.vta;
    if (typeof vta !== "string" || vta === "") throw new HcpError("malformed-request");
    const payload = requestPayload(request, { persistent });
    if ([...this.#slots.values()].some((s) => s.thread === threadId)) throw new HcpError("malformed-request");
    const wire = await this.#wireFor(vta);
    const slot: Slot = {
      id: `hcp-${randomBytes(6).toString("hex")}` as ConnectionId,
      label: request.label,
      vta,
      thread: threadId,
      request: payload,
      requestedAt: this.#clock.now(),
      retryAt: 0,
      state: "pending",
      confirmed: false,
      checked: true,
      kept: false,
      seenDirectives: new Set(),
      createIds: new Map(),
    };
    const reply = await this.#exchange(wire, vta, URI.request, payload, { thread: threadId });
    // A refusal that passes, or a request the provider cannot take, leaves no connection behind; a `permissionDenied` does
    // (it is how the person's "no" reads).
    if (reply.kind === "error" && (keepsHeldRequest(reply.payload) || !isPermissionDenied(reply.payload))) {
      throw requestRefusal(reply.payload, this.#clock.now());
    }
    this.#slots.set(slot.id, slot);
    await this.#settle(slot, reply, true);
    return this.#describe(slot);
  }

  /**
   * Take a grant the VTA pushed in answer to a request the site handed over (one scan): a connection that is granted and
   * not yet confirmed. `response` is the VTA's `hcp/grants/request#response` payload, already checked by the caller.
   */
  async adoptPushedGrant(input: { vta: string; label: string; thread: string; request: Record<string, unknown>; response: Record<string, unknown> }): Promise<ConnectionInfo> {
    const slot: Slot = {
      id: `hcp-${randomBytes(6).toString("hex")}` as ConnectionId,
      label: input.label,
      vta: input.vta,
      thread: input.thread,
      request: input.request,
      requestedAt: this.#clock.now(),
      retryAt: 0,
      state: "pending",
      confirmed: false,
      checked: true,
      kept: false,
      seenDirectives: new Set(),
      createIds: new Map(),
    };
    await this.#settle(slot, { kind: "response", payload: input.response }, false);
    this.#slots.set(slot.id, slot);
    return this.#describe(slot);
  }

  /** The state of a connection without using it (for a host that lists it). */
  describe(connection: ConnectionId): ConnectionInfo | undefined {
    const s = this.#slots.get(connection);
    if (!s) return undefined;
    this.#checkExpiry(s);
    return this.#describe(s);
  }

  /**
   * A document the VTA sent to the client's own inbox rather than down the wire (one scan: the site listens on its
   * `did:peer`). A revocation notice from the VTA ends the connection; the answer to send back, if any, is returned.
   */
  acceptInbound(vtaDid: string, doc: Doc): Promise<Doc | undefined> {
    return this.#inbound(vtaDid, doc);
  }

  async waitForGrant(connection: ConnectionId, options?: { timeoutSeconds?: number }): Promise<ConnectionInfo> {
    const s = this.#slot(connection);
    const deadline = this.#clock.now() + (options?.timeoutSeconds ?? 30) * 1000;
    for (;;) {
      this.#checkExpiry(s);
      if (s.state === "granted") return this.#describe(s);
      if (s.state === "ended") throw this.#endedError(s);
      if (this.#clock.now() >= s.retryAt) {
        const wire = await this.#wireFor(s.vta);
        const reply = await this.#exchange(wire, s.vta, URI.request, s.request, { thread: s.thread });
        await this.#settle(s, reply, false);
        if ((s.state as string) !== "pending") continue;
      }
      const now = this.#clock.now();
      if (now >= deadline) return this.#describe(s);
      await this.#clock.sleep(Math.max(0, Math.min(s.retryAt, deadline) - now));
    }
  }

  async query(connection: ConnectionId, request: QueryRequest): Promise<QueryResult> {
    const s = await this.#usable(connection, false);
    if (typeof request?.purpose !== "string" || request.purpose === "") throw new HcpError("malformed-request");
    const payload: Record<string, unknown> = { query: request.category ?? "all context", purpose: request.purpose };
    if (request.category !== undefined) payload["categories"] = [request.category];
    const r = await this.#underGrant(s, URI.query, payload);
    return {
      entries: asArray(r["entries"]).map(toEntry),
      directives: this.#newDirectives(s, r["directives"]),
      displayOnly: !s.confirmed,
    };
  }

  async getEntry(connection: ConnectionId, request: GetEntryRequest): Promise<EntryResult> {
    const s = await this.#usable(connection, false);
    if (!request?.ref || !request.purpose) throw new HcpError("malformed-request");
    const r = await this.#underGrant(s, URI.get, { ref: request.ref, purpose: request.purpose });
    return { entry: toEntry(r["entry"]), directives: this.#newDirectives(s, r["directives"]), displayOnly: !s.confirmed };
  }

  async createEntry(connection: ConnectionId, request: CreateEntryRequest): Promise<Entry> {
    const s = await this.#usable(connection, true);
    if (!request?.category || !request.value || !request.purpose || !request.idempotencyKey) throw new HcpError("malformed-request");
    const subject = (s.grant?.["subject"] as { id?: string } | undefined)?.id;
    if (typeof subject !== "string") throw new HcpError("subject-unavailable");
    const payload = {
      schema: ENTRY_SCHEMA,
      subject: { id: subject },
      content: { profile: GENERAL_CONTEXT_PROFILE, value: request.value, language: "en" },
      classification: { categories: [request.category] },
      assertion: { declarationType: "person-declared" },
      record: { provenance: { source: `application:${s.label}` } },
      purpose: request.purpose,
    };
    // The document id is the idempotency key (create 0.2, "Repeated requests"): the same key makes the same id, and a
    // retry of the same content is the same document, so the provider answers it from its duplicate-execution record.
    const fingerprint = JSON.stringify(payload);
    const known = s.createIds.get(request.idempotencyKey);
    const issuedAt = known && known.fingerprint === fingerprint ? known.issuedAt : iso(this.#clock.now());
    const id = known?.id ?? uuidFrom(`create:${s.grantId}:${request.idempotencyKey}`);
    if (!known) s.createIds.set(request.idempotencyKey, { id, issuedAt, fingerprint });
    else if (known.fingerprint === fingerprint) known.issuedAt = issuedAt;
    const r = await this.#underGrant(s, URI.create, payload, { id, issuedAt });
    return toEntry(r["entry"]);
  }

  async reviseEntry(connection: ConnectionId, request: ReviseEntryRequest): Promise<Entry> {
    const s = await this.#usable(connection, true);
    if (!request?.ref || !request.value || !request.purpose || !Number.isInteger(request.expectedVersion)) throw new HcpError("malformed-request");
    const r = await this.#underGrant(s, URI.revise, {
      ref: request.ref,
      expectedVersion: request.expectedVersion,
      content: { profile: GENERAL_CONTEXT_PROFILE, value: request.value, language: "en" },
      reason: "Revised by the application.",
      purpose: request.purpose,
    });
    return toEntry(r["entry"]);
  }

  async withdrawEntry(connection: ConnectionId, request: WithdrawEntryRequest): Promise<void> {
    const s = await this.#usable(connection, true);
    if (!request?.ref || !request.purpose) throw new HcpError("malformed-request");
    await this.#underGrant(s, URI.withdraw, { ref: request.ref, reason: "Withdrawn by the application.", purpose: request.purpose });
  }

  async readGrant(connection: ConnectionId): Promise<GrantInfo> {
    const s = await this.#usable(connection, false);
    const r = await this.#underGrant(s, URI.readOwn, {});
    const grant = (r["grant"] ?? {}) as Record<string, unknown>;
    return {
      grantId: String(grant["grantId"] ?? s.grantId ?? ""),
      access: accessOf(grant) ?? (s.access as NonNullable<Slot["access"]>),
      expiresAt: toSeconds(grant["expiresAt"]) ?? (s.expiresAt as number),
      directives: this.#newDirectives(s, r["directives"]),
    };
  }

  async relinquish(connection: ConnectionId): Promise<void> {
    const s = this.#slot(connection);
    this.#checkExpiry(s);
    if (s.state === "ended") return; // ending is always safe, and an ended connection is already over
    if (s.state === "pending") {
      this.#end(s, "relinquished");
      return;
    }
    await this.#ensureChecked(s);
    if (s.state !== "granted") return;
    try {
      await this.#underGrant(s, URI.relinquish, { grantId: s.grantId }, undefined, true);
    } catch (e) {
      if (!(e instanceof HcpError) || e.code !== "invalid-token") throw e;
      return; // the grant had ended already; #underGrant ended the connection as revoked
    }
    this.#end(s, "relinquished");
  }

  async reportSharing(connection: ConnectionId, request: ReportSharingRequest): Promise<void> {
    const s = await this.#usable(connection, true);
    if (!request?.entryRef || !request.recipient || !request.purpose) throw new HcpError("malformed-request");
    let domain: string;
    try {
      domain = new URL(request.recipient).hostname;
    } catch {
      domain = request.recipient;
    }
    if (domain === "") throw new HcpError("malformed-request");
    await this.#underGrant(s, URI.report, {
      recipient: { domain, name: domain },
      refs: [request.entryRef],
      purpose: request.purpose,
      sharedAt: iso(this.#clock.now()),
    });
  }

  // ── Restarts ───────────────────────────────────────────────────────────────

  /**
   * Take back the grants an earlier client kept, and check each at the VTA before it is served from. A record that does
   * not open, or whose grant is past its end, ends its handle; a revocation made while the client was down ends it when
   * the VTA is asked. A VTA that cannot be reached leaves the handle unchecked: it is not served from until it is.
   * Idempotent.
   */
  async restoreGrants(vtaDid: string): Promise<ConnectionInfo[]> {
    const store = this.#store(vtaDid);
    if (!store) return [];
    for (const { handle, record } of store.loadAll()) {
      if (this.#slots.has(handle)) continue;
      const id = handle as ConnectionId;
      if (record instanceof GrantStoreError) {
        // An unreadable record is not served: the handle ends and the record goes.
        this.#slots.set(id, this.#endedSlot(id, vtaDid, "", "revoked"));
        store.remove(handle);
        this.#emit({ type: "revoked", connection: id });
        continue;
      }
      // A temporary grant ends with its grant or its token, whichever is first; a persistent one has no end of its own
      // (`expiresAt` is null) and its token is renewed.
      const ends = record.persistent
        ? typeof record.grant["expiresAt"] === "string"
          ? Date.parse(record.grant["expiresAt"])
          : NaN
        : Math.min(Date.parse(String(record.grant["expiresAt"] ?? record.tokenExpiresAt)), Date.parse(record.tokenExpiresAt));
      const expiresMs = record.persistent ? ends : Number.isFinite(ends) ? ends : 0;
      const slot: Slot = {
        id,
        label: record.label,
        vta: vtaDid,
        thread: record.threadId,
        request: {},
        requestedAt: 0,
        retryAt: 0,
        state: "granted",
        confirmed: record.confirmed,
        access: accessOf(record.grant),
        ...(record.persistent ? (Number.isFinite(expiresMs) ? { expiresAt: expiresMs / 1000 } : {}) : { expiresAt: Number.isFinite(expiresMs) ? expiresMs / 1000 : 0 }),
        grantId: record.grantId,
        grant: record.grant,
        // A persistent record kept no token: the first use renews.
        ...(record.token ? { token: record.token } : {}),
        // A kept grant's token end is not trusted from the record: it is renewed before use.
        tokenExpiresAt: record.persistent ? "" : record.tokenExpiresAt,
        persistent: record.persistent,
        checked: false,
        kept: true,
        seenDirectives: new Set(),
        createIds: new Map(),
      };
      this.#slots.set(id, slot);
      this.#checkExpiry(slot);
      if (slot.state === "granted") await this.#ensureChecked(slot).catch(() => undefined);
    }
    this.#schedule();
    return this.connections().filter((c) => this.#slots.get(c.id)?.vta === vtaDid);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  #slot(id: string): Slot {
    const s = this.#slots.get(id);
    if (!s) throw new HcpError("not-connected", { reason: "unknown-connection" });
    return s;
  }

  #describe(s: Slot): ConnectionInfo {
    return {
      id: s.id,
      state: s.state,
      confirmed: s.confirmed,
      label: s.label,
      vta: s.vta,
      // The person's wallet computes the same from the consent request: the request's thread and this client's DID.
      ...(s.state === "pending" ? { matchNumber: matchNumber(s.thread, this.identity.did) } : {}),
      ...(s.endedReason ? { endedReason: s.endedReason } : {}),
      ...(s.state === "granted" && s.access ? { access: s.access } : {}),
      ...(s.state === "granted" && s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
    };
  }

  #endedError(s: Slot): HcpError {
    switch (s.endedReason) {
      case "declined":
        return new HcpError("declined");
      case "expired":
        return new HcpError("expired");
      case "revoked":
        return new HcpError("revoked");
      case "denied":
        return new HcpError("not-connected", { reason: "denied" });
      default:
        return new HcpError("not-connected", { reason: "relinquished" });
    }
  }

  #emit(event: HcpEvent): void {
    for (const h of [...this.#handlers]) {
      try {
        h(event);
      } catch {
        // a listener's failure is the listener's
      }
    }
  }

  #store(vtaDid: string): GrantStore | undefined {
    if (!this.#cfg.records) return undefined;
    let st = this.#stores.get(vtaDid);
    if (!st) {
      st = new GrantStore(this.#cfg.records, vtaDid);
      this.#stores.set(vtaDid, st);
    }
    return st;
  }

  #endedSlot(id: ConnectionId, vta: string, label: string, reason: EndedReason): Slot {
    return {
      id,
      label,
      vta,
      thread: "",
      request: {},
      requestedAt: 0,
      retryAt: 0,
      state: "ended",
      confirmed: false,
      endedReason: reason,
      checked: true,
      kept: false,
      seenDirectives: new Set(),
      createIds: new Map(),
    };
  }

  /** End a connection: drop the token and the kept record. */
  #end(s: Slot, reason: EndedReason, announce?: "revoked" | "expired"): void {
    if (s.state === "ended") return;
    s.state = "ended";
    s.endedReason = reason;
    delete s.token;
    delete s.access;
    delete s.expiresAt;
    if (s.kept) this.#store(s.vta)?.remove(s.id);
    s.kept = false;
    if (announce) this.#emit({ type: announce, connection: s.id });
    this.#schedule();
  }

  #checkExpiry(s: Slot): void {
    if (s.state === "granted" && s.expiresAt !== undefined && this.#clock.now() >= s.expiresAt * 1000) this.#end(s, "expired", "expired");
  }

  #schedule(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    if (!this.#clock.after) return;
    const next = Math.min(...[...this.#slots.values()].filter((s) => s.state === "granted" && s.expiresAt !== undefined).map((s) => (s.expiresAt as number) * 1000));
    if (Number.isFinite(next)) this.#cancelTimer = this.#clock.after(Math.max(0, next - this.#clock.now()), () => this.checkClocks());
  }

  /** The connection to use, or why not. Writes need the visitor's confirmation first, and nothing is sent without it. */
  async #usable(id: string, write: boolean): Promise<Slot> {
    const s = this.#slot(id);
    this.#checkExpiry(s);
    if (s.state === "pending") throw new HcpError("not-connected", { reason: "pending" });
    if (s.state === "ended") throw this.#endedError(s);
    if (write && !s.confirmed) throw new HcpError("not-connected", { reason: "unconfirmed" });
    await this.#ensureChecked(s);
    if ((s.state as string) === "ended") throw this.#endedError(s);
    return s;
  }

  /** A restored grant is read at the VTA before it is served from. */
  async #ensureChecked(s: Slot): Promise<void> {
    if (s.checked || s.state !== "granted") return;
    if (s.persistent && this.#tokenRunsOut(s)) {
      // A kept grant has no token after a restart: the client's key renews it, and a renewal refused covers a revocation.
      await this.#renew(s);
      if ((s.state as string) === "ended") return;
      s.checked = true;
      return;
    }
    this.#notPutOff(s);
    const wire = await this.#wireFor(s.vta);
    const reply = await this.#exchange(wire, s.vta, URI.readOwn, { accessToken: s.token?.reveal() ?? "" }, {}, s.token?.reveal());
    if (reply.kind === "error") {
      if (!saysGrantIsGone(reply.payload)) throw this.#putOff(s, reply.payload);
      // The VTA no longer accepts the grant: a revocation made while the client was down.
      this.#end(s, "revoked", "revoked");
      return;
    }
    if (reply.kind === "response") {
      s.checked = true;
      delete s.putOff;
      s.grant = (reply.payload["grant"] as Record<string, unknown>) ?? s.grant;
    }
  }

  async #underGrant(
    s: Slot,
    type: string,
    payload: Record<string, unknown>,
    fixed?: { id: string; issuedAt: string },
    relinquishing = false,
  ): Promise<Record<string, unknown>> {
    if (s.persistent && s.state === "granted" && this.#tokenRunsOut(s)) await this.#renew(s);
    const token = s.token?.reveal();
    if (token === undefined) throw this.#endedError(s);
    const full = { ...payload, accessToken: token };
    if (!requestIsValid(type, full)) throw new HcpError("malformed-request");
    const wire = await this.#wireFor(s.vta);
    const reply = await this.#exchange(wire, s.vta, type, full, { ...(fixed ?? {}) }, token);
    if (reply.kind === "error") {
      if (isInvalidToken(reply.payload)) {
        // HCP's invalidToken is notice of revocation (HCP 6.2.2): the connection ends, and this one call says so.
        if (s.state === "granted") this.#end(s, "revoked", "revoked");
        throw new HcpError("invalid-token");
      }
      throw toHcpError(reply.payload, this.#clock.now());
    }
    if (reply.kind === "nextStep") throw new HcpError("subject-unavailable");
    void relinquishing;
    return reply.payload;
  }

  #newDirectives(s: Slot, raw: unknown): Directive[] {
    const out: Directive[] = [];
    for (const d of asArray(raw)) {
      const o = d as { directiveId?: string; id?: string; text?: string };
      const id = String(o.directiveId ?? o.id ?? "");
      if (id === "" || s.seenDirectives.has(id)) continue;
      s.seenDirectives.add(id);
      const directive = { id, text: String(o.text ?? "") };
      out.push(directive);
      this.#emit({ type: "directive", connection: s.id, directive });
    }
    return out;
  }

  /** Decide what a reply to the request means for a pending connection. */
  async #settle(s: Slot, reply: Reply, first: boolean): Promise<void> {
    if (s.state !== "pending") return; // never undo a grant, nor bring an ended connection back
    if (reply.kind === "error" && !first && keepsHeldRequest(reply.payload)) {
      // The person may be deciding still: the request stays held, and is sent again only after the wait.
      const error = this.#putOff(s, reply.payload);
      s.retryAt = s.putOff?.until ?? s.retryAt;
      throw error;
    }
    delete s.putOff;
    if (reply.kind === "nextStep") {
      s.retryAt = this.#clock.now() + reply.retryAfterSeconds * 1000;
      return;
    }
    if (reply.kind === "error") {
      const held = this.#clock.now() - s.requestedAt;
      if (!isPermissionDenied(reply.payload)) {
        // The request can never succeed. This call says why where a code of the interface does; later ones say it ended.
        this.#end(s, "denied");
        throw requestRefusal(reply.payload, this.#clock.now());
      }
      // The refusal is one code for a no, a timeout and an ended thread (request 0.3, "Errors"): the clock tells an
      // expiry from the rest. Only a provider that says so (`details.reason`) separates a policy denial from a "no".
      const details = (reply.payload.details ?? {}) as { reason?: unknown };
      if (first) this.#end(s, "denied");
      else if (held > (this.#cfg.holdLifetimeSeconds ?? HOLD_LIFETIME_DEFAULT) * 1000) this.#end(s, "expired", "expired");
      else if (details.reason === "denied") this.#end(s, "denied");
      else this.#end(s, "declined");
      return;
    }
    const p = reply.payload;
    const token = p["accessToken"];
    const grant = p["grant"] as Record<string, unknown> | undefined;
    if (typeof token !== "string" || !grant) throw new HcpError("subject-unavailable");
    const access = accessOf(grant);
    // Kept when the person elected it (`election`) or the grant says so; one not elected stays temporary.
    const persistent = p["election"] === "persistent" || grant["grantType"] === "persistent";
    const expiresMs = Date.parse(String(grant["expiresAt"]));
    // A persistent grant's `expiresAt` is null (HCP 6.1.4); a temporary one must read.
    const noEnd = persistent && (grant["expiresAt"] === null || grant["expiresAt"] === undefined);
    if (!access || (!Number.isFinite(expiresMs) && !noEnd) || typeof grant["grantId"] !== "string") throw new HcpError("subject-unavailable");
    s.state = "granted";
    s.token = new Secret(token);
    s.tokenExpiresAt = String(p["tokenExpiresAt"] ?? grant["expiresAt"]);
    s.grant = JSON.parse(JSON.stringify(grant)) as Record<string, unknown>;
    s.grantId = grant["grantId"];
    s.access = access;
    s.persistent = persistent;
    if (persistent) {
      // A kept grant has no end of its own; its token is renewed.
      if (noEnd) delete s.expiresAt;
      else s.expiresAt = expiresMs / 1000;
    } else {
      // A temporary grant is never longer than 24 hours, whatever the VTA says (HCP 6.1.3), and ends with its token.
      const tokenMs = Date.parse(s.tokenExpiresAt);
      s.expiresAt = Math.min(expiresMs, Number.isFinite(tokenMs) ? tokenMs : expiresMs, this.#clock.now() + MAX_GRANT_SECONDS * 1000) / 1000;
    }
    // The record is written before the grant is reported as granted. A grant that cannot be kept works until the client stops.
    this.#keep(s);
    this.#schedule();
  }

  /** Whether a kept grant has no token or less than a minute of it. An end that cannot be read counts as run out. */
  #tokenRunsOut(s: Slot): boolean {
    if (!s.token) return true;
    const at = Date.parse(s.tokenExpiresAt ?? "");
    return !Number.isFinite(at) || at <= this.#clock.now() + RENEW_MARGIN_MS;
  }

  /**
   * Renew a kept grant's token (`hcp/grants/renew`, signed by the client's key, no token) and answer it. A refusal that says
   * the grant is gone ends the handle: as revoked if it says so, otherwise as expired. Any other refusal fails this call and
   * keeps the handle; the next use after the wait (`#putOff`) asks again.
   */
  async #renew(s: Slot): Promise<void> {
    if (s.renewing) return s.renewing;
    const run = (async (): Promise<void> => {
      if (typeof s.grantId !== "string") {
        this.#end(s, "revoked", "revoked"); // a record with no grant id cannot be renewed
        throw this.#endedError(s);
      }
      this.#notPutOff(s);
      const wire = await this.#wireFor(s.vta);
      const reply = await this.#exchange(wire, s.vta, URI.renew, { grantId: s.grantId }, {});
      if (s.state !== "granted") throw this.#endedError(s);
      if (reply.kind === "error") {
        if (!saysGrantIsGone(reply.payload)) throw this.#putOff(s, reply.payload);
        const reason: EndedReason = isRevocationCode(reply.payload) ? "revoked" : "expired";
        this.#end(s, reason, reason);
        throw this.#endedError(s);
      }
      if (reply.kind === "nextStep") throw this.#putOff(s, { code: "unavailable" });
      const token = reply.payload["accessToken"];
      if (typeof token !== "string") throw new HcpError("subject-unavailable");
      s.token = new Secret(token);
      s.tokenExpiresAt = String(reply.payload["tokenExpiresAt"] ?? "");
      delete s.putOff;
      this.#keep(s);
    })();
    s.renewing = run.finally(() => {
      delete s.renewing;
    });
    return s.renewing;
  }

  /**
   * Note a refusal that does not end the grant, and answer the error for this call. The next attempt waits: for the VTA's
   * `retryAfter`, or for a time that doubles with each refusal in a row.
   */
  #putOff(s: Slot, payload: { code: string; retryAfter?: string }): HcpError {
    const now = this.#clock.now();
    const times = (s.putOff?.times ?? 0) + 1;
    const refusal = toHcpError(payload, now);
    const wait =
      refusal.code === "rate-limited" && refusal.retryAfter
        ? Math.min(refusal.retryAfter * 1000, RETRY_AFTER_LONGEST_MS)
        : Math.min(RETRY_FIRST_MS * 2 ** Math.min(times - 1, 16), RETRY_LONGEST_MS);
    // The refusal is of the client's own renewal or check: a code about a request would point the caller at its own call.
    // For a held request `unsupported-version` means that it has ended, so one that stays held does not say it.
    const said = refusal.code === "rate-limited" || (refusal.code === "unsupported-version" && s.state === "granted");
    const error = said ? refusal.code : "subject-unavailable";
    s.putOff = { until: now + wait, times, error };
    return this.#putOffError(s.putOff);
  }

  #putOffError(p: { until: number; error: ErrorCode }): HcpError {
    return new HcpError(p.error, p.error === "rate-limited" ? { retryAfter: Math.max(0, Math.ceil((p.until - this.#clock.now()) / 1000)) } : {});
  }

  /** Fail, without asking the VTA, while it has put this connection off. */
  #notPutOff(s: Slot): void {
    if (s.putOff && this.#clock.now() < s.putOff.until) throw this.#putOffError(s.putOff);
  }

  #keep(s: Slot): void {
    const store = this.#store(s.vta);
    if (!store || s.state !== "granted" || (!s.token && !s.persistent) || !s.grantId || !s.grant) return;
    const record: GrantRecord = {
      handle: s.id,
      vtaDid: s.vta,
      threadId: s.thread,
      grantId: s.grantId,
      grant: s.grant,
      label: s.label,
      confirmed: s.confirmed,
      persistent: s.persistent === true,
      // A kept grant's token is not written: the client's key renews it.
      token: s.persistent ? undefined : s.token,
      tokenExpiresAt: s.persistent ? "" : (s.tokenExpiresAt ?? ""),
    };
    try {
      store.put(record);
      s.kept = true;
    } catch (e) {
      s.kept = false;
      this.#cfg.onNotKept?.(s.id, e instanceof GrantStoreError ? e.message : "the grant was not kept");
    }
  }

  // ── The wire ───────────────────────────────────────────────────────────────

  async #wireFor(vtaDid: string): Promise<HcpWire> {
    const existing = this.#wires.get(vtaDid);
    if (existing) return existing.wire;
    const { document, chosen } = await this.#preflight(vtaDid);
    let wire: HcpWire;
    try {
      wire = await this.#cfg.connect({ vtaDid, leg: chosen.leg, mediator: chosen.mediator, document });
    } catch {
      throw new HcpError("unreachable");
    }
    const off = wire.onInbound((doc) => this.#inbound(vtaDid, doc));
    this.#wires.set(vtaDid, { wire, off });
    return wire;
  }

  async #preflight(vtaDid: string): Promise<{ document: DidDocument; chosen: { leg: Leg; mediator: string } }> {
    // The host rules come before any contact: the DID itself, then every endpoint its document names.
    try {
      assertContactable(vtaDid);
    } catch (e) {
      if (e instanceof HostRuleError) throw new HcpError("unreachable");
      throw e;
    }
    let document: DidDocument;
    try {
      document = await this.#cfg.resolveDid(vtaDid);
    } catch {
      throw new HcpError("unreachable");
    }
    try {
      assertContactable(vtaDid, document);
    } catch {
      throw new HcpError("unreachable");
    }
    const chosen = chooseLeg(document, this.#cfg.legs ?? ["tsp", "didcomm"]);
    if (!chosen) throw new HcpError("unreachable");
    return { document, chosen };
  }

  #dropWire(vtaDid: string): void {
    const w = this.#wires.get(vtaDid);
    if (w) {
      w.off();
      w.wire.close();
      this.#wires.delete(vtaDid);
    }
  }

  /** Send a document and read its reply, checked (issuer, thread, proof, schema) before anything acts on it. */
  async #exchange(
    wire: HcpWire,
    vtaDid: string,
    type: string,
    payload: unknown,
    opts: { thread?: string; id?: string; issuedAt?: string },
    _token?: string,
  ): Promise<Reply> {
    const id = opts.id ?? `urn:uuid:${randomUUID()}`;
    const issuedAt = opts.issuedAt ?? iso(this.#clock.now());
    const me = this.#cfg.identity;
    const unsigned: Doc = { id, type, issuer: me.did, recipient: vtaDid, issuedAt, threadId: opts.thread ?? id, payload };
    const doc = signTrustTask(unsigned, me.signer, { created: new Date(Date.parse(issuedAt)) });
    let reply: Doc;
    try {
      reply = await wire.exchange(doc);
    } catch (e) {
      this.#dropWire(vtaDid);
      void e;
      throw new HcpError("unreachable");
    }
    // Whatever the reply holds, an error built from it never carries the token.
    const trusted = await this.#trusted(reply, vtaDid, doc, type);
    if (!trusted) throw new HcpError("unreachable");
    // An error is built from the code alone: the kit's message is fixed, so nothing the VTA put in its text or `details`
    // (a token, say) reaches the caller.
    return this.#classify(reply, type);
  }

  async #trusted(reply: Doc, vtaDid: string, sent: Doc, type: string): Promise<boolean> {
    if (reply.issuer !== vtaDid) return false;
    if (reply.recipient !== undefined && reply.recipient !== this.#cfg.identity.did) return false;
    if (reply.threadId !== sent.threadId) return false;
    if (!(await verifyProof(reply, vtaDid, (d) => this.#cfg.resolveDid(d), this.#clock.now))) return false;
    const isResponse = reply.type === `${type}#response`;
    if (!isResponse && !isErrorType(reply.type) && reply.type !== URI.nextStep) return false;
    return replyIsValid(reply.type, reply.payload);
  }

  #classify(reply: Doc, type: string): Reply {
    if (isErrorType(reply.type)) return { kind: "error" as const, payload: reply.payload as { code: string; retryAfter?: string; details?: unknown } };
    if (reply.type === URI.nextStep) {
      const hint = (reply.payload?.expects?.[0]?.hint ?? {}) as { retryAfter?: number };
      const seconds = typeof hint.retryAfter === "number" && hint.retryAfter >= 0 ? hint.retryAfter : DEFAULT_RETRY_SECONDS;
      return { kind: "nextStep" as const, retryAfterSeconds: seconds };
    }
    void type;
    return { kind: "response" as const, payload: (reply.payload ?? {}) as Record<string, unknown> };
  }

  /** What the VTA pushes unasked: a revocation notice (`hcp/grants/revoked`), acknowledged once it is acted on. */
  async #inbound(vtaDid: string, doc: Doc): Promise<Doc | undefined> {
    if (doc.type !== URI.revoked || doc.issuer !== vtaDid) return undefined;
    if (doc.recipient !== undefined && doc.recipient !== this.#cfg.identity.did) return undefined;
    if (!(await verifyProof(doc, vtaDid, (d) => this.#cfg.resolveDid(d), this.#clock.now))) return undefined;
    const p = doc.payload as { noticeId?: string; grantId?: string };
    if (typeof p?.noticeId !== "string" || typeof p.grantId !== "string") return undefined;
    // A notice is acted on once (hcp/grants/revoked, "Deduplication"); a later attempt is acknowledged only.
    if (!this.#notices.has(p.noticeId)) {
      this.#notices.add(p.noticeId);
      const s = [...this.#slots.values()].find((x) => x.vta === vtaDid && x.grantId === p.grantId);
      if (s && s.state === "granted") this.#end(s, "revoked", "revoked");
    }
    const me = this.#cfg.identity;
    const ack: Doc = {
      id: `urn:uuid:${randomUUID()}`,
      type: `${URI.revoked}#response`,
      issuer: me.did,
      recipient: vtaDid,
      issuedAt: iso(this.#clock.now()),
      threadId: doc.threadId ?? doc.id,
      payload: {},
    };
    return signTrustTask(ack, me.signer, { created: new Date(this.#clock.now()) });
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function toEntry(raw: unknown): Entry {
  const e = (raw ?? {}) as { ref?: unknown; version?: unknown; content?: { value?: unknown }; classification?: { categories?: unknown[] } };
  return {
    ref: String(e.ref ?? ""),
    category: String(e.classification?.categories?.[0] ?? ""),
    value: String(e.content?.value ?? ""),
    version: typeof e.version === "number" ? e.version : 1,
  };
}

function toSeconds(v: unknown): number | undefined {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

/** The interface's access (categories, purposes, actions) from a grant's authorization details. */
function accessOf(grant: Record<string, unknown>): ConnectionInfo["access"] | undefined {
  const details = grant["access"];
  if (!Array.isArray(details) || details.length === 0) return undefined;
  const cats = new Set<string>();
  const purposes = new Set<string>();
  const actions = new Set<"read" | "write">();
  for (const d of details as { categories?: string[]; purposes?: { code?: string }[]; actions?: string[] }[]) {
    d.categories?.forEach((c) => cats.add(c));
    d.purposes?.forEach((p) => p.code && purposes.add(p.code));
    d.actions?.forEach((a) => (a === "read" || a === "write") && actions.add(a));
  }
  return { categories: [...cats], purposes: [...purposes], actions: [...actions] };
}

/** TSP before DIDComm, from what the VTA's document advertises and what this client can open. */
export function chooseLeg(document: DidDocument, legs: Leg[]): { leg: Leg; mediator: string } | undefined {
  const found = new Map<Leg, string>();
  for (const s of document.service ?? []) {
    const svc = s as { type?: string; serviceEndpoint?: unknown };
    const leg: Leg | undefined = svc.type === "TSPTransport" ? "tsp" : svc.type === "DIDCommMessaging" ? "didcomm" : undefined;
    if (!leg) continue;
    const ep = flatEndpoint(svc.serviceEndpoint);
    // A mediator is a DID; anything else cannot be routed through.
    if (ep?.startsWith("did:") && !found.has(leg)) found.set(leg, ep);
  }
  for (const leg of legs) {
    const mediator = found.get(leg);
    if (mediator) return { leg, mediator };
  }
  return undefined;
}

function flatEndpoint(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return flatEndpoint(v[0]);
  if (v && typeof v === "object") return flatEndpoint((v as { uri?: unknown }).uri);
  return undefined;
}

