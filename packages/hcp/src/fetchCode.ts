/**
 * A one-scan code (`hcp/grants/fetch-request`, flow `hcp-fetch` 0.1): what the site shows, and what the person's VTA
 * fetches the site's request by. The same format as the Rust client's `FetchCode`:
 *
 *   https://link.trustoverip.org/t#_from=<site did:peer>&_id=<requestId>&_exp=<epoch seconds>
 *       [&_label=<site name>]&_type=/vti/flow/hcp-fetch/0.1[&_c=site]
 *
 * `_id` is 32 random bytes in base64url without padding (43 characters; a code's `_id` may be 22 to 43, canonical, VTI-LNK-033). It is a
 * single-use bearer value for this one offer; nothing else in the code is secret.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

import { HcpError } from "@vta-developer-kit/interface";

export const FETCH_FLOW = "/vti/flow/hcp-fetch/0.1";
export const LINK_HOST = "link.trustoverip.org";
/** The longest a code may stay open, in seconds. */
export const MAX_CODE_LIFETIME_SECONDS = 600;
/** The oldest a fetch may be when it arrives, in seconds (the specification states no window). */
export const LEG_B_MAX_AGE_SECONDS = 300;
/** The allowance for clocks apart on every `issuedAt` checked, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/** How long a handed-over offer waits for its push before it ends, in seconds (the Rust client's 75 minutes). */
export const HANDED_OVER_LIFETIME_SECONDS = 75 * 60;
/** The longest a code's link may be, in characters. */
export const MAX_LINK_CHARS = 1000;
export const MAX_LABEL_CHARS = 64;

const REQUEST_ID_BYTES = 32;
const ORIGIN_MEMBER = "_c";
const ORIGIN_SITE = "site";

export class FetchCode {
  private constructor(
    /** The site's `did:peer`: the DID the VTA fetches from, which signs the request. */
    readonly siteDid: string,
    /** The offer's one-time id (`requestId`). */
    readonly requestId: string,
    /** When the code stops working, in seconds since the epoch. */
    readonly expiresAt: number,
    readonly label: string,
    /** Shown on a website: `_c=site` follows `_type`. */
    readonly fromSite: boolean,
  ) {}

  /** A code made at `nowMs` for `siteDid`, with a fresh request id, open for `lifetimeSeconds` (1 to 600). */
  static create(siteDid: string, label: string, nowMs: number, lifetimeSeconds: number, fromSite = true, requestId?: string): FetchCode {
    if (!siteDid.startsWith("did:peer:")) throw new HcpError("malformed-request");
    const id = requestId ?? randomBytes(REQUEST_ID_BYTES).toString("base64url");
    checkRequestId(id);
    const secs = Math.min(Math.max(Math.floor(lifetimeSeconds), 1), MAX_CODE_LIFETIME_SECONDS);
    return new FetchCode(siteDid, id, Math.floor(nowMs / 1000) + secs, cleanLabel(label), fromSite);
  }

  expiredAt(nowMs: number): boolean {
    return Math.floor(nowMs / 1000) >= this.expiresAt;
  }

  /** The link, which is also what a QR code draws. Refused when longer than a phone reads. */
  get link(): string {
    let link = `https://${LINK_HOST}/t#_from=${encodeFrom(this.siteDid)}&_id=${this.requestId}&_exp=${this.expiresAt}`;
    if (this.label !== "") link += `&_label=${percentEncode(this.label)}`;
    link += `&_type=${FETCH_FLOW}`;
    if (this.fromSite) link += `&${ORIGIN_MEMBER}=${ORIGIN_SITE}`;
    if ([...link].length > MAX_LINK_CHARS) throw new HcpError("malformed-request");
    return link;
  }

  /** Read a code's link. Every member is checked; one this format does not define, or one given twice, is refused. */
  static parse(link: string): FetchCode {
    const bad = (): never => {
      throw new HcpError("malformed-request");
    };
    if ([...link].length > MAX_LINK_CHARS) bad();
    const prefix = `https://${LINK_HOST}/t#`;
    if (!link.startsWith(prefix)) bad();
    const seen = new Map<string, string>();
    for (const member of link.slice(prefix.length).split("&")) {
      const at = member.indexOf("=");
      if (at < 0) bad();
      const name = member.slice(0, at);
      if (!["_from", "_id", "_exp", "_label", "_type", ORIGIN_MEMBER].includes(name) || seen.has(name)) bad();
      seen.set(name, member.slice(at + 1));
    }
    if (seen.get("_type") !== FETCH_FLOW) bad();
    const origin = seen.get(ORIGIN_MEMBER);
    if (origin !== undefined && origin !== ORIGIN_SITE) bad();
    const siteDid = percentDecode(seen.get("_from") ?? "");
    if (siteDid === undefined || !siteDid.startsWith("did:peer:")) bad();
    const id = seen.get("_id") ?? "";
    checkRequestId(id);
    const exp = seen.get("_exp") ?? "";
    if (!/^[0-9]+$/.test(exp)) bad();
    const rawLabel = seen.get("_label");
    const label = rawLabel === undefined ? "" : percentDecode(rawLabel);
    if (label === undefined || label !== cleanLabel(label)) bad();
    return new FetchCode(siteDid as string, id, Number(exp), label as string, origin === ORIGIN_SITE);
  }
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * A request id as a link's `_id` (VTI-LNK-033): 16 to 32 bytes as canonical unpadded base64url, so 22 to 43 characters.
 * The schema admits up to 256, but a code's `_id` is capped at 32 bytes. A length no whole number of bytes produces
 * (1 more than a multiple of 4) is refused, and so is a last character whose unused bits are not zero, so each id has
 * one spelling.
 */
function checkRequestId(id: string): void {
  if (!/^[A-Za-z0-9_-]{22,43}$/.test(id)) throw new HcpError("malformed-request");
  const last = ALPHABET.indexOf(id[id.length - 1] as string);
  switch (id.length % 4) {
    case 0:
      return;
    case 2: // one byte in two characters: 4 unused bits
      if ((last & 0b1111) === 0) return;
      break;
    case 3: // two bytes in three characters: 2 unused bits
      if ((last & 0b11) === 0) return;
      break;
  }
  throw new HcpError("malformed-request");
}

/** A site name as a code carries it: whitespace collapsed, no control characters, at most 64 characters. */
export function cleanLabel(label: string): string {
  return [...label.split(/\s+/).filter(Boolean).join(" ")]
    .filter((c) => !/\p{Cc}/u.test(c))
    .slice(0, MAX_LABEL_CHARS)
    .join("")
    .trim();
}

function encodeFrom(did: string): string {
  return [...did].map((c) => (c === "&" || c === "=" || c === "#" || c === "%" ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}` : c)).join("");
}

function percentEncode(s: string): string {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-._~]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function percentDecode(s: string): string | undefined {
  try {
    if (/%(?![0-9A-Fa-f]{2})/.test(s)) return undefined;
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/** Compare two request ids without stopping at the first difference. */
export function sameId(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
