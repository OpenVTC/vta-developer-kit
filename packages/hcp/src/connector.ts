/**
 * The DIDComm leg to a real VTA through its mediator, on `@openvtc/vti-didcomm-js` (`connectVtaViaMediator`: resolve the
 * VTA's key, authenticate to the mediator, open the live WebSocket, authcrypt to the VTA inside a forward).
 *
 * Not run against a real mediator in this repository (there is none here): the library call is the published one and the
 * adapter is tested against a stand-in for it. The TSP leg over a mediator (a TSP relationship carried on the same
 * socket) is not provided: `legs` defaults to DIDComm only, so a VTA that advertises both is reached on DIDComm.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { connectVtaViaMediator } from "@openvtc/vti-didcomm-js";

import type { ClientIdentity, HcpClientConfig } from "./client.js";
import { DidcommWire, type DidcommLink } from "./wire.js";

/** The parts of `VtaMediatorClient` the adapter uses. */
export interface MediatorClientLike {
  vtaDid: string;
  session: { onMessage?: ((message: object, thid: string, sender: { did: string }) => void | Promise<void>) | undefined };
  sendAndWait(type: string, body: object, timeoutMs?: number): Promise<object>;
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
    onPush(handler) {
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
