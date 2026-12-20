/**
 * The DIDComm leg to a real VTA through its mediator, on `@openvtc/vti-didcomm-js` (`connectVtaViaMediator`: resolve the
 * VTA's key, authenticate to the mediator, open the live WebSocket, authcrypt to the VTA inside a forward).
 *
 * Not run against a real mediator in this repository (there is none here): the library call is the published one and the
 * adapter is tested against a stand-in for it. The TSP leg over a mediator (a TSP relationship carried on the same
 * socket) is not provided: `legs` defaults to DIDComm only, so a VTA that advertises both is reached on DIDComm.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { buildForward, connectVtaViaMediator, jwk, pack } from "@openvtc/vti-didcomm-js";
import { randomUUID } from "node:crypto";

import type { ClientIdentity, HcpClientConfig } from "./client.js";
import { DidcommWire, type DidcommLink } from "./wire.js";

/** The parts of `VtaMediatorClient` the adapter uses. */
export interface MediatorClientLike {
  vtaDid: string;
  session: {
    onMessage?: ((message: object, thid: string, sender: { did: string }) => void | Promise<void>) | undefined;
    mediator?: { kid: string; x25519Pub: Uint8Array };
    send?(jwe: string): void;
  };
  sendAndWait(type: string, body: object, timeoutMs?: number): Promise<object>;
  /** What `VtaMediatorClient` also holds: with these the adapter can answer a message on its thread (`DidcommLink.reply`). */
  mediatorDid?: string;
  vta?: { kid: string; x25519Pub: Uint8Array };
  client?: { did: string; kid: string; privateKey: Uint8Array; publicKey: Uint8Array };
  close(): void;
}

export interface DidcommConnectorOptions {
  identity: ClientIdentity;
  /** Egress policy for the mediator and DID resolution. Default: https and wss on public hosts only. */
  netPolicy?: object;
  fetch?: typeof fetch;
  WebSocketImpl?: unknown;
  /** The library's connect call; tests replace it. */
  connectImpl?: (args: Record<string, unknown>) => Promise<MediatorClientLike>;
}

/** Adapt a connected mediator client to the wire's link: replies from the VTA, and pushes only from the VTA. */
export function linkOf(client: MediatorClientLike): DidcommLink {
  const handlers = new Set<(message: { body?: unknown }) => Promise<void> | void>();
  client.session.onMessage = async (message, _thid, sender) => {
    // Only what the envelope authenticated as the VTA is taken as the VTA's.
    if (sender.did !== client.vtaDid) return;
    for (const h of [...handlers]) await h(message as { body?: unknown });
  };
  return {
    sendAndWait: (type, body, timeoutMs) => client.sendAndWait(type, body, timeoutMs) as Promise<{ body?: unknown }>,
    ...(canReply(client) ? { reply: (type: string, body: object, thid: string) => replyOn(client, type, body, thid) } : {}),
    onPush(handler: (message: { id?: string; thid?: string; body?: unknown }) => Promise<void> | void) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close: () => client.close(),
  };
}

export function didcommConnector(options: DidcommConnectorOptions): HcpClientConfig["connect"] {
  const { identity } = options;
  const publicKey = x25519.getPublicKey(identity.decryptionKey);
  const connect = options.connectImpl ?? ((args) => connectVtaViaMediator(args as never) as unknown as Promise<MediatorClientLike>);
  return async ({ vtaDid, leg, mediator }) => {
    if (leg !== "didcomm") throw new Error("only the DIDComm leg is provided");
    const client = await connect({
      vtaDid,
      mediatorDid: mediator,
      clientDid: identity.did,
      clientX25519Private: identity.decryptionKey,
      clientX25519Public: publicKey,
      ...(options.netPolicy ? { netPolicy: options.netPolicy } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.WebSocketImpl ? { WebSocketImpl: options.WebSocketImpl } : {}),
    });
    return new DidcommWire(linkOf(client));
  };
}

type Replier = MediatorClientLike & Required<Pick<MediatorClientLike, "mediatorDid" | "vta" | "client">> & { session: Required<Pick<MediatorClientLike["session"], "mediator" | "send">> };

function canReply(c: MediatorClientLike): c is Replier {
  return !!(c.mediatorDid && c.vta && c.client && c.session.mediator && c.session.send);
}

/** Authcrypt `body` to the VTA with `thid` set, forward it through the mediator, and send it: the shape `sendAndWait` makes, minus the wait. */
async function replyOn(c: Replier, type: string, body: object, thid: string): Promise<void> {
  const sender = { kid: c.client.kid, privateJwk: jwk.privateJwk("X25519", c.client.privateKey, c.client.publicKey) };
  const inner = { id: `urn:uuid:${randomUUID()}`, typ: "application/didcomm-plain+json", type, from: c.client.did, to: [c.vtaDid], created_time: Math.floor(Date.now() / 1000), thid, body };
  const innerJwe = await pack({ message: inner, sender, recipient: { kid: c.vta.kid, publicJwk: jwk.publicJwk("X25519", c.vta.x25519Pub) } });
  const forward = buildForward({ next: c.vtaDid, from: c.client.did, mediatorDid: c.mediatorDid, innerJwe });
  const jwe = await pack({ message: forward, sender, recipient: { kid: c.session.mediator.kid, publicJwk: jwk.publicJwk("X25519", c.session.mediator.x25519Pub) } });
  c.session.send(jwe as string);
}
