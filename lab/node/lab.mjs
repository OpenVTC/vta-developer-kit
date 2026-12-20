// Shared pieces of the lab driver: the stack's addresses, the real kit client over DIDComm through the real mediator, and
// the stand-in wallet (the VTA's admin did:key, which is also its HCP management client) that decides, elects, revokes.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { signerFromPrivateKey, signTrustTask } from "@openvtc/trust-tasks-proof";
import { connectVtaViaMediator } from "@openvtc/vti-didcomm-js";
import { HcpKitClient, createIdentity, didcommConnector, DidcommWire, DIDCOMM_ENVELOPE, linkOf } from "@vta-developer-kit/hcp";

export const LAB_DIR = process.env.LAB_DIR ?? "/var/tmp/dev-hcplab-2026-12-20";
export const VTA_HOST = process.env.VTA_HOST ?? "vta.hcplab.test";
export const MEDIATOR_HOST = process.env.MEDIATOR_HOST ?? "mediator.hcplab.test";
export const FRONT_PORT = process.env.FRONT_PORT ?? "18443";
export const NET_POLICY = { allowPrivate: true }; // the lab names are not public: see FINDINGS F-L2 for what is needed

export function stack() {
  const log = readFileSync(`${LAB_DIR}/${VTA_HOST}.did.jsonl`, "utf8").trim().split("\n");
  const vtaDid = JSON.parse(log[0]).state.id;
  const admin = JSON.parse(readFileSync(`${LAB_DIR}/admin.json`, "utf8"));
  return { vtaDid, mediatorDid: readFileSync(`${LAB_DIR}/mediator.did`, "utf8").trim(), adminSeed: Buffer.from(admin.seedHex, "hex"), adminDid: admin.did };
}

/** The did:webvh log of `did`'s host, as the document (the lab fetches it through the front; it does not verify the log). */
export async function resolveDid(did) {
  if (did.startsWith("did:webvh:")) {
    const host = decodeURIComponent(did.split(":")[3]);
    const res = await fetch(`https://${host}/.well-known/did.jsonl`);
    if (!res.ok) throw new Error(`did log ${res.status}`);
    const lines = (await res.text()).trim().split("\n");
    return JSON.parse(lines[lines.length - 1]).state;
  }
  throw new Error("lab resolver: unsupported DID method");
}

export function newClient(opts = {}) {
  const identity = opts.identity ?? createIdentity();
  const client = new HcpKitClient({
    identity,
    resolveDid,
    legs: ["didcomm"],
    connect: didcommConnector({ identity, netPolicy: NET_POLICY }),
    ...(opts.records ? { records: opts.records } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  return client;
}

/** The stand-in wallet: the admin did:key over DIDComm to the VTA, through the mediator. */
export class Wallet {
  static async open() {
    const s = stack();
    const identity = createIdentity(s.adminSeed);
    if (identity.did !== s.adminDid) throw new Error("admin identity mismatch");
    const mc = await connectVtaViaMediator({
      vtaDid: s.vtaDid, mediatorDid: s.mediatorDid, clientDid: identity.did,
      clientX25519Private: identity.decryptionKey, clientX25519Public: undefined ?? (await import("@noble/curves/ed25519.js")).x25519.getPublicKey(identity.decryptionKey),
      netPolicy: NET_POLICY,
    });
    const w = new Wallet(s, identity, mc);
    return w;
  }
  constructor(s, identity, mc) {
    this.s = s; this.identity = identity; this.mc = mc; this.inbox = []; this.waiters = [];
    mc.session.onMessage = async (message, _thid, sender) => {
      if (sender.did !== s.vtaDid) return;
      this.inbox.push(message);
      for (const w of this.waiters.splice(0)) w();
    };
  }
  get did() { return this.identity.did; }
  /** A signed Trust Task to the VTA and its reply document. `purpose` is the proof purpose. */
  async task(type, payload, purpose = "authentication") {
    const unsigned = { id: `urn:uuid:${randomUUID()}`, type, issuer: this.did, recipient: this.s.vtaDid, issuedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), payload };
    const doc = signTrustTask(unsigned, this.identity.signer, { proofPurpose: purpose });
    const reply = await this.mc.sendAndWait(DIDCOMM_ENVELOPE, doc, 30_000);
    return reply.body ?? reply;
  }
  /** The next pushed message whose body (or body.type) satisfies `pred`, waiting up to `seconds`. */
  async next(pred, seconds = 30) {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      const left = end - Date.now();
      if (left <= 0) return undefined;
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, Math.min(left, 1000)); });
    }
  }
  close() { this.mc.close(); }
}
