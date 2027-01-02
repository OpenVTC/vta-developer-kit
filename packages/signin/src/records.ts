/** The `auth/oob` request row and the stores the host needs for it. */
import { ENDED_RETENTION_SECS, type Exchange, type Json } from "./wire.js";

export type OobState = "pending" | "claimed" | "identified" | "approved" | "consumed" | "declined" | "cancelled" | "expired";

const FINAL: ReadonlySet<OobState> = new Set(["consumed", "declined", "cancelled", "expired"]);
const DECISION_OPEN: ReadonlySet<OobState> = new Set(["claimed", "identified", "approved"]);

export function isFinal(s: OobState): boolean {
  return FINAL.has(s);
}

/** One sign-in request. Epoch seconds throughout; the wire's RFC 3339 is made at the edge. */
export interface OobRequest {
  requestId: string;
  state: OobState;
  /** The browser's throwaway key (`K_b`), a `did:key`. */
  startKey: string;
  /** The requesting address, forgotten when the request ends. */
  startNetwork: string | null;
  /** The wallet's throwaway key (`K_a`): the lock. */
  approverKey: string | null;
  purpose: string;
  mode: string;
  origin: string;
  matchNumber: string | null;
  matchNumberDelivered: boolean;
  requester: { location: string; browser: string; os: string; createdAt: string };
  identifiedDid: string | null;
  step2Digest: string | null;
  step1: Json | null;
  /** The exchange it was claimed in. Absent before the claim, and in a row an earlier release wrote: that one is `attested`. */
  exchange?: Exchange;
  createdAt: number;
  claimDeadline: number;
  decisionDeadline: number | null;
  /** The approving or declining `grant` document as received. */
  grant: Json | null;
  endedAt: number | null;
  declineReason: string | null;
  signingScope: string[] | null;
  /** Bumped by every write; what a store's compare-and-set checks. */
  rev: number;
}

/** The state a request is in at `now`: a lapsed window reads as `expired` whatever the row says. */
export function effectiveState(r: OobRequest, now: number): OobState {
  if (r.state === "pending" && now >= r.claimDeadline) return "expired";
  if (DECISION_OPEN.has(r.state) && (r.decisionDeadline === null || now >= r.decisionDeadline)) return "expired";
  return r.state;
}

/** End a request in a final state. */
export function end(r: OobRequest, state: OobState, now: number): void {
  r.state = state;
  r.startNetwork = null;
  r.endedAt ??= now;
}

/**
 * The `auth/oob` request rows. A service backs this with its database. `replace` is the compare-and-set every state change
 * goes through: it writes `next` only if the stored row still has revision `expectedRev`.
 */
export interface RequestStore {
  get(requestId: string): Promise<OobRequest | null>;
  /** Insert a new row; false if the id exists. */
  insert(row: OobRequest): Promise<boolean>;
  /** Write `next` (with `rev` already bumped by the caller) if the stored row is at `expectedRev`. */
  replace(requestId: string, expectedRev: number, next: OobRequest): Promise<boolean>;
  /** How many pending requests are open from `address`. */
  countPendingFrom(address: string, now: number): Promise<number>;
  /** Remove rows ended more than the retention ago; returns how many. */
  sweep(now: number): Promise<number>;
}

export class MemoryRequestStore implements RequestStore {
  #rows = new Map<string, OobRequest>();

  async get(id: string): Promise<OobRequest | null> {
    const r = this.#rows.get(id);
    return r ? structuredClone(r) : null;
  }
  async insert(row: OobRequest): Promise<boolean> {
    if (this.#rows.has(row.requestId)) return false;
    this.#rows.set(row.requestId, structuredClone(row));
    return true;
  }
  async replace(id: string, expectedRev: number, next: OobRequest): Promise<boolean> {
    const cur = this.#rows.get(id);
    if (!cur || cur.rev !== expectedRev) return false;
    this.#rows.set(id, structuredClone(next));
    return true;
  }
  async countPendingFrom(address: string, now: number): Promise<number> {
    let n = 0;
    for (const r of this.#rows.values()) if (r.startNetwork === address && effectiveState(r, now) === "pending") n++;
    return n;
  }
  async sweep(now: number): Promise<number> {
    let removed = 0;
    for (const [k, r] of this.#rows) {
      const endedAt = r.endedAt ?? (effectiveState(r, now) === "expired" ? (r.decisionDeadline ?? r.claimDeadline) : null);
      if (endedAt !== null && now - endedAt > ENDED_RETENTION_SECS) {
        this.#rows.delete(k);
        removed++;
      }
    }
    return removed;
  }
}

/** Remembers the ids of documents accepted, so none is accepted twice (outer documents and carried ones alike). */
export interface AcceptedIdStore {
  /** Claim `id` until `retainUntil` (epoch seconds). False if it was already claimed and is still retained. */
  claim(id: string, retainUntil: number, now: number): Promise<boolean>;
}

export class MemoryAcceptedIds implements AcceptedIdStore {
  #ids = new Map<string, number>();
  async claim(id: string, retainUntil: number, now: number): Promise<boolean> {
    for (const [k, v] of this.#ids) if (v <= now) this.#ids.delete(k);
    if (this.#ids.has(id)) return false;
    this.#ids.set(id, retainUntil);
    return true;
  }
}
