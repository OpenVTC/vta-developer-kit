import type { HcpClient, ProviderControl } from "./client.js";
import { HcpError, type ErrorCode, type Reason } from "./errors.js";
import type {
  Access,
  AccessRequest,
  ConnectionId,
  ConnectionInfo,
  CreateEntryRequest,
  Directive,
  EndedReason,
  Entry,
  EntryResult,
  GetEntryRequest,
  GrantInfo,
  HcpEvent,
  QueryRequest,
  QueryResult,
  ReportSharingRequest,
  ReviseEntryRequest,
  WithdrawEntryRequest,
} from "./types.js";

/** Provider policy of the fake. */
export const HOLD_LIFETIME_SECONDS = 300;
export const GRANT_LIFETIME_SECONDS = 4 * 3600;
export const START_UNIX = Date.parse("2026-11-25T10:00:00Z") / 1000;
const RATE_LIMIT_RETRY_AFTER = 30;

interface Rec {
  id: ConnectionId;
  label: string;
  vta: string;
  access: Access;
  issuedAt: number;
  state: "pending" | "granted" | "ended";
  endedReason?: EndedReason;
  confirmed: boolean;
  token?: string;
  grantId?: string;
  expiresAt?: number;
  directives: Directive[];
  idempotency: Map<string, { sig: string; entry: Entry }>;
}
interface StoredEntry extends Entry {
  withdrawn: boolean;
}

const SEED: Entry[] = [
  { ref: "hcp-ref-0001", category: "travel_preferences", value: "Prefers aisle seats and early-morning flights.", version: 1 },
  { ref: "hcp-ref-0002", category: "travel_preferences", value: "Avoids overnight layovers.", version: 1 },
  { ref: "hcp-ref-0003", category: "health_context", value: "Severe peanut allergy.", version: 1 },
];

/** An in-memory client and provider. Deterministic: its clock moves only when told to. */
export function createFake(): { client: HcpClient; provider: ProviderControl } {
  let now = START_UNIX;
  let seq = 0;
  let reachable = true;
  let failNext: ErrorCode | undefined;
  let writes = 0;
  const recs = new Map<string, Rec>();
  const entries = new Map<string, StoredEntry>(SEED.map((e) => [e.ref, { ...e, withdrawn: false }]));
  const handlers = new Set<(e: HcpEvent) => void>();
  const tokens: string[] = [];
  let nextEntry = SEED.length;

  const emit = (event: HcpEvent): void => {
    for (const h of [...handlers]) h(event);
  };
  const info = (r: Rec): ConnectionInfo => ({
    id: r.id,
    state: r.state,
    confirmed: r.confirmed,
    label: r.label,
    vta: r.vta,
    // Made up: the fake has no thread or client identity to compute a number from (and runs in a browser).
    ...(r.state === "pending" ? { matchNumber: String((r.issuedAt + Number(r.id.slice(5)) * 4271) % 10000).padStart(4, "0") } : {}),
    ...(r.endedReason !== undefined ? { endedReason: r.endedReason } : {}),
    ...(r.state === "granted" ? { access: structuredClone(r.access), expiresAt: r.expiresAt as number } : {}),
  });
  const end = (r: Rec, reason: EndedReason, event?: HcpEvent["type"]): void => {
    r.state = "ended";
    r.endedReason = reason;
    delete r.token;
    if (event) emit({ type: event, connection: r.id });
  };
  /** Lazy and eager expiry: called on the clock step and before every operation. */
  const sweep = (): void => {
    for (const r of recs.values()) {
      if (r.state === "pending" && now - r.issuedAt >= HOLD_LIFETIME_SECONDS) end(r, "expired", "expired");
      else if (r.state === "granted" && now >= (r.expiresAt as number)) end(r, "expired", "expired");
    }
  };
  const endedError = (r: Rec): HcpError => {
    switch (r.endedReason) {
      case "declined":
        return new HcpError("declined");
      case "expired":
        return new HcpError("expired");
      case "revoked":
        return new HcpError("revoked");
      case "denied":
        return new HcpError("not-connected", { reason: "denied" });
      default:
        return new HcpError("not-connected", { reason: "relinquished" });
    }
  };
  const get = (id: string): Rec => {
    const r = recs.get(id);
    if (!r) throw new HcpError("not-connected", { reason: "unknown-connection" });
    return r;
  };
  /** A connection that can carry a request to the provider. */
  const usable = (id: string): Rec => {
    sweep();
    const r = get(id);
    if (r.state === "ended") throw endedError(r);
    if (r.state === "pending") throw new HcpError("not-connected", { reason: "pending" as Reason });
    return r;
  };
  const needReachable = (): void => {
    if (!reachable) throw new HcpError("unreachable");
  };
  /** The provider's answer to a request that got past local checks: an injected failure, once. */
  const injected = (r: Rec): void => {
    if (failNext === undefined) return;
    const code = failNext;
    failNext = undefined;
    if (code === "invalid-token") {
      end(r, "revoked", "revoked");
      throw new HcpError("invalid-token");
    }
    throw new HcpError(code, code === "rate-limited" ? { retryAfter: RATE_LIMIT_RETRY_AFTER } : {});
  };
  const requireWrite = (r: Rec): void => {
    if (!r.confirmed) throw new HcpError("not-connected", { reason: "unconfirmed" });
  };
  const inGrant = (r: Rec, category: string, purpose: string): boolean =>
    r.access.categories.includes(category) && r.access.purposes.includes(purpose);
  const take = (r: Rec): Directive[] => r.directives.splice(0);
  const visible = (r: Rec, ref: string, purpose: string): StoredEntry => {
    const e = entries.get(ref);
    if (!e || e.withdrawn || !inGrant(r, e.category, purpose)) throw new HcpError("scope-denied");
    return e;
  };
  const plain = (e: Entry): Entry => ({ ref: e.ref, category: e.category, value: e.value, version: e.version });

  const client: HcpClient = {
    async requestAccess(req: AccessRequest): Promise<ConnectionInfo> {
      sweep();
      const okList = (xs: unknown): boolean => Array.isArray(xs) && xs.length > 0 && xs.every((x) => typeof x === "string" && x !== "");
      if (
        !req.target?.vta ||
        !req.label ||
        !okList(req.categories) ||
        !okList(req.purposes) ||
        !Array.isArray(req.actions) ||
        req.actions.length === 0 ||
        !req.actions.every((a) => a === "read" || a === "write")
      ) {
        throw new HcpError("malformed-request");
      }
      if (req.grantType !== undefined && req.grantType !== "temporary") throw new HcpError("not-supported");
      needReachable();
      const id = `conn-${++seq}` as ConnectionId;
      const rec: Rec = {
        id,
        label: req.label,
        vta: req.target.vta,
        access: { categories: [...req.categories], purposes: [...req.purposes], actions: [...req.actions] },
        issuedAt: now,
        state: "pending",
        confirmed: false,
        directives: [],
        idempotency: new Map(),
      };
      recs.set(id, rec);
      return info(rec);
    },

    async waitForGrant(id: ConnectionId): Promise<ConnectionInfo> {
      sweep();
      const r = get(id);
      needReachable();
      if (r.state === "ended") throw endedError(r);
      return info(r);
    },

    async query(id: ConnectionId, req: QueryRequest): Promise<QueryResult> {
      const r = usable(id);
      needReachable();
      if (!req.purpose) throw new HcpError("malformed-request");
      injected(r);
      if (!r.access.purposes.includes(req.purpose)) throw new HcpError("scope-denied");
      if (req.category !== undefined && !r.access.categories.includes(req.category)) throw new HcpError("scope-denied");
      const found = [...entries.values()]
        .filter((e) => !e.withdrawn && r.access.categories.includes(e.category))
        .filter((e) => req.category === undefined || e.category === req.category)
        .map(plain);
      return { entries: found, directives: take(r), displayOnly: !r.confirmed };
    },

    async getEntry(id: ConnectionId, req: GetEntryRequest): Promise<EntryResult> {
      const r = usable(id);
      needReachable();
      injected(r);
      const e = visible(r, req.ref, req.purpose);
      return { entry: plain(e), directives: take(r), displayOnly: !r.confirmed };
    },

    async createEntry(id: ConnectionId, req: CreateEntryRequest): Promise<Entry> {
      const r = usable(id);
      requireWrite(r);
      needReachable();
      if (!req.value || !req.idempotencyKey || !req.category) throw new HcpError("malformed-request");
      injected(r);
      writes++;
      if (!r.access.actions.includes("write") || !inGrant(r, req.category, req.purpose)) throw new HcpError("scope-denied");
      const sig = JSON.stringify([req.category, req.value, req.purpose]);
      const seen = r.idempotency.get(req.idempotencyKey);
      if (seen) {
        if (seen.sig !== sig) throw new HcpError("idempotency-conflict");
        return { ...seen.entry };
      }
      const entry: StoredEntry = {
        ref: `hcp-ref-${String(++nextEntry).padStart(4, "0")}`,
        category: req.category,
        value: req.value,
        version: 1,
        withdrawn: false,
      };
      entries.set(entry.ref, entry);
      r.idempotency.set(req.idempotencyKey, { sig, entry: plain(entry) });
      return plain(entry);
    },

    async reviseEntry(id: ConnectionId, req: ReviseEntryRequest): Promise<Entry> {
      const r = usable(id);
      requireWrite(r);
      needReachable();
      if (!req.value) throw new HcpError("malformed-request");
      injected(r);
      writes++;
      if (!r.access.actions.includes("write")) throw new HcpError("scope-denied");
      const e = visible(r, req.ref, req.purpose);
      if (e.version !== req.expectedVersion) throw new HcpError("version-conflict");
      e.value = req.value;
      e.version += 1;
      return plain(e);
    },

    async withdrawEntry(id: ConnectionId, req: WithdrawEntryRequest): Promise<void> {
      const r = usable(id);
      requireWrite(r);
      needReachable();
      injected(r);
      writes++;
      if (!r.access.actions.includes("write")) throw new HcpError("scope-denied");
      visible(r, req.ref, req.purpose).withdrawn = true;
    },

    async readGrant(id: ConnectionId): Promise<GrantInfo> {
      const r = usable(id);
      needReachable();
      injected(r);
      return {
        grantId: r.grantId as string,
        access: structuredClone(r.access),
        expiresAt: r.expiresAt as number,
        directives: take(r),
      };
    },

    async relinquish(id: ConnectionId): Promise<void> {
      sweep();
      const r = get(id);
      if (r.state === "ended") {
        if (r.endedReason === "relinquished") return;
        throw endedError(r);
      }
      needReachable();
      end(r, "relinquished");
    },

    async reportSharing(id: ConnectionId, req: ReportSharingRequest): Promise<void> {
      const r = usable(id);
      requireWrite(r);
      needReachable();
      if (!req.recipient) throw new HcpError("malformed-request");
      injected(r);
      writes++;
      visible(r, req.entryRef, req.purpose);
    },

    onEvent(handler: (event: HcpEvent) => void): () => void {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    },

    connections(): ConnectionInfo[] {
      sweep();
      return [...recs.values()].map(info);
    },

    confirm(id: ConnectionId): ConnectionInfo {
      sweep();
      const r = get(id);
      if (r.state === "ended") throw endedError(r);
      if (r.state === "pending") throw new HcpError("not-connected", { reason: "pending" });
      r.confirmed = true;
      return info(r);
    },
  };

  const provider: ProviderControl = {
    decide(id, decision) {
      const r = get(id);
      if (r.state !== "pending") throw new Error(`not pending: ${id}`);
      if (decision === "approve") {
        r.state = "granted";
        r.grantId = `grant-${++seq}`;
        r.token = `tok-${seq}-${[...Array(24)].map((_, i) => ((seq * 31 + i * 17) % 36).toString(36)).join("")}`;
        tokens.push(r.token);
        r.expiresAt = now + GRANT_LIFETIME_SECONDS;
      } else {
        end(r, decision === "decline" ? "declined" : "denied");
      }
    },
    revoke(id) {
      const r = get(id);
      if (r.state === "granted") end(r, "revoked", "revoked");
      else if (r.state === "pending") end(r, "denied");
    },
    advance(seconds) {
      now += seconds;
      sweep();
    },
    failNext(code) {
      failNext = code;
    },
    setReachable(v) {
      reachable = v;
    },
    addDirective(id, text) {
      const r = get(id);
      const d = { id: `dir-${++seq}`, text };
      r.directives.push(d);
      emit({ type: "directive", connection: r.id, directive: d });
    },
    issuedTokens: () => [...tokens],
    writesReceived: () => writes,
  };

  return { client, provider };
}
