/**
 * Sealed records: small secrets kept across a restart, with no knowledge of what they hold (design note §3.5). The same
 * rules as `vta-sdk`'s `RecordStore` (VTI branch `feat/hcp-2`), so the two agree:
 *
 * - a secret-store backend (an OS keychain, a vault the host supplies) protects a record itself, so with no seal key it
 *   is stored as it is;
 * - the plaintext file backend, and any backend that does not say it is a secret store, takes a record only with a
 *   seal key the operator supplies; with none, nothing is written;
 * - a sealed record is AES-256-GCM with a fresh random 96-bit nonce on every write, and the record's storage key as
 *   associated data, so a record copied under another key does not open;
 * - with a seal key, only sealed records are read: a clear record found where a sealed one is expected is refused.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const NONCE_LEN = 12;
const TAG_LEN = 16;
const AAD_DOMAIN = Buffer.from("vta-sdk/sealed-record/v1", "utf8");
const KEY_PREFIX = "record:";

export type BackendProtection = "secret-store" | "plaintext";

/** Where records live. `load` and `save` move the envelope text; the store seals before `save`. */
export interface RecordBackend {
  readonly protection: BackendProtection;
  load(key: string): string | undefined;
  save(key: string, text: string): void;
  clear(key: string): void;
}

/** The 256-bit key records are sealed under on a plaintext backend. Supplied by the operator; never printed. */
export class SealKey {
  readonly #bytes: Buffer;
  constructor(bytes: Uint8Array) {
    if (bytes.length !== 32) throw new RecordError("bad-seal-key", `a seal key is 32 bytes, not ${bytes.length}`);
    this.#bytes = Buffer.from(bytes);
  }
  /** For the store only. */
  static use(key: SealKey): Buffer {
    return key.#bytes;
  }
  toString(): string {
    return "SealKey(<redacted>)";
  }
  toJSON(): string {
    return "SealKey(<redacted>)";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "SealKey(<redacted>)";
  }
}

export type RecordErrorKind = "seal-key-required" | "sealed-without-key" | "bad-seal-key" | "unreadable" | "backend";

/** Why a record was not stored, or could not be read. Never holds a record's content. */
export class RecordError extends Error {
  constructor(
    readonly kind: RecordErrorKind,
    message?: string,
  ) {
    super(
      message ??
        {
          "seal-key-required": "this store keeps records in the clear, and no seal key was supplied: nothing was written",
          "sealed-without-key": "the record is sealed and no seal key was supplied",
          "bad-seal-key": "a seal key is 32 bytes",
          unreadable: "the record does not open",
          backend: "the backend refused the record",
        }[kind],
    );
    this.name = "RecordError";
  }
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

function aad(storageKey: string): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(AAD_DOMAIN.length);
  return Buffer.concat([len, AAD_DOMAIN, Buffer.from(storageKey, "utf8")]);
}

/** `nonce || ciphertext || tag`, with a fresh random nonce. */
function sealBytes(key: SealKey, storageKey: string, plain: Uint8Array): Buffer {
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv("aes-256-gcm", SealKey.use(key), nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(aad(storageKey));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]);
}

function openBytes(key: SealKey, storageKey: string, sealed: Buffer): Buffer {
  if (sealed.length < NONCE_LEN + TAG_LEN) throw new RecordError("unreadable");
  const nonce = sealed.subarray(0, NONCE_LEN);
  const tag = sealed.subarray(sealed.length - TAG_LEN);
  const ct = sealed.subarray(NONCE_LEN, sealed.length - TAG_LEN);
  try {
    const d = createDecipheriv("aes-256-gcm", SealKey.use(key), nonce, { authTagLength: TAG_LEN });
    d.setAAD(aad(storageKey));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  } catch {
    throw new RecordError("unreadable");
  }
}

/** Records on a backend, sealed when the backend needs it. */
export class RecordStore {
  #seal: SealKey | undefined;
  constructor(private readonly backend: RecordBackend) {}

  /** Seal records under `key`. Required on a plaintext backend; on a secret store it adds a layer. */
  withSealKey(key: SealKey): this {
    this.#seal = key;
    return this;
  }

  /** A store on the plaintext file in `dir` (mode 0600). Records are written only with a seal key. */
  static file(dir: string): RecordStore {
    return new RecordStore(new FileBackend(dir));
  }

  canKeep(): boolean {
    return this.#seal !== undefined || this.backend.protection === "secret-store";
  }

  put(key: string, value: Uint8Array): void {
    const storageKey = KEY_PREFIX + key;
    let envelope: { v: 1; sealed?: string; clear?: string };
    if (this.#seal) envelope = { v: 1, sealed: b64u(sealBytes(this.#seal, storageKey, value)) };
    else if (this.backend.protection === "secret-store") envelope = { v: 1, clear: b64u(value) };
    else throw new RecordError("seal-key-required");
    try {
      this.backend.save(storageKey, JSON.stringify(envelope));
    } catch {
      throw new RecordError("backend");
    }
  }

  /** The record under `key`: `undefined` when there is none; throws `RecordError` when one does not open. */
  get(key: string): Buffer | undefined {
    const storageKey = KEY_PREFIX + key;
    const text = this.backend.load(storageKey);
    if (text === undefined) return undefined;
    let envelope: { v?: unknown; sealed?: unknown; clear?: unknown };
    try {
      envelope = JSON.parse(text) as typeof envelope;
    } catch {
      throw new RecordError("unreadable");
    }
    if (envelope.v !== 1) throw new RecordError("unreadable");
    const field = (n: "sealed" | "clear"): Buffer | undefined => (typeof envelope[n] === "string" ? unb64u(envelope[n] as string) : undefined);
    const sealed = field("sealed");
    const clear = field("clear");
    if (this.#seal) {
      // A seal key is set: a clear record is a downgrade, not a record.
      if (sealed === undefined || clear !== undefined) throw new RecordError("unreadable");
      return openBytes(this.#seal, storageKey, sealed);
    }
    if (sealed !== undefined) throw new RecordError("sealed-without-key");
    if (clear !== undefined) return clear;
    throw new RecordError("unreadable");
  }

  remove(key: string): void {
    this.backend.clear(KEY_PREFIX + key);
  }

  toString(): string {
    return `RecordStore(${this.backend.protection}, sealed=${this.#seal !== undefined})`;
  }
}

/** A backend in memory. `protection` says what a real one of its kind would be; a test or a host's keychain wrapper. */
export class MemoryBackend implements RecordBackend {
  readonly map = new Map<string, string>();
  constructor(readonly protection: BackendProtection = "plaintext") {}
  load(key: string): string | undefined {
    return this.map.get(key);
  }
  save(key: string, text: string): void {
    this.map.set(key, text);
  }
  clear(key: string): void {
    this.map.delete(key);
  }
}

/**
 * The plaintext file `<dir>/sessions.json` (the name and shape `vta-sdk`'s file backend uses: a JSON map of key to
 * envelope), written at mode 0600 through a temporary file and a rename.
 */
export class FileBackend implements RecordBackend {
  readonly protection = "plaintext" as const;
  constructor(private readonly dir: string) {}

  get path(): string {
    return join(this.dir, "sessions.json");
  }

  private read(): Record<string, unknown> {
    if (!existsSync(this.path)) return {};
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a map");
    return parsed as Record<string, unknown>;
  }

  private write(map: Record<string, unknown>): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `.sessions.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  load(key: string): string | undefined {
    try {
      const v = this.read()[key];
      return v === undefined ? undefined : JSON.stringify(v);
    } catch {
      // An unreadable file is a record that does not open, never an empty store the caller then overwrites.
      return "not json";
    }
  }

  save(key: string, text: string): void {
    const map = this.read();
    map[key] = JSON.parse(text);
    this.write(map);
  }

  clear(key: string): void {
    try {
      const map = this.read();
      if (key in map) {
        delete map[key];
        this.write(map);
      }
    } catch {
      // Leave an unreadable file as it is rather than replace it.
    }
  }
}
