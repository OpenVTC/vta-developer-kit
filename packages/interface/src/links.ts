/**
 * Link and number helpers, compatible with Keyring's conventions (spec/vectors/). They are not part of the interface:
 * the match number in particular is Keyring's convention, computed from what the code carries, and is not to be made a
 * requirement (design note §3.3).
 */
import { createHash } from "node:crypto";

const PREFIX = "https://link.trustoverip.org/t#";
/** The longest link read, in UTF-8 bytes (VTI-LNK-081), inclusive. */
export const HCP_LINK_MAX_BYTES = 251;
const CONNECT_TYPES = ["/vti/flow/hcp-connect/0.1", "https://link.trustoverip.org/vti/flow/hcp-connect/0.1"];
const ASK_TYPES = ["/vti/flow/vta-ask/0.1", "https://link.trustoverip.org/vti/flow/vta-ask/0.1"];
const ED25519_DID_KEY = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DID_PEER = /^did:peer:[0-9][A-Za-z0-9._:%=-]*$/;
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * The four-digit match number: the first 4 bytes of SHA-256(UTF-8(threadId) || 0x00 || UTF-8(clientVid)) as an
 * unsigned big-endian integer, modulo 10000, with leading zeros. `threadId` is the full `urn:uuid:...`.
 */
export function matchNumber(threadId: string, clientVid: string): string {
  const digest = createHash("sha256").update(threadId, "utf8").update(Uint8Array.of(0)).update(clientVid, "utf8").digest();
  return String(digest.readUInt32BE(0) % 10000).padStart(4, "0");
}

/** Whether `typed` is exactly four ASCII digits and the match number. */
export function numberMatches(typed: string, threadId: string, clientVid: string): boolean {
  return typeof typed === "string" && /^[0-9]{4}$/.test(typed) && typed === matchNumber(threadId, clientVid);
}

export interface ConnectLink {
  clientVid: string;
  uuid: string;
  threadId: string;
}

/** Split a fragment into [name, value] pairs, or undefined when a part has no `=` or a value that does not decode. */
function pairs(fragment: string): [string, string][] | undefined {
  const out: [string, string][] = [];
  for (const part of fragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) return undefined;
    try {
      out.push([part.slice(0, eq), decodeURIComponent(part.slice(eq + 1))]);
    } catch {
      return undefined;
    }
  }
  return out;
}
const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * Read an HCP connect link (`_from`, `_id`, `_type`, each once, in the fragment; other `_...` parts skipped, their
 * bytes counted; at most 251 bytes). Undefined when it is not one.
 */
export function readConnectLink(text: string): ConnectLink | undefined {
  if (typeof text !== "string" || byteLength(text) > HCP_LINK_MAX_BYTES || !text.startsWith(PREFIX)) return undefined;
  const all = pairs(text.slice(PREFIX.length));
  if (!all) return undefined;
  const v: Record<string, string> = {};
  for (const [name, value] of all) {
    if (name === "_from" || name === "_id" || name === "_type") {
      if (name in v) return undefined;
      v[name] = value;
    } else if (!name.startsWith("_")) return undefined;
  }
  const { _from: clientVid, _id: uuid, _type: type } = v;
  if (clientVid === undefined || uuid === undefined || type === undefined) return undefined;
  if (!ED25519_DID_KEY.test(clientVid) || !UUID_V4.test(uuid) || !CONNECT_TYPES.includes(type)) return undefined;
  return { clientVid, uuid, threadId: `urn:uuid:${uuid}` };
}

/** The link in the relative `_type` form. Throws on a value the reader would refuse. */
export function writeConnectLink(link: { clientVid: string; uuid: string }): string {
  if (!ED25519_DID_KEY.test(link.clientVid)) throw new Error("not an Ed25519 did:key");
  if (!UUID_V4.test(link.uuid)) throw new Error("not a lower-case v4 UUID");
  return `${PREFIX}_from=${link.clientVid}&_id=${link.uuid}&_type=${CONNECT_TYPES[0]}`;
}

/** What a connect link says of whoever shows it: `_c=site` once, and `_label` once and not empty. */
export function readConnectLinkClaims(text: string): { site?: true; label?: string } | undefined {
  if (!readConnectLink(text)) return undefined;
  const all = pairs(text.slice(PREFIX.length)) as [string, string][];
  const of = (n: string) => all.filter(([name]) => name === n).map(([, v]) => v);
  const c = of("_c");
  const label = of("_label");
  return {
    ...(c.length === 1 && c[0] === "site" ? { site: true as const } : {}),
    ...(label.length === 1 && label[0] ? { label: label[0] } : {}),
  };
}

export interface VtaAskLink {
  /** The site's `did:peer`. */
  from: string;
  id: string;
  /** Unix seconds. */
  exp: number;
  label?: string;
  site?: true;
  /** The grant client's `did:key` when the code also names the agent to connect. */
  agent?: string;
}

/** Keyring's "which VTA?" code limits. */
export const VTA_ASK_MAX_LIFETIME_SECONDS = 600;
export const VTA_ASK_MAX_LINK_CHARS = 1000;
const SKEW_SECONDS = 60;

/** A handle is 16 to 32 bytes as canonical unpadded base64url: one spelling per handle. */
function idIsValid(id: string): boolean {
  if (!/^[A-Za-z0-9_-]{22,43}$/.test(id)) return false;
  const rem = id.length % 4;
  if (rem === 1) return false;
  const last = B64URL.indexOf(id[id.length - 1] as string);
  if (rem === 2) return (last & 0b1111) === 0;
  if (rem === 3) return (last & 0b11) === 0;
  return true;
}

export type VtaAskRefusal = "not-a-code" | "expired" | "too-far" | "invalid";

/**
 * Read a "which VTA?" code at `now` (Unix seconds): a `did:peer` sender, a one-time id, an expiry of at most 10 minutes
 * ahead (60 seconds of clock skew allowed), the site's name, and optionally `_c=site` and `_agent`.
 */
export function readVtaAskLink(text: string, now: number): { ok: true; link: VtaAskLink } | { ok: false; refusal: VtaAskRefusal } {
  const no = (refusal: VtaAskRefusal) => ({ ok: false as const, refusal });
  if (typeof text !== "string" || [...text].length > VTA_ASK_MAX_LINK_CHARS || !text.startsWith(PREFIX)) return no("not-a-code");
  const all = pairs(text.slice(PREFIX.length));
  if (!all) return no("invalid");
  const once = (n: string): string | undefined | null => {
    const hits = all.filter(([name]) => name === n);
    return hits.length === 0 ? undefined : hits.length === 1 ? (hits[0] as [string, string])[1] : null;
  };
  const type = once("_type");
  if (typeof type !== "string" || !ASK_TYPES.includes(type)) return no("not-a-code");
  const from = once("_from");
  const id = once("_id");
  const expText = once("_exp");
  const label = once("_label");
  const c = once("_c");
  const agent = once("_agent");
  if (typeof from !== "string" || !DID_PEER.test(from)) return no("invalid");
  if (typeof id !== "string" || !idIsValid(id)) return no("invalid");
  if (typeof expText !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(expText)) return no("invalid");
  if (label === null || c === null || agent === null) return no("invalid");
  const exp = Number(expText);
  if (exp + SKEW_SECONDS <= now) return no("expired");
  if (exp - SKEW_SECONDS > now + VTA_ASK_MAX_LIFETIME_SECONDS) return no("too-far");
  return {
    ok: true,
    link: {
      from,
      id,
      exp,
      ...(label ? { label } : {}),
      ...(c === "site" ? { site: true as const } : {}),
      ...(typeof agent === "string" && ED25519_DID_KEY.test(agent) ? { agent } : {}),
    },
  };
}
