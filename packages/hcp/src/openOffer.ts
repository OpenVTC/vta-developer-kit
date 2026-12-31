/**
 * An open one-scan offer (R4; design note §3.3, "One scan"), the TypeScript twin of the Rust client's `OpenOffer`: a site
 * that has a mediator of its own makes a code **before it knows the person's VTA**, takes the first fetch whose sender
 * proves itself as the VTA it names, and holds the push to that VTA.
 *
 * 1. `startOpenOffer` opens the site's inbox on its own mediator (it only receives) and makes the code. Nothing is sent
 *    to anyone.
 * 2. A fetch is taken only when it is `hcp/grants/fetch-request` addressed to this site, for this code's request id
 *    alone, inside the code's life, and **proven**: an `authentication` proof that verifies as its `issuer`, the VTA it
 *    names. VTI-LNK-060 applies before the site contacts it: the issuer's DID text before anything resolves it, then the
 *    VTA's document, its mediators and endpoints before the site sends to it. A fetch that fails any of this gets no
 *    answer and does not use up the code.
 * 3. The first fetch that passes binds the offer to its sender, on the leg its document chooses (TSP before DIDComm),
 *    and is answered with the site's signed request. From then on a fetch from any other sender, and a push or notice
 *    from anyone but the bound VTA, is ignored with no answer.
 * 4. What arrived is the VTA's grant. It is not used until the visitor confirms it (`confirm`, then `confirmed`).
 *    A declined approval pushes nothing: the offer ends `no-push`.
 *
 * Whoever proves a DID and has a reachable, rule-abiding document can win the race if the code was relayed to them: the
 * stated risk of §3.3, limited by the code's short life, the grant's short default and the visitor's confirmation.
 * The site's own mediator and a live VTA are **not run** (docs/assumptions.md, Step 10d).
 */
import { randomUUID } from "node:crypto";

import { signTrustTask } from "@openvtc/trust-tasks-proof";
import { HcpError, type AccessRequest, type ConnectionId, type ConnectionInfo, type EndedReason } from "@vta-developer-kit/interface";

import { chooseLeg, HcpKitClient, requestPayload, type ClientIdentity, type Leg } from "./client.js";
import { iso, systemClock, type Clock } from "./clock.js";
import { mintSiteIdentity, type SiteIdentity } from "./connect.js";
import { didPeer2Document, siteSigner } from "./didPeer.js";
import {
  CLOCK_SKEW_SECONDS,
  FetchCode,
  HANDED_OVER_LIFETIME_SECONDS,
  LEG_B_MAX_AGE_SECONDS,
  MAX_CODE_LIFETIME_SECONDS,
  sameId,
} from "./fetchCode.js";
import { assertContactable, didMeetsHostRules, documentEndpoints } from "./hostRules.js";
import { verifyProof, type DidDocument } from "./proof.js";
import type { RecordStore } from "./store.js";
import { replyIsValid, URI } from "./tasks.js";
import type { Doc, HcpWire } from "./wire.js";

/** Listens at the site's `did:peer` through its own mediator and hands over each document that arrives. */
export interface OfferInbox {
  /** `thread` is the carrier's thread of the document (a DIDComm message's `thid` or `id`), when it has one: the answer goes back on it. */
  onDocument(handler: (doc: Doc, thread?: string) => void): () => void;
  close(): void;
}

export interface OpenOfferOptions {
  /** What to ask for. The target is the VTA that fetches, so none is given. */
  request: Omit<AccessRequest, "target">;
  /** The site's own mediator (a DID): the site's `did:peer` is minted on it. */
  mediator: string;
  /** Opens the inbox for the site's `did:peer`. Called once, before the code is shown. */
  openInbox(site: SiteIdentity): OfferInbox | Promise<OfferInbox>;
  /** Resolves a DID to its document (the VTA's, and the mediators'). Called only after the DID's text meets the host rules. Return the document whole: without its `cryptoPosture` member, a missing ML-DSA proof is not noticed. */
  resolveDid(did: string): Promise<DidDocument>;
  /** Opens the wire to the VTA that fetched, on the leg its document chose. Called once per binding, never before a fetch passes. */
  connect(target: { vtaDid: string; leg: Leg; mediator: string; document: DidDocument }): HcpWire | Promise<HcpWire>;
  legs?: Leg[];
  clock?: Clock;
  records?: RecordStore;
  /** How long the code lives, at most 600. Default 600. */
  lifetimeSeconds?: number;
  holdLifetimeSeconds?: number;
  /** The site's identity, when the host keeps one (default: a fresh `did:peer` on `mediator`). */
  site?: SiteIdentity;
}

/** What a wait for the person's VTA found. */
export type OpenStatus =
  | { state: "unfetched"; codeExpiresAt: number }
  | { state: "expired" }
  | { state: "bound"; vta: string; grant: "offered" | "granted" | "ended"; endedReason?: EndedReason | "no-push" };

/** What arrived, for the visitor to see and confirm: never the token. */
export interface Arrived {
  vta: string;
  connection: ConnectionInfo;
  confirmed: boolean;
}

const UNKNOWN_REQUEST = "hcp/grants/issued:unknownRequest";
const NOT_OFFERED = "No request is offered under that id.";

type Bound = {
  vta: string;
  leg: Leg;
  wire: HcpWire;
  client: HcpKitClient;
  thread: string;
  handedOverAt: number;
  connection?: ConnectionId;
  grantId?: string;
};

/** A fetch, in either version of the task: the payload is the same, and the answer goes in the fetch's own version. */
function isFetch(doc: Doc): boolean {
  return doc.type === URI.fetchRequest || doc.type === URI.fetchRequestV01;
}

function threadOf(doc: Doc): string {
  return String(doc.threadId ?? doc.id ?? "");
}

export class OpenOffer {
  readonly #opts: OpenOfferOptions;
  readonly #clock: Clock;
  readonly #site: SiteIdentity;
  readonly #identity: ClientIdentity;
  readonly #code: FetchCode;
  readonly #payload: Record<string, unknown>;
  readonly #inbox: OfferInbox;
  #off: (() => void) | undefined;
  #phase: "open" | "binding" | "bound" | "closed" = "open";
  #bound: Bound | undefined;
  #changed: (() => void)[] = [];

  /** @internal use `startOpenOffer`. */
  constructor(opts: OpenOfferOptions, site: SiteIdentity, code: FetchCode, payload: Record<string, unknown>, inbox: OfferInbox) {
    this.#opts = opts;
    this.#clock = opts.clock ?? systemClock;
    this.#site = site;
    this.#identity = { did: site.did, signer: siteSigner(site), signingKey: site.authentication.privateKey, decryptionKey: site.keyAgreement.privateKey };
    this.#code = code;
    this.#payload = payload;
    this.#inbox = inbox;
    this.#off = inbox.onDocument((doc, thread) => void this.handleInbound(doc, undefined, thread).catch(() => undefined));
  }

  /** The code to show (`https://link.trustoverip.org/t#…`, `_c=site`). */
  get code(): FetchCode {
    return this.#code;
  }
  get link(): string {
    return this.#code.link;
  }
  get siteDid(): string {
    return this.#site.did;
  }
  /** The VTA the offer is bound to, once a fetch was taken. */
  get boundVta(): string | undefined {
    return this.#bound?.vta;
  }

  // ── Reading what arrives ───────────────────────────────────────────────────

  /** Read one document the site's inbox delivered, as of `nowMs` (the clock's now). */
  async handleInbound(doc: Doc, nowMs: number = this.#clock.now(), thread?: string): Promise<void> {
    if (this.#phase === "open") {
      if (!(await this.#takeFirst(doc, nowMs, thread))) return;
    } else if (this.#phase === "bound") {
      await this.#onBound(doc, nowMs, thread);
    }
    this.#notify();
  }

  /** Whether the document is a fetch for this code from `vta` that proves itself; the id it asks for when so. */
  async #readLegB(doc: Doc, vta: string, nowMs: number): Promise<{ asks: string } | { ignore: string } | "malformed"> {
    if (!isFetch(doc)) return { ignore: "not a fetch" };
    if (doc.recipient !== this.#site.did) return { ignore: "not addressed to this site" };
    if (doc.issuer !== vta) return { ignore: "not from the VTA" };
    if (!(await this.#proven(doc, vta, nowMs))) return { ignore: "the proof does not verify as the VTA's" };
    const issued = typeof doc.issuedAt === "string" ? Date.parse(doc.issuedAt) : NaN;
    if (!Number.isFinite(issued)) return { ignore: "no issuedAt" };
    if (issued > nowMs + CLOCK_SKEW_SECONDS * 1000 || issued < nowMs - (LEG_B_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS) * 1000) return { ignore: "issued outside the window" };
    const p = doc.payload as Record<string, unknown> | undefined;
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).length !== 1 || typeof p["requestId"] !== "string") return "malformed";
    return { asks: p["requestId"] };
  }

  async #proven(doc: Doc, signer: string, nowMs: number): Promise<boolean> {
    if (!doc.proof || ![doc.proof].flat().every((p) => p?.proofPurpose === "authentication")) return false;
    return verifyProof(doc, signer, (d) => this.#resolve(d), () => nowMs);
  }

  async #resolve(did: string): Promise<DidDocument> {
    const own = didPeer2Document(did);
    if (own) return own;
    return this.#opts.resolveDid(did);
  }

  /** The first fetch to meet every requirement binds the offer to its sender. True when it did. */
  async #takeFirst(doc: Doc, nowMs: number, thread?: string): Promise<boolean> {
    if (this.#code.expiredAt(nowMs)) return false;
    if (!isFetch(doc)) return false;
    const vta = doc.issuer;
    if (typeof vta !== "string" || !vta.startsWith("did:") || vta === this.#site.did) return false;
    // VTI-LNK-060 on the DID's text, before anything resolves it: the proof check resolves a did:web, which is a contact.
    if (!didMeetsHostRules(vta)) return false;
    const read = await this.#readLegB(doc, vta, nowMs);
    if (read === "malformed" || "ignore" in read) return false;
    if (!sameId(read.asks, this.#code.requestId)) return false;
    const chosen = await this.#checkVtaHosts(vta);
    if (!chosen) return false;
    // The check-and-set is synchronous: a second fetch that passed at the same time sees the phase and is ignored.
    if (this.#phase !== "open") return false;
    this.#phase = "binding";
    let wire: HcpWire;
    try {
      wire = await this.#opts.connect({ vtaDid: vta, leg: chosen.leg, mediator: chosen.mediator, document: chosen.document });
    } catch {
      this.#phase = "open"; // a wire that cannot be opened does not use up the code
      return false;
    }
    const client = new HcpKitClient({
      identity: this.#identity,
      clock: this.#clock,
      legs: [chosen.leg],
      resolveDid: (d) => this.#resolve(d),
      connect: async () => wire,
      ...(this.#opts.records ? { records: this.#opts.records } : {}),
      ...(this.#opts.holdLifetimeSeconds ? { holdLifetimeSeconds: this.#opts.holdLifetimeSeconds } : {}),
    });
    this.#bound = { vta, leg: chosen.leg, wire, client, thread: `urn:uuid:${randomUUID()}`, handedOverAt: nowMs };
    this.#phase = "bound";
    if (thread !== undefined) wire.inboundThread?.(doc, thread);
    await this.#handOver(doc, nowMs);
    return true;
  }

  /** The VTA's document, then each mediator's, against the host rules; and a leg this site can send on. */
  async #checkVtaHosts(vta: string): Promise<{ leg: Leg; mediator: string; document: DidDocument } | undefined> {
    let document: DidDocument;
    try {
      document = await this.#opts.resolveDid(vta);
      assertContactable(vta, document);
    } catch {
      return undefined;
    }
    const chosen = chooseLeg(document, this.#opts.legs ?? ["tsp", "didcomm"]);
    if (!chosen) return undefined;
    for (const endpoint of documentEndpoints(document)) {
      if (!endpoint.startsWith("did:")) continue;
      try {
        assertContactable(endpoint, await this.#opts.resolveDid(endpoint));
      } catch {
        return undefined;
      }
    }
    return { ...chosen, document };
  }

  // ── After binding ──────────────────────────────────────────────────────────

  async #onBound(doc: Doc, nowMs: number, thread?: string): Promise<void> {
    const b = this.#bound as Bound;
    if (thread !== undefined) b.wire.inboundThread?.(doc, thread);
    if (isFetch(doc)) return this.#onFetch(doc, nowMs);
    if (doc.type === URI.issued) return this.#onIssued(doc, nowMs);
    if (doc.type === URI.revoked) {
      const ack = await b.client.acceptInbound(b.vta, doc);
      if (ack) await b.wire.send(ack).catch(() => undefined);
    }
  }

  /** A re-fetch by the bound VTA while the code is valid is answered again (an answer may have been lost); nothing else is. */
  async #onFetch(doc: Doc, nowMs: number): Promise<void> {
    const b = this.#bound as Bound;
    const read = await this.#readLegB(doc, b.vta, nowMs);
    if (read === "malformed") return this.#refuse(doc, "malformedRequest", "The payload is not { requestId }.", false);
    if ("ignore" in read) return;
    if (!sameId(read.asks, this.#code.requestId) || this.#code.expiredAt(nowMs)) {
      // After expiry a handed-over offer is waited on and a fetch is not answered; another id has no offer.
      if (!sameId(read.asks, this.#code.requestId)) await this.#refuse(doc, "permissionDenied", NOT_OFFERED, true);
      return;
    }
    await this.#handOver(doc, nowMs);
  }

  /** Answer the fetch with the offered request: signed by the site for the VTA, inside the site's signed response. */
  async #handOver(fetch: Doc, nowMs: number): Promise<void> {
    const b = this.#bound as Bound;
    try {
      const request = this.#sign({ type: URI.request, recipient: b.vta, threadId: b.thread, payload: this.#payload }, nowMs);
      const answer = this.#sign({ type: `${String(fetch.type)}#response`, recipient: b.vta, threadId: threadOf(fetch), payload: { request } }, nowMs);
      await b.wire.send(answer);
    } catch {
      // The offer stays handed over: the VTA may have had the frame, and a fetch while the code is valid is answered again.
    }
  }

  async #onIssued(doc: Doc, nowMs: number): Promise<void> {
    const b = this.#bound as Bound;
    if (doc.recipient !== this.#site.did || doc.issuer !== b.vta) return;
    if (!(await this.#proven(doc, b.vta, nowMs))) return;
    const issued = typeof doc.issuedAt === "string" ? Date.parse(doc.issuedAt) : NaN;
    if (!Number.isFinite(issued) || issued > nowMs + CLOCK_SKEW_SECONDS * 1000) return;
    const p = doc.payload as Record<string, unknown> | undefined;
    const response = p && typeof p === "object" && Object.keys(p).length === 1 ? (p["response"] as Doc | undefined) : undefined;
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      return this.#refuse(doc, "malformedRequest", "The payload is not { response }.", false);
    }
    const grantPayload = (response.payload ?? {}) as Record<string, unknown>;
    const named = (grantPayload["grant"] as { grantId?: unknown } | undefined)?.grantId;
    if (b.connection !== undefined) {
      // The same grant pushed again (a lost acknowledgement): acknowledged again, the grant held is kept.
      if (typeof named === "string" && named === b.grantId && (await this.#responseHolds(response, b, undefined, nowMs))) await this.#acknowledge(doc, named, nowMs);
      else await this.#unknownRequest(doc);
      return;
    }
    if (response.threadId !== b.thread || !(await this.#responseHolds(response, b, b.handedOverAt, nowMs)) || !replyIsValid(`${URI.request}#response`, grantPayload)) {
      return this.#unknownRequest(doc);
    }
    try {
      // Recorded before the acknowledgement goes: a lost acknowledgement must not lose a valid grant.
      const info = await b.client.adoptPushedGrant({ vta: b.vta, label: this.#code.label, thread: b.thread, request: this.#payload, response: grantPayload });
      b.connection = info.id;
      if (typeof named === "string") b.grantId = named;
    } catch {
      return this.#unknownRequest(doc);
    }
    if (b.grantId) await this.#acknowledge(doc, b.grantId, nowMs);
  }

  async #responseHolds(response: Doc, b: Bound, handedOverAt: number | undefined, nowMs: number): Promise<boolean> {
    if (response.type !== `${URI.request}#response` || response.threadId !== b.thread) return false;
    if (response.issuer !== b.vta || response.recipient !== this.#site.did) return false;
    const at = typeof response.issuedAt === "string" ? Date.parse(response.issuedAt) : NaN;
    if (!Number.isFinite(at) || at > nowMs + CLOCK_SKEW_SECONDS * 1000) return false;
    if (handedOverAt !== undefined && at < handedOverAt - CLOCK_SKEW_SECONDS * 1000) return false;
    return this.#proven(response, b.vta, nowMs);
  }

  async #acknowledge(push: Doc, grantId: string, nowMs: number): Promise<void> {
    const b = this.#bound as Bound;
    try {
      await b.wire.send(this.#sign({ type: `${URI.issued}#response`, recipient: b.vta, threadId: threadOf(push), payload: { grantId } }, nowMs));
    } catch {
      // The VTA pushes it again; the repeat is acknowledged.
    }
  }

  #unknownRequest(push: Doc): Promise<void> {
    return this.#refuse(push, UNKNOWN_REQUEST, "The pushed grant answers no request of this site's that awaits it.", true);
  }

  async #refuse(doc: Doc, code: string, message: string, signed: boolean): Promise<void> {
    const b = this.#bound as Bound;
    const type = String(doc.type ?? "").split("#")[0];
    const unsigned = {
      id: `urn:uuid:${randomUUID()}`,
      type: URI.error,
      issuer: this.#site.did,
      recipient: b.vta,
      issuedAt: iso(this.#clock.now()),
      threadId: threadOf(doc),
      payload: { code, message, retryable: false, inResponseTo: { id: doc.id, typeUri: type } },
    } as Doc;
    try {
      await b.wire.send(signed ? signTrustTask(unsigned, this.#identity.signer, { created: new Date(this.#clock.now()) }) : unsigned);
    } catch {
      // A refusal that cannot be sent is not retried.
    }
  }

  #sign(fields: { type: string; recipient: string; threadId: string; payload: unknown }, nowMs: number): Doc {
    const unsigned = { id: `urn:uuid:${randomUUID()}`, issuer: this.#site.did, issuedAt: iso(nowMs), ...fields } as Doc;
    return signTrustTask(unsigned, this.#identity.signer, { created: new Date(nowMs) }) as Doc;
  }

  // ── What the host reads and does ───────────────────────────────────────────

  /** Where the offer stands now. */
  status(nowMs: number = this.#clock.now()): OpenStatus {
    const b = this.#bound;
    if (!b || this.#phase === "open" || this.#phase === "binding" || this.#phase === "closed") {
      return this.#code.expiredAt(nowMs) ? { state: "expired" } : { state: "unfetched", codeExpiresAt: this.#code.expiresAt };
    }
    const info = b.connection ? b.client.describe(b.connection) : undefined;
    if (info?.state === "granted") return { state: "bound", vta: b.vta, grant: "granted" };
    if (info?.state === "ended") return { state: "bound", vta: b.vta, grant: "ended", endedReason: info.endedReason ?? "revoked" };
    if (nowMs - b.handedOverAt >= HANDED_OVER_LIFETIME_SECONDS * 1000) return { state: "bound", vta: b.vta, grant: "ended", endedReason: "no-push" };
    return { state: "bound", vta: b.vta, grant: "offered" };
  }

  /**
   * Wait, at most `timeoutSeconds`, for a VTA to fetch and for the grant to be pushed; answers where the offer stands
   * (call again to keep waiting). A decline pushes nothing, so it shows as waits that run out, then `no-push`.
   */
  async wait(timeoutSeconds: number): Promise<OpenStatus> {
    const deadline = this.#clock.now() + Math.max(0, timeoutSeconds) * 1000;
    for (;;) {
      const s = this.status();
      const settled = s.state === "expired" || (s.state === "bound" && s.grant !== "offered");
      const left = deadline - this.#clock.now();
      if (settled || left <= 0) return s;
      await Promise.race([new Promise<void>((r) => this.#changed.push(r)), this.#clock.sleep(Math.min(left, 1000))]);
    }
  }

  #notify(): void {
    for (const r of this.#changed.splice(0)) r();
  }

  /** What arrived, for the visitor to see: the VTA and the grant it pushed. Undefined until a grant is held. */
  arrived(): Arrived | undefined {
    const b = this.#bound;
    if (!b?.connection) return undefined;
    const info = b.client.describe(b.connection);
    return info?.state === "granted" ? { vta: b.vta, connection: info, confirmed: info.confirmed } : undefined;
  }

  /** The visitor confirms what `arrived` showed. Refused with `not-connected` (`pending`) while no grant is held. */
  confirm(): ConnectionInfo {
    const b = this.#bound;
    if (!b?.connection) throw new HcpError("not-connected", { reason: "pending" });
    return b.client.confirm(b.connection);
  }

  /** The connections the offer holds, as the person would see them listed (to revoke one). */
  connections(): ConnectionInfo[] {
    return this.#bound?.client.connections() ?? [];
  }

  /** The client and the connection to read under, **only after** the visitor confirmed: `not-connected` (`unconfirmed`) before. */
  confirmed(): { client: HcpKitClient; connection: ConnectionId } {
    const b = this.#bound;
    const info = b?.connection ? b.client.describe(b.connection) : undefined;
    // No grant, an unconfirmed one, and an ended one all refuse the same way: nothing is read under it.
    if (!b || !b.connection || !info || info.state !== "granted" || !info.confirmed) throw new HcpError("not-connected", { reason: "unconfirmed" });
    return { client: b.client, connection: b.connection };
  }

  /** Close the site's inbox and the wire. The grant, if held, stays in the store until it ends. */
  close(): void {
    this.#phase = "closed";
    this.#off?.();
    this.#inbox.close();
    this.#bound?.client.close();
    this.#notify();
  }
}

/** Mint the site's `did:peer` on its own mediator, open its inbox and make the code. Nothing is sent to any VTA. */
export async function startOpenOffer(options: OpenOfferOptions): Promise<OpenOffer> {
  if (!options?.request) throw new HcpError("malformed-request");
  const payload = requestPayload(options.request); // a request the client would refuse makes no code
  const site = options.site ?? mintSiteIdentity(options.mediator);
  const clock = options.clock ?? systemClock;
  const lifetime = Math.min(options.lifetimeSeconds ?? MAX_CODE_LIFETIME_SECONDS, MAX_CODE_LIFETIME_SECONDS);
  const code = FetchCode.create(site.did, options.request.label, clock.now(), lifetime);
  void code.link; // a code too long to scan is refused before anything is opened
  return new OpenOffer(options, site, code, payload, await options.openInbox(site));
}
