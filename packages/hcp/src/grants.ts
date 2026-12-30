/**
 * Keeping grants across a restart (design note §3.5), one record per handle through `RecordStore`. The record's shape
 * and the rules follow `vta-hcp-client`'s `GrantStore` (VTI `feat/hcp-2`, `src/grants.rs`):
 *
 * - the record is written before a grant is reported as granted; after a restart each grant is read at the VTA
 *   (`hcp/grants/read-own`) before it is served from, a revocation that arrived meanwhile ends the handle, and so does
 *   a record that cannot be read;
 * - the index is written after the record, so a crash between them leaves a record no restart finds, never an index
 *   entry with no record;
 * - a persistent grant (P2, step 14) keeps no token: the record says `persistent` and holds `null` for the token, and the
 *   client's key renews it (`hcp/grants/renew`) after a restart.
 */
import { RecordError, type RecordStore } from "./store.js";

/** The token. It prints as redacted whatever is done with it, and reaches the wire only through `reveal`. */
export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "<redacted>";
  }
  toJSON(): string {
    return "<redacted>";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "<redacted>";
  }
}

/** What is kept for one grant handle. */
export interface GrantRecord {
  handle: string;
  vtaDid: string;
  threadId: string;
  grantId: string;
  /** The grant as the VTA answered it, without its token. */
  grant: Record<string, unknown>;
  /** The label the visitor was shown for the connection. */
  label: string;
  /** Whether the visitor confirmed what arrived. */
  confirmed: boolean;
  persistent: boolean;
  token: Secret | undefined;
  /** RFC 3339. */
  tokenExpiresAt: string;
}

export type GrantStoreErrorKind = "not-kept" | "unreadable";
export class GrantStoreError extends Error {
  constructor(
    readonly kind: GrantStoreErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GrantStoreError";
  }
}

function toBytes(r: GrantRecord): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      handle: r.handle,
      vtaDid: r.vtaDid,
      threadId: r.threadId,
      grantId: r.grantId,
      grant: r.grant,
      label: r.label,
      confirmed: r.confirmed,
      persistent: r.persistent,
      // A persistent grant's token is never written, whatever the caller passed.
      token: r.persistent ? null : (r.token?.reveal() ?? null),
      tokenExpiresAt: r.tokenExpiresAt,
    }),
    "utf8",
  );
}

function fromBytes(bytes: Buffer): GrantRecord {
  const bad = (what: string): GrantStoreError => new GrantStoreError("unreadable", what);
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw bad("not JSON");
  }
  if (v === null || typeof v !== "object" || v["v"] !== 1) throw bad("an unknown version");
  const text = (n: string): string => {
    const x = v[n];
    if (typeof x !== "string") throw bad(`no \`${n}\``);
    return x;
  };
  const flag = (n: string): boolean => {
    const x = v[n];
    if (typeof x !== "boolean") throw bad(`no \`${n}\``);
    return x;
  };
  const persistent = flag("persistent");
  const t = v["token"];
  if (t !== null && t !== undefined && typeof t !== "string") throw bad("an unreadable `token`");
  // A temporary grant is nothing without its token.
  if (typeof t !== "string" && !persistent) throw bad("a temporary grant with no token");
  const grant = v["grant"];
  if (grant === null || typeof grant !== "object") throw bad("no `grant`");
  return {
    handle: text("handle"),
    vtaDid: text("vtaDid"),
    threadId: text("threadId"),
    grantId: text("grantId"),
    grant: grant as Record<string, unknown>,
    label: text("label"),
    confirmed: flag("confirmed"),
    persistent,
    token: typeof t === "string" && !persistent ? new Secret(t) : undefined,
    tokenExpiresAt: text("tokenExpiresAt"),
  };
}

/** Where a client keeps its grants: a `RecordStore` and the VTA the grants are from. */
export class GrantStore {
  constructor(
    private readonly records: RecordStore,
    private readonly vtaDid: string,
  ) {}

  canKeep(): boolean {
    return this.records.canKeep();
  }
  private recordKey(handle: string): string {
    return `hcp-grant:${this.vtaDid}:${handle}`;
  }
  private indexKey(): string {
    return `hcp-grants:${this.vtaDid}`;
  }
  private handles(): string[] {
    let bytes: Buffer | undefined;
    try {
      bytes = this.records.get(this.indexKey());
    } catch {
      throw new GrantStoreError("unreadable", "the index");
    }
    if (bytes === undefined) return [];
    try {
      const v = JSON.parse(bytes.toString("utf8")) as unknown;
      if (!Array.isArray(v) || v.some((h) => typeof h !== "string")) throw new Error();
      return v as string[];
    } catch {
      throw new GrantStoreError("unreadable", "the index");
    }
  }
  private writeHandles(handles: string[]): void {
    this.records.put(this.indexKey(), Buffer.from(JSON.stringify(handles), "utf8"));
  }

  /**
   * Write `record`, replacing the one for its handle. The record goes in first and the index second. Throws
   * `GrantStoreError("not-kept")` when nothing could be written (no seal key on a plaintext backend, or a backend that
   * refused).
   */
  put(record: GrantRecord): void {
    try {
      this.records.put(this.recordKey(record.handle), toBytes(record));
      let handles: string[];
      try {
        handles = this.handles();
      } catch {
        handles = [];
      }
      if (!handles.includes(record.handle)) {
        handles.push(record.handle);
        this.writeHandles(handles);
      }
    } catch (e) {
      if (e instanceof RecordError) throw new GrantStoreError("not-kept", e.message);
      throw e;
    }
  }

  remove(handle: string): void {
    try {
      const handles = this.handles();
      if (handles.includes(handle)) this.writeHandles(handles.filter((h) => h !== handle));
    } catch {
      // An index that cannot be read or written leaves the record where it is; a restart never finds it.
    }
    this.records.remove(this.recordKey(handle));
  }

  /** Every handle with a record, and the record or why it cannot be read. An unreadable index is no handles at all. */
  loadAll(): { handle: string; record: GrantRecord | GrantStoreError }[] {
    let handles: string[];
    try {
      handles = this.handles();
    } catch {
      return [];
    }
    return handles.map((handle) => {
      try {
        const bytes = this.records.get(this.recordKey(handle));
        if (bytes === undefined) return { handle, record: new GrantStoreError("unreadable", "it is missing") };
        const r = fromBytes(bytes);
        // A record belongs to the handle and VTA it is under.
        if (r.handle !== handle || r.vtaDid !== this.vtaDid) return { handle, record: new GrantStoreError("unreadable", "it names another grant") };
        return { handle, record: r };
      } catch (e) {
        if (e instanceof GrantStoreError) return { handle, record: e };
        return { handle, record: new GrantStoreError("unreadable", e instanceof RecordError ? e.message : "it cannot be read") };
      }
    });
  }
}
