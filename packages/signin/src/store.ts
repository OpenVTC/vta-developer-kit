/**
 * The record store the sign-in needs besides the `auth/oob` request rows: which browser each request is bound to, and the
 * sessions issued. `SigninStore` is the pluggable part: a service keeps these in its own database. `MemoryStore` is the one
 * in this package, for tests, examples and a single process. The host never gives a store a secret: a binding is stored under
 * the SHA-256 of the cookie's value and a session under the SHA-256 of its id, so a copy of the store cannot be turned into a
 * cookie.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** A session the sign-in issued. */
export interface SessionRecord {
  /** The persona DID that signed in: the identity the wallet made for this service. */
  did: string;
  /** When the person approved, epoch seconds. */
  authTime: number;
  /** When the session ends, epoch seconds. */
  endsAt: number;
}

/** The lowercase hex SHA-256 of `secret`: what a store holds in place of a cookie value. */
export function digest(secret: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(secret)));
}

/** Bindings and sessions. Every method is told `now` (epoch seconds) so an implementation need not read a clock. */
export interface SigninStore {
  /**
   * Bind `requestId` to the browser whose cookie digests to `bindDigest`, until `expiresAt`. The check and the write are one
   * step: true only when neither the request nor the cookie was bound (and live) before.
   */
  bind(requestId: string, bindDigest: string, expiresAt: number, now: number): Promise<boolean>;
  /** The digest `requestId` is bound to, if the binding is live. */
  bound(requestId: string, now: number): Promise<string | null>;
  /** Whether a live binding already uses `bindDigest`. */
  bindInUse(bindDigest: string, now: number): Promise<boolean>;
  putSession(sessionDigest: string, record: SessionRecord): Promise<void>;
  /** The session under `sessionDigest`, if it is live. */
  session(sessionDigest: string, now: number): Promise<SessionRecord | null>;
  /** Removing one that is not there is not an error. */
  deleteSession(sessionDigest: string): Promise<void>;
}

/** An in-memory {@link SigninStore}. Lost on restart. */
export class MemoryStore implements SigninStore {
  #byRequest = new Map<string, { digest: string; exp: number }>();
  #byCookie = new Map<string, { requestId: string; exp: number }>();
  #sessions = new Map<string, SessionRecord>();

  async bind(requestId: string, bindDigest: string, expiresAt: number, now: number): Promise<boolean> {
    for (const [k, v] of this.#byRequest) if (v.exp <= now) this.#byRequest.delete(k);
    for (const [k, v] of this.#byCookie) if (v.exp <= now) this.#byCookie.delete(k);
    if (this.#byRequest.has(requestId) || this.#byCookie.has(bindDigest)) return false;
    this.#byRequest.set(requestId, { digest: bindDigest, exp: expiresAt });
    this.#byCookie.set(bindDigest, { requestId, exp: expiresAt });
    return true;
  }
  async bound(requestId: string, now: number): Promise<string | null> {
    const b = this.#byRequest.get(requestId);
    return b && b.exp > now ? b.digest : null;
  }
  async bindInUse(bindDigest: string, now: number): Promise<boolean> {
    const b = this.#byCookie.get(bindDigest);
    return b !== undefined && b.exp > now;
  }
  async putSession(sessionDigest: string, record: SessionRecord): Promise<void> {
    this.#sessions.set(sessionDigest, { ...record });
  }
  async session(sessionDigest: string, now: number): Promise<SessionRecord | null> {
    for (const [k, v] of this.#sessions) if (v.endsAt <= now) this.#sessions.delete(k);
    const s = this.#sessions.get(sessionDigest);
    return s ? { ...s } : null;
  }
  async deleteSession(sessionDigest: string): Promise<void> {
    this.#sessions.delete(sessionDigest);
  }
}
