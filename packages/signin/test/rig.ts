import {
  MemoryAcceptedIds,
  MemoryRequestStore,
  MemoryStore,
  OobHost,
  HttpContext,
  BIND_COOKIE,
  SESSION_COOKIE,
  type Crypto,
  type Policy,
  type Json,
} from "../src/index.js";
import { DocBuilder, TrustingCrypto } from "../src/testing.js";
import type { Exchange } from "../src/wire.js";

export const SERVICE = "did:webvh:scidsvc:signin.example.org";
export const ORIGIN = "https://signin.example.org";
export const ALICE = "did:webvh:scidalice:alice.example.org";
export const UA = "Mozilla/5.0 (Macintosh) Firefox/140.0";

export interface Rig {
  host: OobHost;
  requests: MemoryRequestStore;
  store: MemoryStore;
  accepted: MemoryAcceptedIds;
  build: DocBuilder;
}

export function makeRig(opts: { policy?: Policy; crypto?: Crypto; redeemHoldMs?: number; exchange?: Exchange } = {}): Rig {
  const requests = new MemoryRequestStore();
  const store = new MemoryStore();
  const accepted = new MemoryAcceptedIds();
  const host = new OobHost({
    settings: { serviceDid: SERVICE, serviceName: "Example Service", publicUrl: ORIGIN },
    requests,
    accepted,
    store,
    crypto: opts.crypto ?? new TrustingCrypto(SERVICE),
    ...(opts.policy ? { policy: opts.policy } : {}),
    redeemHoldMs: opts.redeemHoldMs ?? 200,
  });
  return { host, requests, store, accepted, build: new DocBuilder(SERVICE, undefined, opts.exchange) };
}

/** One document through the handlers (not the door), over HTTPS from `ip`, carrying `cookies` (a `Cookie` header value). */
export async function send(
  rig: Rig,
  doc: Json,
  ip: string,
  origin: string | null,
  cookies: string | null,
): Promise<{ body: Json; cookies: string[] }> {
  const http = new HttpContext(ip, UA, origin, "signin.example.org", cookies === null ? [] : [cookies]);
  const refused = rig.host.precheck(doc);
  if (refused) return { body: refused.body, cookies: [] };
  const out = await rig.host.dispatch(doc, http, doc.issuer);
  if (out === null) throw new Error(`type not served: ${doc.type}`);
  return { body: JSON.parse(JSON.stringify(out.body)), cookies: http.takeCookies() };
}

export const bindHeader = (secret: string): string => `${BIND_COOKIE}=${secret}`;
export { SESSION_COOKIE };
