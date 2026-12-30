/**
 * What the one-scan tests need around an `OpenOffer`: VTAs that fetch and push (each a `did:key` with its own key), a
 * wire that records what the site sent, an inbox a test feeds by hand, DID documents the test supplies, and a virtual
 * clock. Mirrors the Rust tests' rig (`vta-hcp-client/src/open_scan/tests.rs`).
 */
import { randomUUID } from "node:crypto";

import { signTrustTask } from "@openvtc/trust-tasks-proof";

import { createIdentity, type ClientIdentity } from "../client.js";
import { iso, VirtualClock } from "../clock.js";
import type { SiteIdentity } from "../connect.js";
import { startOpenOffer, type OfferInbox, type OpenOffer, type OpenOfferOptions } from "../openOffer.js";
import type { DidDocument } from "../proof.js";
import { URI } from "../tasks.js";
import type { Doc, HcpWire } from "../wire.js";
import { PURPOSE } from "./fakeVta.js";
import { START_MS } from "./kit.js";

export const SITE_MEDIATOR = "did:web:site-mediator.example.org";
export const VTA_MEDIATOR = "did:web:mediator.example.org";
export const TOKEN = "hcp_at_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
export const GRANT_ID = "urn:uuid:0d9f6a2e-1c3b-4b5a-9e8f-7a6b5c4d3e2f";

export const REQUEST = { label: "Test site", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const] };

/** A wire that records what the site sent, and the legs it was asked to open. */
export class RecordingWire implements HcpWire {
  readonly transport: "tsp" | "didcomm";
  readonly sent: Doc[] = [];
  /** The carrier thread each inbound document arrived on, as the site told the wire. */
  readonly threads = new Map<string, string>();
  closed = false;
  inboundThread(document: Doc, thread: string): void {
    for (const key of [document.threadId, document.id]) if (typeof key === "string") this.threads.set(key, thread);
  }
  constructor(transport: "tsp" | "didcomm" = "tsp") {
    this.transport = transport;
  }
  async exchange(): Promise<Doc> {
    throw new Error("the open site only sends one way");
  }
  async send(document: Doc): Promise<void> {
    this.sent.push(document);
  }
  onInbound(): () => void {
    return () => undefined;
  }
  close(): void {
    this.closed = true;
  }
}

/** An inbox a test feeds by hand. */
export class HandInbox implements OfferInbox {
  readonly #handlers = new Set<(doc: Doc) => void>();
  closed = false;
  onDocument(handler: (doc: Doc) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }
  close(): void {
    this.closed = true;
  }
}

/** DID documents by DID, counting the questions asked. */
export class DocsMap {
  readonly #byDid = new Map<string, DidDocument>();
  readonly asked: string[] = [];
  put(did: string, doc: unknown): void {
    this.#byDid.set(did, doc as DidDocument);
  }
  async resolve(did: string): Promise<DidDocument> {
    this.asked.push(did);
    const d = this.#byDid.get(did);
    if (!d) throw new Error("unknown DID");
    return JSON.parse(JSON.stringify(d)) as DidDocument;
  }
}

export const tspVia = (mediator: string): unknown => ({ service: [{ id: "#tsp", type: "TSPTransport", serviceEndpoint: mediator }] });
export const didcommVia = (mediator: string): unknown => ({ service: [{ id: "#d", type: "DIDCommMessaging", serviceEndpoint: mediator }] });

/** A VTA that fetches from the site and pushes grants: a `did:key` with its own key. */
export class OpenVta {
  readonly identity: ClientIdentity;
  constructor(seed: number) {
    this.identity = createIdentity(new Uint8Array(32).fill(seed));
  }
  get did(): string {
    return this.identity.did;
  }

  #sign(doc: Doc, as: ClientIdentity = this.identity, at = Date.parse(String(doc.issuedAt))): Doc {
    return signTrustTask(doc, as.signer, { created: new Date(at) }) as Doc;
  }

  /** The fetch of `requestId` by this VTA from `site`, issued `ageSeconds` ago. */
  fetch(site: string, requestId: string, nowMs: number, opts: { ageSeconds?: number; signer?: ClientIdentity; unsigned?: boolean; extra?: boolean; recipient?: string; issuer?: string; requestId?: string; type?: string } = {}): Doc {
    const doc: Doc = {
      id: `urn:uuid:${randomUUID()}`,
      type: opts.type ?? URI.fetchRequest,
      issuer: opts.issuer ?? this.did,
      recipient: opts.recipient ?? site,
      threadId: `urn:uuid:${randomUUID()}`,
      issuedAt: iso(nowMs - (opts.ageSeconds ?? 0) * 1000),
      payload: opts.extra ? { requestId: opts.requestId ?? requestId, more: 1 } : { requestId: opts.requestId ?? requestId },
    };
    if (opts.unsigned) return doc;
    // Signed by `signer` while naming another issuer: a proof that cannot verify as the issuer (the signing library
    // refuses to write one, so the issuer is put back after).
    const signer = opts.signer ?? this.identity;
    const signed = this.#sign({ ...doc, issuer: signer.did }, signer);
    // A proof that names the claimed issuer's own key, so a reader that resolves the issuer to check it would have to
    // contact that host: what the host rules must stop before anything is resolved.
    const proof = signed.proof && !Array.isArray(signed.proof) && opts.issuer ? { ...signed.proof, verificationMethod: `${opts.issuer}#key-1` } : signed.proof;
    return { ...signed, issuer: String(doc.issuer), ...(proof ? { proof } : {}) } as Doc;
  }

  /** The grant response to the request on `thread`, pushed by this VTA. */
  push(site: string, thread: string, nowMs: number): Doc {
    const response = this.#sign({
      id: `urn:uuid:${randomUUID()}`,
      type: `${URI.request}#response`,
      issuer: this.did,
      recipient: site,
      threadId: thread,
      issuedAt: iso(nowMs),
      payload: {
        accessToken: TOKEN,
        grant: {
          grantId: GRANT_ID,
          subject: { id: "hcp-sub-demo-alex" },
          authorizingPrincipal: { id: "hcp-sub-demo-alex" },
          client: { id: site, name: "Test site", operator: { id: "app.example.com", name: "Test operator" } },
          access: [{ type: "https://hcp.example/spec/authorization/context-access", actions: ["read"], categories: REQUEST.categories, purposes: [{ code: PURPOSE, description: PURPOSE }] }],
          grantType: "temporary",
          issuedAt: iso(nowMs),
          expiresAt: iso(nowMs + 4 * 3600_000),
          status: "active",
        },
        tokenExpiresAt: iso(nowMs + 4 * 3600_000),
      },
    });
    return this.#sign({ id: `urn:uuid:${randomUUID()}`, type: URI.issued, issuer: this.did, recipient: site, threadId: `urn:uuid:${randomUUID()}`, issuedAt: iso(nowMs), payload: { response } });
  }

  revocation(site: string, nowMs: number): Doc {
    const id = `urn:uuid:${randomUUID()}`;
    return this.#sign({ id, type: URI.revoked, issuer: this.did, recipient: site, threadId: id, issuedAt: iso(nowMs), payload: { noticeId: `urn:uuid:${randomUUID()}`, grantId: GRANT_ID, revokedAt: iso(nowMs) } });
  }
}

export interface OfferRig {
  offer: OpenOffer;
  clock: VirtualClock;
  wire: RecordingWire;
  docs: DocsMap;
  inbox: HandInbox;
  site: SiteIdentity | undefined;
  /** The legs the site was asked to open, in order. */
  connected: { vtaDid: string; leg: string; mediator: string }[];
  /** Make `vta` reachable with `document` (and the mediator's own document). */
  reachable(vta: OpenVta | string, document: unknown): void;
  fetch(vta: OpenVta, opts?: Parameters<OpenVta["fetch"]>[3]): Doc;
  /** The request thread the site handed over on, read from what it sent. */
  handedThread(): string;
  push(vta: OpenVta): Doc;
}

export async function createOfferRig(opts: { lifetimeSeconds?: number; clock?: VirtualClock; override?: Partial<OpenOfferOptions> } = {}): Promise<OfferRig> {
  const clock = opts.clock ?? new VirtualClock(START_MS);
  const wire = new RecordingWire();
  const docs = new DocsMap();
  const inbox = new HandInbox();
  const connected: OfferRig["connected"] = [];
  let site: SiteIdentity | undefined;
  const offer = await startOpenOffer({
    request: REQUEST,
    mediator: SITE_MEDIATOR,
    clock,
    lifetimeSeconds: opts.lifetimeSeconds ?? 600,
    openInbox: (s) => {
      site = s;
      return inbox;
    },
    resolveDid: (d) => docs.resolve(d),
    connect: (t) => {
      connected.push({ vtaDid: t.vtaDid, leg: t.leg, mediator: t.mediator });
      return wire;
    },
    ...opts.override,
  });
  const rig: OfferRig = {
    offer,
    clock,
    wire,
    docs,
    inbox,
    site,
    connected,
    reachable(vta, document) {
      docs.put(typeof vta === "string" ? vta : vta.did, document);
      docs.put(VTA_MEDIATOR, { service: [{ type: "DIDCommMessaging", serviceEndpoint: "wss://mediator.example.org/ws" }] });
    },
    fetch: (vta, o) => vta.fetch(offer.siteDid, offer.code.requestId, clock.now(), o),
    handedThread() {
      const answer = wire.sent.find((d) => d.type === `${URI.fetchRequest}#response`);
      const thread = (answer?.payload as { request?: { threadId?: string } } | undefined)?.request?.threadId;
      if (!thread) throw new Error("no hand-over was sent");
      return thread;
    },
    push: (vta) => vta.push(offer.siteDid, rig.handedThread(), clock.now()),
  };
  return rig;
}
