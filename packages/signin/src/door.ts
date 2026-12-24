/**
 * The HTTP door: what a service mounts. Framework-neutral ({@link Door.handle} takes a plain request and returns a plain
 * response) with a Node `http` adapter ({@link Door.listener}). The page sets the binding cookie; `POST <door>` is the
 * receive pipeline (type, signer, recipient, freshness, proof, replay, then {@link OobHost.dispatch}); `GET <me>` says who is
 * signed in; `POST <logout>` ends the session; `GET <qr>/<id>` is the request's code.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import * as binding from "./binding.js";
import { BIND_COOKIE, DuplicateCookie, SESSION_COOKIE, clearCookie, isSessionId, newBindSecret, setCookie } from "./cookie.js";
import { HttpContext } from "./http.js";
import type { OobHost, Outcome } from "./host.js";
import * as page from "./page.js";
import { digest } from "./store.js";
import {
  ACCEPTANCE_MAX_AGE_SECS,
  CLOCK_SKEW_SECS,
  SERVED,
  TRUST_TASK_ERROR_TYPE,
  TYPES,
  newUuidUrn,
  rfc3339,
  statusOf,
  type Json,
} from "./wire.js";

export const MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_LINK_HOST = "link.trustoverip.org";

export interface DoorConfig {
  /** The host the trigger link and its code carry (default `link.trustoverip.org`; never your own domain). */
  linkHost?: string;
  paths?: Partial<page.Paths>;
  /** How long the binding cookie lasts, seconds (default 1800). */
  bindCookieSecs?: number;
  /** Take the client address from the last `X-Forwarded-For` entry. Only safe behind a proxy that overwrites the header. */
  trustForwardedFor?: boolean;
}

export interface DoorRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  /** The socket's address. */
  peerIp: string;
}
export interface DoorResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string | Uint8Array;
}

function header(h: DoorRequest["headers"], name: string): string | null {
  const v = h[name];
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
}

export class Door {
  readonly #host: OobHost;
  readonly #linkHost: string;
  readonly paths: page.Paths;
  readonly #bindSecs: number;
  readonly #trustXff: boolean;

  constructor(host: OobHost, config: DoorConfig = {}) {
    this.#host = host;
    this.#linkHost = config.linkHost ?? DEFAULT_LINK_HOST;
    this.paths = { ...page.DEFAULT_PATHS, ...config.paths };
    this.#bindSecs = config.bindCookieSecs ?? 1800;
    this.#trustXff = config.trustForwardedFor ?? false;
  }

  #ip(req: DoorRequest): string {
    if (this.#trustXff) {
      const xff = req.headers["x-forwarded-for"];
      const last = (Array.isArray(xff) ? xff.join(",") : (xff ?? "")).split(",").at(-1)?.trim();
      if (last) return last;
    }
    return req.peerIp;
  }

  #context(req: DoorRequest): HttpContext | null {
    const cookie = req.headers.cookie;
    try {
      return HttpContext.fromHeaders(this.#ip(req), {
        userAgent: header(req.headers, "user-agent"),
        origin: header(req.headers, "origin"),
        host: header(req.headers, "host"),
        cookie: Array.isArray(cookie) ? cookie : cookie ? [cookie] : [],
      });
    } catch (e) {
      if (e instanceof DuplicateCookie) return null;
      throw e;
    }
  }

  async handle(req: DoorRequest): Promise<DoorResponse> {
    const p = this.paths;
    const method = req.method.toUpperCase();
    const assets = p.assets.replace(/\/+$/, "");
    if (req.path === p.door && method === "POST") return this.#trustTasks(req);
    if (req.path === p.page && method === "GET") return this.#page();
    if (req.path === `${assets}/signin.js` && method === "GET") return asset("text/javascript; charset=utf-8", page.SCRIPT);
    if (req.path === `${assets}/signin.css` && method === "GET") return asset("text/css; charset=utf-8", page.STYLE);
    if (req.path.startsWith(p.qr) && method === "GET") return this.#qr(req.path.slice(p.qr.length));
    if (req.path === p.me && method === "GET") return this.#me(req);
    if (req.path === p.logout && method === "POST") return this.#logout(req);
    return { status: 404, headers: { "cache-control": "no-store" }, body: "" };
  }

  #page(): DoorResponse {
    const s = this.#host.settings;
    const html = page.pageHtml(s.serviceName, s.serviceDid, this.#linkHost, this.paths);
    return {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        ...page.pageHeaders(),
        // A fresh binding secret on every load: the browser's own, never the same for two page loads.
        "set-cookie": [setCookie(BIND_COOKIE, newBindSecret(), this.#bindSecs)],
      },
      body: html,
    };
  }

  /** An error with no document to answer: it is routed to no one. */
  #unrouted(codeName: string, message: string): Outcome {
    return {
      status: statusOf(codeName),
      body: {
        id: newUuidUrn(),
        type: TRUST_TASK_ERROR_TYPE,
        issuer: this.#host.settings.serviceDid,
        issuedAt: rfc3339(this.#host.now()),
        payload: { code: codeName, message },
      },
    };
  }

  #finish(out: Outcome, cookies: string[]): DoorResponse {
    const headers: Record<string, string | string[]> = {
      "content-type": "application/json",
      // `auth/oob/*` responses carry a sign-in's state and a session: never cached.
      "cache-control": "no-store",
    };
    if (cookies.length > 0) headers["set-cookie"] = cookies;
    return { status: out.status, headers, body: JSON.stringify(out.body) };
  }

  async #trustTasks(req: DoorRequest): Promise<DoorResponse> {
    if (req.body.length > MAX_BODY_BYTES) return { status: 413, headers: { "cache-control": "no-store" }, body: "" };
    const http = this.#context(req);
    if (http === null) {
      // Which cookie counts is a guess: refuse without a context.
      return this.#finish(this.#unrouted("malformedRequest", "the request carries two cookies of one name"), []);
    }
    let doc: Json;
    try {
      doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body));
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error("not an object");
    } catch {
      return this.#finish(this.#unrouted("malformedRequest", "the body is not a Trust Task document"), []);
    }
    const out = await this.#receive(doc, http);
    if (out.body.proof === undefined) {
      try {
        await this.#host.crypto.signResponse(out.body);
      } catch {
        return { status: 500, headers: { "cache-control": "no-store" }, body: "" };
      }
    }
    return this.#finish(out, http.takeCookies());
  }

  /** The receive pipeline. The binding refusal for a `request` comes before everything else. */
  async #receive(doc: Json, http: HttpContext): Promise<Outcome> {
    const host = this.#host;
    const now = host.now();
    if (doc.type === TYPES.request) {
      const refusal = await binding.mayStartRequest(host.store, http, now);
      if (refusal === "noBinding") {
        return host.reject(doc, "permissionDenied", "this sign-in was not started from the service's sign-in page");
      }
      if (refusal === "alreadyStarted") return host.reject(doc, "permissionDenied", "this page already started a sign-in");
    }
    if (typeof doc.type !== "string" || !SERVED.includes(doc.type)) {
      return host.reject(doc, "unsupportedType", "this sign-in service serves only the auth/oob tasks it lists");
    }
    // The signer must be an Ed25519 `did:key`.
    const refused = host.precheck(doc);
    if (refused !== null) return refused;
    if (doc.recipient !== host.settings.serviceDid) return host.reject(doc, "wrongRecipient", "not addressed to this service");
    if (!host.fresh(doc, now)) return host.reject(doc, "expired", "the document is outside the acceptance window");
    if (doc.proof === undefined) return host.reject(doc, "proofRequired", "the document must be signed");
    let signer: string;
    try {
      signer = await host.crypto.verifyAuthentication(doc);
    } catch {
      return host.reject(doc, "proofInvalid", "the proof does not verify");
    }
    if (signer !== doc.issuer) return host.reject(doc, "identityMismatch", "the proof is not the issuer's");
    if (typeof doc.id !== "string" || !(await host.accepted.claim(doc.id, now + ACCEPTANCE_MAX_AGE_SECS + 2 * CLOCK_SKEW_SECS, now))) {
      return host.reject(doc, "idConflict", "a document with this id was already accepted");
    }
    return (await host.dispatch(doc, http, signer)) ?? host.reject(doc, "unsupportedType", "not served");
  }

  async #me(req: DoorRequest): Promise<DoorResponse> {
    const http = this.#context(req);
    const id = http?.cookie(SESSION_COOKIE);
    const headers = { "cache-control": "no-store" };
    if (id === undefined) return { status: 401, headers, body: "" };
    const s = await this.#host.session(id);
    if (s === null) return { status: 401, headers, body: "" };
    return { status: 200, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ did: s.did, endsAt: s.endsAt }) };
  }

  async #logout(req: DoorRequest): Promise<DoorResponse> {
    const id = this.#context(req)?.cookie(SESSION_COOKIE);
    if (id !== undefined && isSessionId(id)) await this.#host.store.deleteSession(digest(id));
    return { status: 204, headers: { "cache-control": "no-store", "set-cookie": [clearCookie(SESSION_COOKIE)] }, body: "" };
  }

  async #qr(id: string): Promise<DoorResponse> {
    const notFound: DoorResponse = { status: 404, headers: { "cache-control": "no-store" }, body: "" };
    if (!page.isRequestId(id)) return notFound;
    const row = await this.#host.requests.get(id);
    if (row === null) return notFound;
    const s = this.#host.settings;
    let link: string | null;
    try {
      link = page.linkFor(this.#linkHost, s.serviceDid, row, this.#host.now(), new URL(s.publicUrl).hostname);
    } catch {
      return { status: 500, headers: { "cache-control": "no-store" }, body: "" };
    }
    if (link === null) return notFound;
    return {
      status: 200,
      headers: {
        "content-type": "image/svg+xml",
        // The image is tied to a request that ends: never cached. Opened directly, the document may run nothing.
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      },
      body: page.qrSvg(link),
    };
  }

  /** A Node `http` request listener. */
  listener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) tooBig = true;
        else chunks.push(c);
      });
      req.on("end", () => {
        const respond = tooBig
          ? Promise.resolve<DoorResponse>({ status: 413, headers: {}, body: "" })
          : this.handle({
              method: req.method ?? "GET",
              path: (req.url ?? "/").split("?")[0] ?? "/",
              headers: req.headers,
              body: Buffer.concat(chunks),
              peerIp: req.socket.remoteAddress ?? "0.0.0.0",
            });
        respond.then(
          (r) => {
            res.writeHead(r.status, r.headers);
            res.end(r.body);
          },
          () => {
            res.writeHead(500);
            res.end();
          },
        );
      });
    };
  }
}

function asset(contentType: string, body: string): DoorResponse {
  return { status: 200, headers: { "content-type": contentType, "cache-control": "no-cache", ...page.pageHeaders() }, body };
}
