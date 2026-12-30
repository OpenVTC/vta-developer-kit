// A site answers the VTA's request on the request's DIDComm thread. The VTA (leg B of a one scan) waits for the reply on
// the `thid` of the message it sent, not on the Trust Task's `threadId`. Found in the lab, against a real VTA
// (lab/FINDINGS.md, F-L8): without it the VTA times out after 30 s.
import assert from "node:assert/strict";
import test from "node:test";

import { x25519 } from "@noble/curves/ed25519.js";
import { buildForward, jwk, pack, unpack } from "@openvtc/vti-didcomm-js";

import { DIDCOMM_ENVELOPE, DidcommWire, createIdentity, didcommConnector, type DidcommLink, type Doc, type MediatorClientLike } from "../src/index.js";

const FETCH: Doc = { id: "urn:uuid:f1", type: "https://trusttasks.org/spec/hcp/grants/fetch-request/0.1", threadId: "urn:uuid:t1", payload: {} } as Doc;
const ANSWER: Doc = { id: "urn:uuid:a1", type: `${FETCH.type}#response`, threadId: "urn:uuid:t1", payload: {} } as Doc;

function recordingLink() {
  const calls: { how: string; type: string; body: unknown; thid?: string }[] = [];
  let push: ((m: { id?: string; thid?: string; body?: unknown }) => Promise<void> | void) | undefined;
  const link: DidcommLink = {
    async sendAndWait(type, body) {
      calls.push({ how: "sendAndWait", type, body });
      return { body: { type: "x#response", payload: {} } };
    },
    async reply(type, body, thid) {
      calls.push({ how: "reply", type, body, thid });
    },
    onPush(h) {
      push = h;
      return () => undefined;
    },
    close() {},
  };
  return { link, calls, deliver: (m: { id?: string; thid?: string; body?: unknown }) => push?.(m) };
}

test("a document the handler answers goes back on the DIDComm thread of the message that carried the request", async () => {
  const { link, calls, deliver } = recordingLink();
  const wire = new DidcommWire(link);
  wire.onInbound(async () => ANSWER);
  await deliver({ id: "m-1", body: FETCH });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.how, "reply");
  assert.equal(calls[0]?.thid, "m-1");
  assert.equal(calls[0]?.type, DIDCOMM_ENVELOPE);
});

test("a reply sent later with `send` uses the thread of the request it answers; a document that answers nothing is sent as before", async () => {
  const { link, calls, deliver } = recordingLink();
  const wire = new DidcommWire(link);
  wire.onInbound(async () => undefined);
  await deliver({ id: "m-2", thid: "m-2-thread", body: FETCH });
  await wire.send(ANSWER);
  assert.deepEqual(calls.map((c) => [c.how, c.thid]), [["reply", "m-2-thread"]]);
  await wire.send({ id: "urn:uuid:n1", type: "https://trusttasks.org/spec/hcp/grants/issued/0.1#response", threadId: "urn:uuid:other", payload: {} } as Doc);
  assert.equal(calls[1]?.how, "sendAndWait", "an answer to a thread never seen is a new message");
});

test("without a `reply` on the link the wire still answers (it falls back to the earlier behaviour)", async () => {
  const { link, calls, deliver } = recordingLink();
  delete (link as { reply?: unknown }).reply;
  const wire = new DidcommWire(link);
  wire.onInbound(async () => ANSWER);
  await deliver({ id: "m-3", body: FETCH });
  assert.equal(calls[0]?.how, "sendAndWait");
});

test("the connector's reply is an authcrypt message with `thid`, forwarded through the mediator", async () => {
  const identity = createIdentity(new Uint8Array(32).fill(0x31));
  const clientPub = x25519.getPublicKey(identity.decryptionKey);
  const vtaSecret = new Uint8Array(32).fill(0x41), vtaPub = x25519.getPublicKey(vtaSecret);
  const medSecret = new Uint8Array(32).fill(0x51), medPub = x25519.getPublicKey(medSecret);
  const sent: string[] = [];
  const stub = {
    vtaDid: "did:web:vta.example.com",
    mediatorDid: "did:web:m.example.com",
    vta: { kid: "did:web:vta.example.com#k", x25519Pub: vtaPub },
    client: { did: identity.did, kid: `${identity.did}#k`, privateKey: identity.decryptionKey, publicKey: clientPub },
    session: { mediator: { kid: "did:web:m.example.com#k", x25519Pub: medPub }, send: (j: string) => void sent.push(j) },
    async sendAndWait() {
      return {};
    },
    close() {},
  } as unknown as MediatorClientLike;
  const wire = await didcommConnector({ identity, connectImpl: async () => stub })({ vtaDid: "did:web:vta.example.com", leg: "didcomm", mediator: "did:web:m.example.com", document: {} });
  const link = (wire as unknown as { link: DidcommLink }).link;
  await link.reply?.(DIDCOMM_ENVELOPE, ANSWER, "m-4");
  assert.equal(sent.length, 1);
  const clientSender = { publicJwk: jwk.publicJwk("X25519", clientPub) };
  const fwd = (await unpack(sent[0] as string, { kid: "did:web:m.example.com#k", privateJwk: jwk.privateJwk("X25519", medSecret, medPub) }, clientSender)).message as { type: string; body: { next: string }; attachments: { data: { json: unknown } }[] };
  assert.equal(fwd.body.next, "did:web:vta.example.com");
  const innerJwe = fwd.attachments[0]?.data.json;
  const inner = (await unpack(typeof innerJwe === "string" ? innerJwe : JSON.stringify(innerJwe), { kid: "did:web:vta.example.com#k", privateJwk: jwk.privateJwk("X25519", vtaSecret, vtaPub) }, clientSender)).message as { thid?: string; type: string; body: Doc };
  assert.equal(inner.thid, "m-4");
  assert.equal(inner.type, DIDCOMM_ENVELOPE);
  assert.equal(inner.body.type, ANSWER.type);
  void buildForward;
  void pack;
});

test("the open offer tells the wire which thread the fetch arrived on, so the hand-over answers it there", async () => {
  const { createOfferRig, OpenVta, tspVia, VTA_MEDIATOR } = await import("../src/testing/index.js");
  const rig = await createOfferRig();
  const vta = new OpenVta(0x41);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  const fetch = rig.fetch(vta);
  await rig.offer.handleInbound(fetch, undefined, "dc-thread-1");
  assert.equal(rig.wire.threads.get(String(fetch.threadId)), "dc-thread-1");
  assert.equal(rig.wire.sent.length, 1, "and the hand-over was sent");
});

test("a DidcommWire told the thread of a document answers it there", async () => {
  const { link, calls } = recordingLink();
  const wire = new DidcommWire(link);
  wire.inboundThread(FETCH, "dc-thread-3");
  await wire.send(ANSWER);
  assert.deepEqual(calls.map((c) => [c.how, c.thid]), [["reply", "dc-thread-3"]]);
});
