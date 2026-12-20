// What F-L5 said the library lacks, written for the lab: a site that lives at a did:peer on the mediator.
//  - SiteSession: logs in to the mediator AS the did:peer, holds one live socket, and hands out
//      * an AnswerInbox (connect scan) and an OfferInbox (one scan) over DIDComm and TSP frames,
//      * a DidcommLink and a TspCarrier for the wire back to a VTA (the site's socket is the only one the DID may have).
//  - sendDidcomm(): the stand-in wallet's message to a did:peer through the mediator.
import { randomUUID } from "node:crypto";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { authenticateToMediator, MediatorSession, buildForward, pack, jwk, resolveX25519KeyAgreementKey, resolveX25519KeyAgreement } from "@openvtc/vti-didcomm-js";
import { pack as tspPack, packRouted, packInvite, packAccept, unpack as tspUnpack } from "@openvtc/vti-tsp-js";
import { advertisedSender, unpackTrustTask } from "@openvtc/trust-tasks-tsp";
import { DIDCOMM_ENVELOPE, TspWire } from "@vta-developer-kit/hcp";
import { NET_POLICY, resolveDid } from "./lab.mjs";

/** The multibase key of verification method `id` (or the first with this prefix) in `doc`. */
function keyOf(doc, kind) {
  const want = kind === "ed25519" ? [0xed, 0x01] : [0xec, 0x01];
  for (const vm of doc.verificationMethod ?? []) {
    const mb = vm.publicKeyMultibase;
    if (typeof mb !== "string" || mb[0] !== "z") continue;
    const raw = base58.decode(mb.slice(1));
    if (raw[0] === want[0] && raw[1] === want[1]) return raw.slice(2);
  }
  throw new Error(`no ${kind} key in ${doc.id}`);
}
export async function tspEndpoint(did) {
  const doc = await resolveDid(did);
  return { vid: did, signingPublicKey: keyOf(doc, "ed25519"), encryptionPublicKey: keyOf(doc, "x25519") };
}

/** A site did:peer:2 with the kit's minted keys; `tsp` adds a TSPTransport service naming the mediator. */
export function withTspService(site, mediatorDid) {
  const S = Buffer.from(JSON.stringify({ t: "TSPTransport", s: mediatorDid }), "utf8").toString("base64url");
  if (S.includes("_")) throw new Error("TSP service block has an underscore");
  return { ...site, did: `${site.did}.S${S}` };
}

export class SiteSession {
  static async open(site, mediatorDid) {
    const pub = site.keyAgreement.publicKey, priv = site.keyAgreement.privateKey;
    const kid = `${site.did}#key-1`; // did:peer:2 numbers keys in order: E (key agreement) first, V second
    const auth = await authenticateToMediator({ mediatorDid, clientDid: site.did, clientX25519Private: priv, clientX25519Public: pub, clientKid: kid, netPolicy: NET_POLICY });
    const s = new SiteSession(site, mediatorDid, kid);
    s.session = new MediatorSession({
      mediator: auth.mediator, mediatorJwt: auth.accessToken, client: { did: site.did, kid, privateKey: priv, publicKey: pub },
      senderKeys: new Map(),
      resolveSender: async (did, skid) => { const { kid: k, x25519Pub } = await resolveX25519KeyAgreementKey(did, skid, { netPolicy: NET_POLICY }); return { kid: k, publicJwk: jwk.publicJwk("X25519", x25519Pub) }; },
      onMessage: (m, thid, sender) => s.#message(m, thid, sender),
      onTspFrame: (bytes) => s.#frame(bytes),
      netPolicy: NET_POLICY,
    });
    await s.session.connect();
    s.mediatorTsp = await tspEndpoint(mediatorDid).catch(() => undefined);
    return s;
  }
  constructor(site, mediatorDid, kid) {
    this.site = site; this.mediatorDid = mediatorDid; this.kid = kid; this.log = [];
    this.thids = new Map(); this.msgHandlers = new Set(); this.frameHandlers = new Set(); this.peers = new Map();
  }
  note(l) { this.log.push(l); }
  async #message(message, thid, sender) {
    this.note(`didcomm in: ${message.type} from ${sender.did.slice(0, 30)}`);
    for (const h of [...this.msgHandlers]) await h(message, thid, sender);
  }
  async #frame(bytes) {
    let from;
    try { from = advertisedSender(bytes); } catch { this.note("tsp frame with no readable sender"); return; }
    this.note(`tsp frame in from ${String(from).slice(0, 30)}`);
    const peer = await this.#peer(from);
    // a relationship invite from the VTA: accept it (the Q2 path)
    try {
      const m = await tspUnpack(bytes, { receiverDecryptionKey: this.site.keyAgreement.privateKey, senderSigningKey: peer.signingPublicKey });
      if (m.control?.controlType === "invite") {
        this.note("tsp: relationship INVITE from the VTA to the did:peer; replying accept");
        this.invited = true;
        const acc = await packAccept(m.threadDigest ?? m.control.digest, this.site.did, from, this.#keys(peer));
        await this.#sendRouted(acc.bytes, from);
        return;
      }
      if (m.control) { this.note(`tsp control ${m.control.controlType}`); }
    } catch (e) { this.note(`tsp unpack: ${e.message}`); }
    for (const h of [...this.frameHandlers]) await h(bytes, from, peer);
  }
  async #peer(vid) {
    if (!this.peers.has(vid)) this.peers.set(vid, await tspEndpoint(vid));
    return this.peers.get(vid);
  }
  #keys(peer) { return { senderSigningKey: this.site.authentication.privateKey, receiverEncryptionKey: peer.encryptionPublicKey }; }
  async #sendRouted(inner, peerVid) {
    const med = this.mediatorTsp ?? (this.mediatorTsp = await tspEndpoint(this.mediatorDid));
    const r = await packRouted(inner, [peerVid], this.site.did, med.vid, { senderSigningKey: this.site.authentication.privateKey, receiverEncryptionKey: med.encryptionPublicKey });
    this.session.sendBinary(r.bytes);
  }
  /** Open the relationship with `vtaDid` over TSP (the site sends the invite) and wait for the accept. */
  async relate(vtaDid, timeoutMs = 20000) {
    const peer = await this.#peer(vtaDid);
    const med = this.mediatorTsp ?? (this.mediatorTsp = await tspEndpoint(this.mediatorDid));
    const inv = await packInvite(this.site.did, vtaDid, this.#keys(peer), { route: [med.vid, this.site.did] });
    const got = new Promise((res, rej) => {
      const t = setTimeout(() => { this.frameHandlers.delete(h); rej(new Error("no accept in time")); }, timeoutMs);
      const h = async (b, from) => { try { const m = await tspUnpack(b, { receiverDecryptionKey: this.site.keyAgreement.privateKey, senderSigningKey: peer.signingPublicKey }); if (m.control?.controlType === "accept") { clearTimeout(t); this.frameHandlers.delete(h); res(m); } } catch {} };
      this.frameHandlers.add(h);
    });
    await this.#sendRouted(inv.bytes, vtaDid);
    return got;
  }
  // ── the kit's host interfaces ──
  answerInbox() {
    return { onAnswer: (h) => { const f = (m) => { if (m.type) h({ type: m.type, body: m.body }); }; this.msgHandlers.add(f); return () => this.msgHandlers.delete(f); }, close: () => this.close() };
  }
  offerInbox() {
    return {
      onDocument: (h) => {
        const fm = (m, thid) => { const b = m.body; if (b && typeof b.type === "string") { this.thids.set(b.threadId ?? b.id, thid ?? m.id); h(b); } };
        const ff = async (bytes, from, peer) => { try { const u = await unpackTrustTask(bytes, { recipientVid: this.site.did, keys: { receiverDecryptionKey: this.site.keyAgreement.privateKey, senderSigningKey: peer.signingPublicKey } }); this.note("tsp document: " + u.document.type); h(u.document); } catch (e) { this.note(`tsp doc not read: ${e.message}`); } };
        this.msgHandlers.add(fm); this.frameHandlers.add(ff);
        return () => { this.msgHandlers.delete(fm); this.frameHandlers.delete(ff); };
      },
      close: () => {},
    };
  }
  /** A wire to `vtaDid` on `leg`, on this session's socket. */
  async wire(vtaDid, leg) {
    if (leg === "tsp") {
      const peer = await this.#peer(vtaDid);
      const self = this;
      const carrier = {
        request: async (frame) => { const w = new Promise((res, rej) => { const t = setTimeout(() => { self.frameHandlers.delete(h); rej(new Error("no tsp reply")); }, 30000); const h = async (b, from) => { if (from !== vtaDid) return; clearTimeout(t); self.frameHandlers.delete(h); res(b); }; self.frameHandlers.add(h); }); await self.#sendRouted(frame, vtaDid); return w; },
        send: async (frame) => self.#sendRouted(frame, vtaDid),
        onFrame: (h) => { const f = (b, from) => (from === vtaDid ? h(b) : undefined); self.frameHandlers.add(f); return () => self.frameHandlers.delete(f); },
        close: () => {},
      };
      return new TspWire({ vid: this.site.did, signingKey: this.site.authentication.privateKey, decryptionKey: this.site.keyAgreement.privateKey }, peer, carrier);
    }
    const vta = await resolveX25519KeyAgreement(vtaDid, { netPolicy: NET_POLICY });
    const link = {
      sendAndWait: async (type, body, timeoutMs = 30000) => {
        // a reply (a "#response" document) answers the VTA's request: it goes on that request's DIDComm thread and nothing waits for it
        if (typeof body?.type === "string" && body.type.endsWith("#response")) {
          this.note(`didcomm out: reply ${body.type.slice(-40)} thid=${this.thids.get(body.threadId) ?? body.threadId}`);
          await sendDidcomm(this, { type, body, toDid: vtaDid, toKid: vta.kid, toPub: vta.x25519Pub, thid: this.thids.get(body.threadId) ?? body.threadId });
          return { body: {} };
        }
        const id = `urn:uuid:${randomUUID()}`;
        const w = this.session.waitFor(id, timeoutMs, { from: vtaDid });
        w.catch(() => {});
        try {
          await sendDidcomm(this, { id, type, body, toDid: vtaDid, toKid: vta.kid, toPub: vta.x25519Pub });
          const r = (await w).message;
          this.note(`didcomm request ${String(body?.type).slice(-30)} answered: ${String(r?.body?.type).slice(-40)}`);
          return r;
        } catch (e) { this.note(`didcomm request ${String(body?.type).slice(-30)} failed: ${e.message}`); throw e; }
      },
      onPush: (h) => { const f = async (m, _t, sender) => { if (sender.did === vtaDid) await h(m); }; this.msgHandlers.add(f); return () => this.msgHandlers.delete(f); },
      close: () => {},
    };
    const { DidcommWire } = await import("@vta-developer-kit/hcp");
    return new DidcommWire(link);
  }
  close() { try { this.session.close(); } catch {} }
}

/** authcrypt `body` to a DID's key-agreement key and forward it through the mediator, from the session's identity. */
export async function sendDidcomm(owner, { id = `urn:uuid:${randomUUID()}`, type, body, toDid, toKid, toPub, thid }) {
  const session = owner.session;
  const sender = { kid: session.client.kid, privateJwk: jwk.privateJwk("X25519", session.client.privateKey, session.client.publicKey) };
  const inner = { id, typ: "application/didcomm-plain+json", type, from: session.client.did, to: [toDid], created_time: Math.floor(Date.now() / 1000), body: body ?? {}, ...(thid ? { thid } : {}) };
  const innerJwe = await pack({ message: inner, sender, recipient: { kid: toKid, publicJwk: jwk.publicJwk("X25519", toPub) } });
  const forward = buildForward({ next: toDid, from: session.client.did, mediatorDid: owner.mediatorDid ?? session.mediator.did, innerJwe });
  const fwd = await pack({ message: forward, sender, recipient: { kid: session.mediator.kid, publicJwk: jwk.publicJwk("X25519", session.mediator.x25519Pub) } });
  session.send(fwd);
  return id;
}

/** The key-agreement key of a did:peer:2 (the first E part). */
export function peerKeyAgreement(did) {
  const E = did.slice("did:peer:2.".length).split(".").find((p) => p[0] === "E");
  const raw = base58.decode(E.slice(2));
  return { kid: `${did}#key-1`, pub: raw.slice(2) };
}
