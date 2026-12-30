/**
 * Binding an `auth/oob` request to the browser that started it (design note section 3.4, the binding rule). Three points use
 * the binding cookie: the door before dispatch ({@link mayStartRequest}), the audit of `requested` ({@link bind}) and
 * `complete` ({@link boundToThisBrowser}). Every failure is a refusal: a request that was never bound can never get a session.
 */
import { BIND_COOKIE, isBindSecret } from "./cookie.js";
import type { HttpContext } from "./http.js";
import { digest, type SigninStore } from "./store.js";

/** Why the door refuses a `request`. */
export type Refusal = "noBinding" | "alreadyStarted";

/** The binding secret the connection's cookie holds, if it holds a well-formed one. */
export function bindSecret(http: HttpContext | null | undefined): string | null {
  const v = http?.cookie(BIND_COOKIE);
  return v !== undefined && isBindSecret(v) ? v : null;
}

/** The door's fast refusal for a `request`. The compare-and-set in {@link bind} is what makes one binding per cookie hold. */
export async function mayStartRequest(store: SigninStore, http: HttpContext, now: number): Promise<Refusal | null> {
  const secret = bindSecret(http);
  if (secret === null) return "noBinding";
  return (await store.bindInUse(digest(secret), now)) ? "alreadyStarted" : null;
}

/** At the audit of `requested`: bind. True when this call made the binding; false (fail closed) otherwise. */
export async function bind(
  store: SigninStore,
  http: HttpContext | null,
  requestId: string,
  expiresAt: number,
  now: number,
): Promise<boolean> {
  const secret = bindSecret(http);
  return secret === null ? false : store.bind(requestId, digest(secret), expiresAt, now);
}

/** At `complete`: whether the `redeem` connection's cookie is the one `requestId` was bound to. */
export async function boundToThisBrowser(
  store: SigninStore,
  http: HttpContext,
  requestId: string,
  now: number,
): Promise<boolean> {
  const secret = bindSecret(http);
  if (secret === null) return false;
  const bound = await store.bound(requestId, now);
  return bound !== null && bound === digest(secret);
}
