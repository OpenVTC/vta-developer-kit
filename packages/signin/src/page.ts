/**
 * The browser half's files. They are the Rust crate's `web/` assets, copied into this package's `web/`; a test
 * (`test/web.test.ts`) fails if the two differ (docs/assumptions.md, S9-3).
 */
import { readFileSync } from "node:fs";
import { buildTriggerLink } from "@openvtc/rp-sdk";
import { renderQrSvg } from "@openvtc/rp-sdk/browser";
import { effectiveState, type OobRequest } from "./records.js";

const read = (name: string): string => readFileSync(new URL(`../../web/${name}`, import.meta.url), "utf8");

export const SCRIPT = read("signin.js");
export const STYLE = read("signin.css");
export const TEMPLATE = read("signin.html");

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export interface Paths {
  page: string;
  assets: string;
  door: string;
  me: string;
  logout: string;
  qr: string;
  after: string;
}
export const DEFAULT_PATHS: Paths = {
  page: "/signin",
  assets: "/signin",
  door: "/v1/trust-tasks",
  me: "/signin/me",
  logout: "/signin/logout",
  qr: "/signin/qr/",
  after: "/",
};

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function pageHtml(serviceName: string, serviceDid: string, linkHost: string, paths: Paths): string {
  return TEMPLATE.replaceAll("{{service_name}}", escape(serviceName))
    .replaceAll("{{service_did}}", escape(serviceDid))
    .replaceAll("{{link_host}}", escape(linkHost))
    .replaceAll("{{assets}}", escape(paths.assets))
    .replaceAll("{{door}}", escape(paths.door))
    .replaceAll("{{me}}", escape(paths.me))
    .replaceAll("{{logout}}", escape(paths.logout))
    .replaceAll("{{qr}}", escape(paths.qr))
    .replaceAll("{{after}}", escape(paths.after));
}

/** Headers of the page and its assets: no framing, no sniffing, no referrer. */
export function pageHeaders(): Record<string, string> {
  return {
    "content-security-policy": PAGE_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

export function isRequestId(id: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(id);
}

/** The trigger link for a request still waiting for a wallet, or null. */
export function linkFor(linkHost: string, serviceDid: string, r: OobRequest, now: number, pageHost?: string): string | null {
  if (effectiveState(r, now) !== "pending") return null;
  return buildTriggerLink({ from: serviceDid, requestId: r.requestId, exp: r.claimDeadline, linkHost, nowSecs: now, ...(pageHost !== undefined ? { pageHost } : {}) });
}

/** A standalone SVG of `link` at error-correction level M, dark on light with a quiet zone. */
export function qrSvg(link: string): string {
  return renderQrSvg(link, { dark: "#000000", light: "#ffffff" });
}
