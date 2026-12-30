import assert from "node:assert/strict";
import test from "node:test";

import { createIdentity, didcommConnector, type MediatorClientLike } from "../src/index.js";
import type { Doc } from "../src/index.js";

test("the DIDComm connector opens the published client with the client's did:key and X25519 key, and answers only from the VTA", async () => {
  const identity = createIdentity(new Uint8Array(32).fill(0x21));
  let args: Record<string, unknown> = {};
  const sent: { type: string; body: object }[] = [];
  const stub: MediatorClientLike = {
    vtaDid: "did:web:vta.example.com",
    session: {},
    async sendAndWait(type, body) {
      sent.push({ type, body });
      return { body: { type: "x#response", payload: {} } };
    },
    close() {},
  };
  const connect = didcommConnector({
    identity,
    connectImpl: async (a) => {
      args = a;
      return stub;
    },
  });
  const wire = await connect({ vtaDid: "did:web:vta.example.com", leg: "didcomm", mediator: "did:web:m.example.com", document: {} });
  assert.equal(args["vtaDid"], "did:web:vta.example.com");
  assert.equal(args["mediatorDid"], "did:web:m.example.com");
  assert.equal(args["clientDid"], identity.did);
  const reply = await wire.exchange({ id: "urn:uuid:1", type: "t", payload: {} } as Doc);
  assert.equal(reply.type, "x#response");
  assert.equal(sent[0]?.type, "https://trusttasks.org/binding/didcomm/0.1/envelope");

  const pushed: Doc[] = [];
  wire.onInbound((d) => void pushed.push(d));
  await stub.session.onMessage?.({ body: { type: "a", payload: {} } }, "t", { did: "did:web:someone.else" });
  await stub.session.onMessage?.({ body: { type: "b", payload: {} } }, "t", { did: "did:web:vta.example.com" });
  assert.deepEqual(pushed.map((d) => d.type), ["b"]);
  await assert.rejects(connect({ vtaDid: "did:web:vta.example.com", leg: "tsp", mediator: "did:web:m.example.com", document: {} }));
});
