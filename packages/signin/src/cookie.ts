/**
 * The two cookies the sign-in sets (design note section 3.4): a binding cookie, set when the sign-in page is served, and the
 * session cookie, set at `redeem`. Both are `__Host-`, `Secure`, `HttpOnly` and `SameSite=Lax`, with `Path=/` and no `Domain`:
 * the `__Host-` prefix makes a browser refuse the cookie unless it is `Secure`, has `Path=/` and no `Domain`, so a sibling
 * subdomain cannot set or shadow it.
 */
import { b64url } from "./wire.js";

/** The binding cookie: the browser's secret. A `request` must carry it, and the `redeem` that gets a session the same value. */
export const BIND_COOKIE = "__Host-vta_signin";
/** The session cookie, set at `redeem`. */
export const SESSION_COOKIE = "__Host-vta_session";

/** A `Set-Cookie` value ending after `maxAgeSecs` (at least one second). */
export function setCookie(name: string, value: string, maxAgeSecs: number): string {
  return `${name}=${value}; Max-Age=${Math.max(1, Math.floor(maxAgeSecs))}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** A `Set-Cookie` value that removes the cookie. */
export function clearCookie(name: string): string {
  return `${name}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** 128 random bits, unpadded base64url (22 characters). */
export function newBindSecret(): string {
  return b64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/** 256 random bits, unpadded base64url (43 characters). */
export function newSessionId(): string {
  return b64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

const B64URL = /^[A-Za-z0-9_-]+$/;
/** Whether `value` has the shape of a binding secret. A cookie that does not is treated as absent. */
export function isBindSecret(value: string): boolean {
  return value.length === 22 && B64URL.test(value);
}
/** Whether `value` has the shape of a session id. */
export function isSessionId(value: string): boolean {
  return value.length === 43 && B64URL.test(value);
}

/** The value of one `name=value` pair of a `Set-Cookie` string. */
export function cookieValue(setCookieString: string): string {
  const first = setCookieString.split(";")[0] ?? "";
  const eq = first.indexOf("=");
  return eq < 0 ? "" : first.slice(eq + 1);
}

export class DuplicateCookie extends Error {
  constructor(readonly cookieName: string) {
    super(`the request carries two cookies named ${cookieName}`);
  }
}

/** Parse `Cookie` header values. Two cookies of one name are refused: which one counts would be a guess. */
export function parseCookies(headers: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const header of headers) {
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const name = part.slice(0, eq).trim();
      if (name === "") continue;
      if (out.has(name)) throw new DuplicateCookie(name);
      out.set(name, part.slice(eq + 1).trim());
    }
  }
  return out;
}
