/**
 * The two wires, with a `FakeVta` on the other end and the real crypto between: TSP frames are sealed and opened with
 * `@openvtc/trust-tasks-tsp`; DIDComm messages are authcrypt-packed and unpacked with `@openvtc/vti-didcomm-js`. Only the
 * mediator hop is missing (a carrier here is a function call).
 */
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { publicKeyFromDidKey } from "@openvtc/trust-tasks-proof";
import { advertisedSender, packTrustTask, unpackTrustTask } from "@openvtc/trust-tasks-tsp";
import { jwk, pack, unpack } from "@openvtc/vti-didcomm-js";

import type { ClientIdentity } from "../client.js";
import { DIDCOMM_ENVELOPE, DidcommWire, TspWire, WireError, type DidcommLink, type Doc, type TspCarrier } from "../wire.js";
import type { FakeVta } from "./fakeVta.js";

function clientKeys(clientDid: string): { sig: Uint8Array; enc: Uint8Array } {
  const key = publicKeyFromDidKey(clientDid);
  if (!key) throw new Error("the client is not a did:key");
  return { sig: key.bytes, enc: ed25519.utils.toMontgomery(key.bytes) };
}

export function tspLoopback(vta: FakeVta, identity: ClientIdentity): TspWire {
  const frameHandlers = new Set<(frame: Uint8Array) => Promise<void> | void>();
  const toVta = async (frame: Uint8Array): Promise<Doc> => {
    const from = advertisedSender(frame);
    if (!from) throw new WireError();
    const keys = clientKeys(from);
    const unpacked = await unpackTrustTask(frame, { recipientVid: vta.did, keys: { receiverDecryptionKey: vta.decryptionKey, senderSigningKey: keys.sig } });
    return unpacked.document as unknown as Doc;
  };
  const sealForClient = (doc: Doc): Promise<Uint8Array> =>
    packTrustTask(doc as unknown as Record<string, unknown>, {
      senderVid: vta.did,
      receiverVid: identity.did,
      keys: { senderSigningKey: vta.signingKey, receiverEncryptionKey: clientKeys(identity.did).enc },
    });
  const carrier: TspCarrier = {
    async request(frame) {
      if (!vta.reachable) throw new WireError();
      return sealForClient(await vta.handle(await toVta(frame)));
    },
    async send(frame) {
      if (!vta.reachable) throw new WireError();
      vta.acks.push(await toVta(frame));
    },
    onFrame(handler) {
      frameHandlers.add(handler);
      return () => frameHandlers.delete(handler);
    },
    close() {},
  };
  vta.pusher = async (doc) => {
    const frame = await sealForClient(doc);
    for (const h of [...frameHandlers]) await h(frame);
  };
  return new TspWire(
    { vid: identity.did, signingKey: identity.signingKey, decryptionKey: identity.decryptionKey },
    { vid: vta.did, signingPublicKey: vta.sigPub, encryptionPublicKey: vta.encPub },
    carrier,
  );
}

export function didcommLoopback(vta: FakeVta, identity: ClientIdentity): DidcommWire {
  const clientEnc = x25519.getPublicKey(identity.decryptionKey);
  const clientKid = `${identity.did}#key-agreement`;
  const vtaKid = `${vta.did}#key-agreement`;
  const pushHandlers = new Set<(message: { body?: unknown }) => Promise<void> | void>();
  const vtaPrivate = jwk.privateJwk("X25519", vta.decryptionKey, vta.encPub);
  const clientPrivate = jwk.privateJwk("X25519", identity.decryptionKey, clientEnc);

  const vtaPack = (message: object): Promise<string> =>
    pack({ message, sender: { kid: vtaKid, privateJwk: vtaPrivate }, recipient: { kid: clientKid, publicJwk: jwk.publicJwk("X25519", clientEnc) } });
  const vtaMessage = (thid: string | undefined, body: unknown) => ({
    id: `urn:uuid:${crypto.randomUUID()}`,
    typ: "application/didcomm-plain+json",
    type: DIDCOMM_ENVELOPE,
    from: vta.did,
    to: [identity.did],
    created_time: Math.floor(Date.now() / 1000),
    ...(thid ? { thid } : {}),
    body,
  });
  const openAtVta = async (jwe: string): Promise<{ id: string; body: Doc }> => {
    const out = await unpack(jwe, { kid: vtaKid, privateJwk: vtaPrivate }, { publicJwk: jwk.publicJwk("X25519", clientEnc) });
    return out.message as { id: string; body: Doc };
  };

  const link: DidcommLink = {
    async sendAndWait(type, body) {
      if (!vta.reachable) throw new WireError();
      const inner = { id: `urn:uuid:${crypto.randomUUID()}`, typ: "application/didcomm-plain+json", type, from: identity.did, to: [vta.did], created_time: Math.floor(Date.now() / 1000), body };
      const jwe = await pack({ message: inner, sender: { kid: clientKid, privateJwk: clientPrivate }, recipient: { kid: vtaKid, publicJwk: jwk.publicJwk("X25519", vta.encPub) } });
      const received = await openAtVta(jwe);
      const reply = await vta.handle(received.body);
      const back = await unpack(await vtaPack(vtaMessage(inner.id, reply)), { kid: clientKid, privateJwk: clientPrivate }, { publicJwk: jwk.publicJwk("X25519", vta.encPub) });
      return back.message as { body?: unknown };
    },
    onPush(handler) {
      pushHandlers.add(handler);
      return () => pushHandlers.delete(handler);
    },
    close() {},
  };
  vta.pusher = async (doc) => {
    const back = await unpack(await vtaPack(vtaMessage(undefined, doc)), { kid: clientKid, privateJwk: clientPrivate }, { publicJwk: jwk.publicJwk("X25519", vta.encPub) });
    for (const h of [...pushHandlers]) await h(back.message as { body?: unknown });
  };
  return new DidcommWire(link);
}
