/**
 * The `auth/oob` wire the kit serves, and the helpers every part uses.
 *
 * The page's tasks are served in one version: `request/0.2`, `redeem/0.2` and `cancel/0.1`. The wallet's are served in two
 * exchanges, as `vti-oob-server` does (`crates/vta-kit-signin` is built on it): see `EXCHANGES`. Every instant on these is an
 * RFC 3339 `...At` member. `@openvtc/rp-sdk` serves other versions (0.1 of each to 0.4.1, `claim/0.4` and up after
 * it), so the state machine here is the kit's own (docs/assumptions.md, S9-1); the rest of the rp-sdk is used.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";
import { jcsCanonicalize, ed25519KeyFromDidKey } from "@openvtc/rp-sdk";
import { decodeBase58 } from "./base58.js";

export const OOB_BASE = "https://trusttasks.org/spec/auth/oob";
export const TRUST_TASK_ERROR_TYPE = "https://trusttasks.org/spec/trust-task-error/0.5";

export const TYPES = {
  request: `${OOB_BASE}/request/0.2`,
  claim: `${OOB_BASE}/claim/0.2`,
  prove: `${OOB_BASE}/prove/0.3`,
  identify: `${OOB_BASE}/identify/0.1`,
  respond: `${OOB_BASE}/respond/0.3`,
  grant: `${OOB_BASE}/grant/0.3`,
  redeem: `${OOB_BASE}/redeem/0.2`,
  cancel: `${OOB_BASE}/cancel/0.1`,
} as const;

/**
 * The wallet's tasks in the second exchange, for an identity that separates its keys by role (key level 2 or 3): it has no key that
 * may sign a `grant/0.3`.
 */
export const OPERATIONAL_TYPES = {
  claim: `${OOB_BASE}/claim/0.4`,
  prove: `${OOB_BASE}/prove/0.6`,
  identify: `${OOB_BASE}/identify/0.2`,
  respond: `${OOB_BASE}/respond/0.5`,
  grant: `${OOB_BASE}/grant/0.5`,
} as const;

/** The exchange of a request is fixed at its `claim`. */
export type Exchange = "attested" | "operational";

/** Each exchange's types, and what the service's steps and the wallet's grant are signed for in it. */
export const EXCHANGES = {
  attested: { types: TYPES, proofPurpose: "assertionMethod" },
  operational: { types: OPERATIONAL_TYPES, proofPurpose: "authentication" },
} as const;

/** The types a wallet or the page sends. */
export const SERVED: readonly string[] = [
  TYPES.request,
  TYPES.claim,
  TYPES.prove,
  TYPES.respond,
  TYPES.redeem,
  TYPES.cancel,
  OPERATIONAL_TYPES.claim,
  OPERATIONAL_TYPES.prove,
  OPERATIONAL_TYPES.respond,
];

export type Task = "request" | "claim" | "prove" | "respond" | "redeem" | "cancel";

export const CLAIM_WINDOW_SECS = 120;
export const DECISION_WINDOW_SECS = 120;
export const ENDED_RETENTION_SECS = 600;
export const MAX_PENDING_PER_ADDRESS = 5;
export const MAX_POLLS_PER_ADDRESS = 8;
/** The `amr` a redeemed sign-in reports. */
export const AMR = ["did", "oob", "uv"];
/** The document acceptance window of the VTI nodes: ten minutes after `issuedAt`, one minute of clock skew. */
export const ACCEPTANCE_MAX_AGE_SECS = 600;
export const CLOCK_SKEW_SECS = 60;

/** A declared error code: `auth/oob/<task>:<local>` for the codes one task declares, else `auth/oob:<local>`. */
const TASK_CODES = new Set([
  "claim:alreadyClaimed",
  "prove:numberMismatch",
  "redeem:declined",
  "redeem:pending",
  "request:modeUnsupported",
  "request:purposeUnsupported",
  "respond:contextMismatch",
]);
export function code(task: Task, local: string): string {
  return TASK_CODES.has(`${task}:${local}`) ? `auth/oob/${task}:${local}` : `auth/oob:${local}`;
}

/** The framework's standard codes, and the HTTP status of each (an extended code is 422). */
export const STANDARD_STATUS: Record<string, number> = {
  malformedRequest: 400,
  permissionDenied: 403,
  idConflict: 409,
  unsupportedType: 422,
  unsupportedVersion: 422,
  expired: 422,
  proofRequired: 422,
  proofInvalid: 422,
  wrongRecipient: 422,
  identityMismatch: 422,
  taskFailed: 422,
  unavailable: 503,
  internalError: 500,
};
export function statusOf(codeName: string): number {
  return STANDARD_STATUS[codeName] ?? 422;
}

export type Json = Record<string, any>;

export function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

export function rfc3339(epoch: number): string {
  return new Date(epoch * 1000).toISOString().replace(".000Z", "Z");
}

/** Epoch seconds of an RFC 3339 string, or null. */
export function epochOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** 128 random bits, unpadded base64url: 22 characters. */
export function newRequestId(): string {
  return b64url(randomBytes(16));
}

/** Two digits. */
export function newMatchNumber(): string {
  const n = new Uint32Array(1);
  // Rejection sampling keeps the digits uniform.
  do globalThis.crypto.getRandomValues(n);
  while (n[0]! >= 4294967200);
  return String(n[0]! % 100).padStart(2, "0");
}

export function newUuidUrn(): string {
  return `urn:uuid:${globalThis.crypto.randomUUID()}`;
}

/** An Ed25519 `did:key` (multibase `z6Mk...`, 34 bytes with the 0xed01 prefix). */
export function isEd25519DidKey(did: unknown): did is string {
  return typeof did === "string" && did.startsWith("did:key:z6Mk") && ed25519KeyFromDidKey(did) !== null;
}

/** `z` + base58btc of the sha2-256 multihash of the JCS form of the signed step 2. */
export function contextDigest(signedStep2: unknown): string {
  const hash = sha256(new TextEncoder().encode(jcsCanonicalize(signedStep2)));
  return `z${base58.encode(new Uint8Array([0x12, 0x20, ...hash]))}`;
}

function digestBytes(s: string): Uint8Array | null {
  try {
    if (s.startsWith("z")) return decodeBase58(s.slice(1), 34);
    if (s.startsWith("u")) return new Uint8Array(Buffer.from(s.slice(1), "base64url"));
  } catch {
    return null;
  }
  return null;
}

/** Whether two multibase multihashes name the same 34-byte digest. */
export function sameDigest(a: string, b: string): boolean {
  const x = digestBytes(a);
  const y = digestBytes(b);
  return x !== null && y !== null && x.length === 34 && x.length === y.length && x.every((v, i) => v === y[i]);
}

export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin === "null" ? null : u.origin;
  } catch {
    return null;
  }
}

/** The origin a `request` is taken from: the public URL's. */
export function portalOrigin(publicUrl: string | null): string | null {
  return publicUrl ? originOf(publicUrl) : null;
}

/** "unknown" unless both addresses are known and share a network (IPv4 /24, IPv6 /64). */
export function sameNetwork(start: string | null, approver: string | null): boolean | "unknown" {
  if (!start || !approver) return "unknown";
  const net = (ip: string): string | null => {
    if (ip.includes(":")) return ip.toLowerCase().split(":").slice(0, 4).join(":");
    const p = ip.split(".");
    return p.length === 4 ? p.slice(0, 3).join(".") : null;
  };
  const a = net(start);
  const b = net(approver);
  return a === null || b === null ? "unknown" : a === b;
}

/** A coarse browser and OS from a User-Agent: what a wallet shows, never a fingerprint. */
export function browserAndOs(ua: string | null): [string, string] {
  const s = ua ?? "";
  const has = (...p: string[]): boolean => p.some((x) => s.includes(x));
  const browser = has("Edg/")
    ? "Edge"
    : has("OPR/", "Opera")
      ? "Opera"
      : has("Firefox/", "FxiOS/")
        ? "Firefox"
        : has("Chrome/", "CriOS/", "Chromium/")
          ? "Chrome"
          : has("Safari/")
            ? "Safari"
            : "unknown";
  const os = has("iPhone", "iPad")
    ? "iOS"
    : has("Android")
      ? "Android"
      : has("Mac OS X", "Macintosh")
        ? "macOS"
        : has("Windows")
          ? "Windows"
          : has("CrOS")
            ? "ChromeOS"
            : has("Linux")
              ? "Linux"
              : "unknown";
  return [browser, os];
}
