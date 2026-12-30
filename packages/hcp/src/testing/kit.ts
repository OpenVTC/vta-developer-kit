/** A client, a fake VTA and a `ProviderControl` for the contract runner, wired together on a virtual clock. */
import type { ConnectionId, ProviderControl } from "@vta-developer-kit/interface";

import { createIdentity, HcpKitClient, type ClientIdentity, type Leg } from "../client.js";
import { VirtualClock } from "../clock.js";
import { GrantStore } from "../grants.js";
import type { RecordStore } from "../store.js";
import { FakeVta } from "./fakeVta.js";
import { didcommLoopback, tspLoopback } from "./loopback.js";

/** The instant `hcp-demo-ts` starts at. */
export const START_MS = Date.parse("2026-11-25T10:00:00Z");

export interface Kit {
  client: HcpKitClient;
  provider: ProviderControl;
  vta: FakeVta;
  clock: VirtualClock;
  identity: ClientIdentity;
  /** What the client asked the host to do, in order: the DIDs it resolved and the wires it opened. */
  contacted: { resolved: string[]; connected: { vtaDid: string; leg: Leg; mediator: string }[] };
  records: RecordStore | undefined;
}

export interface KitOptions {
  leg?: Leg;
  vta?: FakeVta;
  clock?: VirtualClock;
  records?: RecordStore;
  identity?: ClientIdentity;
  /** A different DID document than the VTA's own (a hostile one), or a different DID than it signs as. */
  document?: (did: string) => unknown;
  holdLifetimeSeconds?: number;
}

export function createKit(opts: KitOptions = {}): Kit {
  const clock = opts.clock ?? new VirtualClock(START_MS);
  const vta = opts.vta ?? new FakeVta(clock);
  const identity = opts.identity ?? createIdentity(new Uint8Array(32).fill(0x21));
  const leg = opts.leg ?? "tsp";
  const contacted: Kit["contacted"] = { resolved: [], connected: [] };
  const client = new HcpKitClient({
    identity,
    clock,
    legs: [leg],
    ...(opts.records ? { records: opts.records } : {}),
    ...(opts.holdLifetimeSeconds ? { holdLifetimeSeconds: opts.holdLifetimeSeconds } : {}),
    async resolveDid(did) {
      contacted.resolved.push(did);
      if (!vta.reachable) throw new Error("unreachable");
      if (opts.document) return opts.document(did) as never;
      if (did !== vta.did) throw new Error("unknown DID");
      return vta.didDocument();
    },
    async connect({ vtaDid, leg: chosen, mediator }) {
      contacted.connected.push({ vtaDid, leg: chosen, mediator });
      return chosen === "tsp" ? tspLoopback(vta, identity) : didcommLoopback(vta, identity);
    },
  });
  const thread = (id: ConnectionId): string => {
    const t = client.threadOf(id);
    if (t === undefined) throw new Error(`no connection ${id}`);
    return t;
  };
  const provider: ProviderControl = {
    decide: (id, decision) => vta.decide(thread(id), decision),
    revoke: (id) => vta.revoke(thread(id)),
    advance: (seconds) => {
      clock.advance(seconds);
      client.checkClocks();
    },
    failNext: (code) => vta.failNext(code),
    setReachable: (value) => {
      vta.reachable = value;
    },
    addDirective: (id, text) => vta.addDirective(thread(id), text),
    issuedTokens: () => vta.issuedTokens(),
    writesReceived: () => vta.writes,
  };
  return { client, provider, vta, clock, identity, contacted, records: opts.records };
}

export { GrantStore };
