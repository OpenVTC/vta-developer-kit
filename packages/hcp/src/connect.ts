/**
 * The connect scan (design note §3.3): the site starts knowing no VTA.
 *
 * 1. The client mints a request id (a lower-case v4 UUID) and a `did:peer` on the site's mediator for the answer; its
 *    own `did:key` (the grant client) is the client identity.
 * 2. The site shows a trigger link (flow `vta-ask` 0.1) naming the `did:peer`, the id, an expiry at most 10 minutes
 *    ahead, a label, `_c=site` and `_agent`.
 * 3. The wallet asks the person; the VTA answers the `did:peer` with the signed Trust Task `hcp/grants/vta-answer/0.1`
 *    (spec branch `spec/vta-answer-task`), or, until that is published, Keyring's private `{ id, vtaDid, decision }`.
 * 4. The client sends `hcp/grants/request` on thread `urn:uuid:<id>`; the site shows the match number.
 *
 * An answer is acted on only if it is for an unexpired code of this scan, names the code's id, and (signed form) proves
 * itself; the first one that passes is taken and the rest ignored; and the VTA DID and every host its document names
 * meet the host rules (VTI-LNK-060) before either is contacted. An answer that fails any check is ignored without a
 * reply and does not use up the code. Nothing from a code or an answer is put in an error or a log (VTI-LNK-073).
 */
import { randomBytes, randomUUID } from "node:crypto";

import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { toMultibase } from "@openvtc/trust-tasks-proof";
import {
  HcpError,
  VTA_ASK_MAX_LIFETIME_SECONDS,
  matchNumber,
  readVtaAskLink,
  type AccessRequest,
  type ConnectionInfo,
} from "@vta-developer-kit/interface";

import type { HcpKitClient } from "./client.js";
import { didMeetsHostRules } from "./hostRules.js";
import { verifyProof } from "./proof.js";
import type { Doc } from "./wire.js";

const PREFIX = "https://link.trustoverip.org/t#";
const ASK_TYPE = "/vti/flow/vta-ask/0.1";
/** The signed answer's Type URI (spec branch `spec/vta-answer-task`, `hcp/grants/vta-answer` 0.1). */
export const VTA_ANSWER_TYPE_URI = "https://trusttasks.org/spec/hcp/grants/vta-answer/0.1";
/** Keyring's private answer type, until the signed task is published. */
export const LEGACY_ANSWER_TYPE = "keyring/hcp/vta-answer/1.0";
const SKEW_MS = 60_000;

/** The keys of the site's `did:peer`, for the inbox that listens on it. Private keys never leave the process. */
export interface SiteIdentity {
  did: string;
  authentication: { privateKey: Uint8Array; publicKey: Uint8Array };
  keyAgreement: { privateKey: Uint8Array; publicKey: Uint8Array };
  mediator: string;
}

/** A message the site's inbox received: the DIDComm message type and its body, as unpacked. */
export interface InboundAnswer {
  type: string;
  body: unknown;
}

/** Listens at the site's `did:peer` through its mediator. The host supplies one (a mediator session); a test supplies a stub. */
export interface AnswerInbox {
  onAnswer(handler: (answer: InboundAnswer) => void): () => void;
  close(): void;
}

/** `did:peer:2` with an authentication key, a key agreement key and a DIDComm service on the mediator. */
export function mintSiteIdentity(mediator: string): SiteIdentity {
  const authPriv = randomBytes(32);
  const authPub = ed25519.getPublicKey(authPriv);
  const encPriv = randomBytes(32);
  const encPub = x25519.getPublicKey(encPriv);
  const key = (codec: number[], pub: Uint8Array): string => toMultibase(new Uint8Array([...codec, ...pub]));
  const E = key([0xec, 0x01], encPub);
  const V = key([0xed, 0x01], authPub);
  // The code carries the DID in a link whose reader accepts `[A-Za-z0-9._:%=-]`: a service block with an `_` in its
  // base64url form is spelled another way (the members are order-insensitive) until it has none.
  const variants = [
    { t: "dm", s: mediator, a: ["didcomm/v2"] },
    { s: mediator, t: "dm", a: ["didcomm/v2"] },
    { t: "dm", s: mediator },
    { s: mediator, t: "dm" },
    { t: "dm", s: mediator, a: ["didcomm/v2"], r: [] },
    { t: "dm", s: mediator, r: [] },
  ];
  let S = "";
  for (const v of variants) {
    S = Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
    if (!S.includes("_")) break;
  }
  if (S.includes("_")) throw new HcpError("malformed-request");
  return {
    did: `did:peer:2.Ez${E.slice(1)}.Vz${V.slice(1)}.S${S}`,
    authentication: { privateKey: authPriv, publicKey: authPub },
    keyAgreement: { privateKey: encPriv, publicKey: encPub },
    mediator,
  };
}

/** The trigger link the site shows (`vta-ask` 0.1, relative `_type`, ASCII only, percent-encoded values). */
export function writeVtaAskLink(link: { from: string; id: string; exp: number; label?: string; site?: boolean; agent?: string }): string {
  const enc = encodeURIComponent;
  const parts = [`_from=${enc(link.from)}`, `_id=${enc(link.id)}`, `_exp=${link.exp}`];
  if (link.label) parts.push(`_label=${enc(link.label)}`);
  parts.push(`_type=${enc(ASK_TYPE)}`);
  if (link.site) parts.push("_c=site");
  if (link.agent) parts.push(`_agent=${enc(link.agent)}`);
  return PREFIX + parts.join("&");
}

/** A request id: 16 random bytes as a lower-case v4 UUID, which the wallet's reader accepts. */
export function newRequestId(): string {
  return randomUUID();
}

export interface ConnectScanOptions {
  /** What to ask for. The target is the VTA that answers. */
  request: Omit<AccessRequest, "target">;
  /** The site's mediator (a DID): the `did:peer` is minted on it. */
  mediator: string;
  /** Opens the inbox for the minted `did:peer`. */
  openInbox(site: SiteIdentity): AnswerInbox | Promise<AnswerInbox>;
  /** Also take Keyring's unsigned `{ id, vtaDid, decision }` answer. Default true until the signed task is published. */
  acceptLegacyAnswer?: boolean;
  /** How long the code lives, at most 600. Default 600. */
  lifetimeSeconds?: number;
}

export type ScanState = "waiting" | "answered" | "declined" | "expired" | "cancelled";

export class ConnectScan {
  readonly #client: HcpKitClient;
  readonly #site: SiteIdentity;
  readonly #id: string;
  readonly #exp: number;
  readonly #inbox: AnswerInbox;
  readonly #opts: ConnectScanOptions;
  readonly #label: string;
  #state: ScanState = "waiting";
  #connection: ConnectionInfo | undefined;
  readonly #waiters: { resolve: (c: ConnectionInfo) => void; reject: (e: unknown) => void }[] = [];
  #off: (() => void) | undefined;
  #cancelTimer: (() => void) | undefined;
  #busy = false;

  /** @internal use `startConnectScan`. */
  constructor(client: HcpKitClient, site: SiteIdentity, id: string, exp: number, inbox: AnswerInbox, opts: ConnectScanOptions, label: string) {
    this.#client = client;
    this.#site = site;
    this.#id = id;
    this.#exp = exp;
    this.#inbox = inbox;
    this.#opts = opts;
    this.#label = label;
    this.#off = inbox.onAnswer((a) => void this.#onAnswer(a));
    const ms = exp * 1000 - client.now();
    this.#cancelTimer = client.after(ms, () => this.#finish("expired", new HcpError("expired")));
  }

  /** The trigger link to show as a code. */
  get link(): string {
    return writeVtaAskLink({ from: this.#site.did, id: this.#id, exp: this.#exp, label: this.#label, site: true, agent: this.#client.identity.did });
  }
  /** The thread the request goes on. */
  get threadId(): string {
    return `urn:uuid:${this.#id}`;
  }
  /** The four digits the site shows once the request is sent: Keyring's convention (spec/interface.md, "The match number"). */
  get number(): string {
    return matchNumber(this.threadId, this.#client.identity.did);
  }
  get state(): ScanState {
    return this.#state;
  }
  /** The pending connection, once an acceptable answer has arrived. */
  get connection(): ConnectionInfo | undefined {
    return this.#connection;
  }

  /** Resolves with the pending connection when an acceptable answer arrives; fails `expired`, or `declined` on a "no". */
  answered(): Promise<ConnectionInfo> {
    if (this.#connection) return Promise.resolve(this.#connection);
    if (this.#state === "expired") return Promise.reject(new HcpError("expired"));
    if (this.#state === "declined") return Promise.reject(new HcpError("declined"));
    if (this.#state === "cancelled") return Promise.reject(new HcpError("not-connected", { reason: "denied" }));
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  cancel(): void {
    this.#finish("cancelled", new HcpError("not-connected", { reason: "denied" }));
  }

  #finish(state: ScanState, error?: unknown): void {
    if (this.#state !== "waiting" && this.#state !== "answered") return;
    if (this.#state === "answered" && state === "expired") return; // the request is out; the hold has its own lifetime
    this.#state = state;
    this.#cancelTimer?.();
    this.#off?.();
    this.#inbox.close();
    if (error !== undefined) for (const w of this.#waiters.splice(0)) w.reject(error);
  }

  async #onAnswer(answer: InboundAnswer): Promise<void> {
    if (this.#state !== "waiting" || this.#busy) return; // the first answer is taken and the rest ignored
    if (this.#client.now() >= this.#exp * 1000) return void this.#finish("expired", new HcpError("expired"));
    this.#busy = true;
    try {
      const vtaDid = await this.#check(answer);
      if (vtaDid === undefined) return; // ignored: not for this code, not proven, or a host that breaks the rules
      if (vtaDid === "declined") return void this.#finish("declined", new HcpError("declined"));
      // The code is used up only by an answer that passed every check.
      this.#state = "answered";
      this.#cancelTimer?.();
      this.#off?.();
      this.#inbox.close();
      try {
        const connection = await this.#client.requestAccessOn({ ...this.#opts.request, target: { vta: vtaDid } }, this.threadId);
        this.#connection = connection;
        for (const w of this.#waiters.splice(0)) w.resolve(connection);
      } catch (e) {
        this.#state = "cancelled";
        for (const w of this.#waiters.splice(0)) w.reject(e);
      }
    } finally {
      this.#busy = false;
    }
  }

  /** The VTA DID to ask, "declined", or undefined when the answer is to be ignored. */
  async #check(answer: InboundAnswer): Promise<string | undefined> {
    const body = answer.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") return undefined;
    if (body["type"] === VTA_ANSWER_TYPE_URI) return this.#checkSigned(body as unknown as Doc);
    if (answer.type.endsWith(LEGACY_ANSWER_TYPE) && (this.#opts.acceptLegacyAnswer ?? true)) return this.#checkLegacy(body);
    return undefined;
  }

  async #checkLegacy(body: Record<string, unknown>): Promise<string | undefined> {
    if (body["id"] !== this.#id) return undefined;
    if (body["decision"] === "no") return "declined";
    if (body["decision"] !== "yes" || typeof body["vtaDid"] !== "string") return undefined;
    return (await this.#contactable(body["vtaDid"])) ? body["vtaDid"] : undefined;
  }

  async #checkSigned(doc: Doc): Promise<string | undefined> {
    const issuer = doc.issuer;
    if (typeof issuer !== "string" || doc.recipient !== this.#site.did || doc.proof === undefined) return undefined;
    if ((doc.payload as { requestId?: unknown } | undefined)?.requestId !== this.#id) return undefined;
    const now = this.#client.now();
    const issuedAt = typeof doc.issuedAt === "string" ? Date.parse(doc.issuedAt) : NaN;
    if (!Number.isFinite(issuedAt) || issuedAt > now + SKEW_MS) return undefined;
    if (typeof doc.expiresAt === "string" && Date.parse(doc.expiresAt) + SKEW_MS < now) return undefined;
    // The issuer's DID host is checked before its document is fetched to verify the proof.
    if (!didMeetsHostRules(issuer)) return undefined;
    const ok = await verifyProof(doc, issuer, (d) => this.#client.resolveDid(d), () => this.#client.now());
    if (!ok) return undefined;
    return (await this.#contactable(issuer)) ? issuer : undefined;
  }

  async #contactable(vtaDid: string): Promise<boolean> {
    try {
      await this.#client.checkContactable(vtaDid);
      return true;
    } catch {
      return false;
    }
  }
}

/** Mint the code, open the inbox and start waiting for the wallet's answer. */
export async function startConnectScan(client: HcpKitClient, options: ConnectScanOptions): Promise<ConnectScan> {
  const request = options.request;
  if (!request || typeof request.label !== "string" || request.label.trim() === "") throw new HcpError("malformed-request");
  if (request.grantType !== undefined && request.grantType !== "temporary") throw new HcpError(request.grantType === "persistent" ? "not-supported" : "malformed-request");
  const lifetime = Math.min(options.lifetimeSeconds ?? VTA_ASK_MAX_LIFETIME_SECONDS, VTA_ASK_MAX_LIFETIME_SECONDS);
  const site = mintSiteIdentity(options.mediator);
  const id = newRequestId();
  const exp = Math.floor(client.now() / 1000) + lifetime;
  const scan = new ConnectScan(client, site, id, exp, await options.openInbox(site), options, request.label);
  // The code the wallet will read must be one the wallet's reader accepts.
  const read = readVtaAskLink(scan.link, Math.floor(client.now() / 1000));
  if (!read.ok) {
    scan.cancel();
    throw new HcpError("malformed-request");
  }
  return scan;
}
