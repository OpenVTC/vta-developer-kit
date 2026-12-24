/**
 * The host rules of the links specification (VTI-LNK-060), applied to the hosts a client is about to contact: the VTA's
 * DID (for `did:web` and `did:webs`, its domain segment; for `did:webvh`, the domain after the SCID; for `did:scid:vh:1`,
 * the host of its `src` parameter), and every mediator and endpoint its document names. A host that breaks them is never
 * contacted. Only the methods known to name no host (`did:key`, `did:peer`) are allowed without a host check; every
 * other method, and every `did:scid` form other than `vh:1`, is refused.
 */

/** Whether `host` meets VTI-LNK-060: a DNS name of two or more labels, no IP form, no port, no special-use name. */
export function meetsHostRules(host: string): boolean {
  if (typeof host !== "string" || host.length < 1 || host.length > 253) return false;
  if (host.endsWith(".")) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
  }
  // The last label is not all digits: that is how every IP form (decimal, hex-less shorthand, dotted quad) is refused.
  if (/^[0-9]+$/.test(labels[labels.length - 1] as string)) return false;
  // A hex or octal form WHATWG host parsing turns into an address (`0x7f.1`, `0x7f000001`) ends in a label with `x`.
  if (/^0x[0-9a-f]*$/.test(labels[labels.length - 1] as string)) return false;
  const last = labels[labels.length - 1] as string;
  const special = ["localhost", "local"];
  if (special.includes(last) || host === "home.arpa" || host.endsWith(".home.arpa")) return false;
  if (labels.includes("localhost")) return false;
  return true;
}

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/**
 * The host a DID names, when its method names one. `undefined` only for a method known to name none (`did:key`,
 * `did:peer`); `null` when the DID names a host but the text is malformed, or its method is not known (it is then
 * refused).
 */
export function didHost(did: string): string | null | undefined {
  if (typeof did !== "string" || !did.startsWith("did:")) return null;
  const parts = did.split("?")[0]!.split("#")[0]!.split(":");
  const method = parts[1];
  if (method === "web" || method === "webs") {
    // did:web:<domain>[:path...] and did:webs:<domain>[:path...]:<aid>
    const domain = decode(parts[2] ?? "");
    return domain === undefined || domain === "" ? null : domain;
  }
  if (method === "webvh") {
    // did:webvh:<scid>:<domain>[:path...]
    const domain = decode(parts[3] ?? "");
    return domain === undefined || domain === "" ? null : domain;
  }
  if (method === "scid" && parts[2] === "vh" && parts[3] === "1") {
    const query = did.includes("?") ? did.split("?")[1]!.split("#")[0]! : "";
    const src = new URLSearchParams(query).get("src");
    if (src === null) return null;
    try {
      return new URL(src).host.toLowerCase();
    } catch {
      return null;
    }
  }
  if (method === "key" || method === "peer") return undefined;
  // An unknown method, or a did:scid form other than vh:1, may name a host this code cannot see: refuse it.
  return null;
}

/** The host of an endpoint URL, or null when it is not one. A port or userinfo makes it refused by the caller. */
export function urlHost(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.username !== "" || u.password !== "" || u.port !== "") return null;
    return u.hostname;
  } catch {
    return null;
  }
}

export class HostRuleError extends Error {
  constructor() {
    // The offending host is not in the message: nothing from a code or an answer is put in an error (VTI-LNK-073).
    super("A host named for this connection does not meet the host rules.");
    this.name = "HostRuleError";
  }
}

/** Whether a DID is acceptable to contact: only a method known to name no host passes; any other must name a host that meets the rules. */
export function didMeetsHostRules(did: string): boolean {
  const host = didHost(did);
  if (host === undefined) return true;
  return host !== null && meetsHostRules(host);
}

/** Every DID or URL endpoint a DID document names: service endpoints in any of the common shapes. */
export function documentEndpoints(document: unknown): string[] {
  const out: string[] = [];
  const doc = document as { service?: unknown };
  const services = Array.isArray(doc?.service) ? doc.service : [];
  const take = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(take);
    else if (v && typeof v === "object") {
      const o = v as { uri?: unknown; serviceEndpoint?: unknown };
      take(o.uri);
      take(o.serviceEndpoint);
    }
  };
  for (const s of services) take((s as { serviceEndpoint?: unknown }).serviceEndpoint);
  return out;
}

/** An endpoint (a mediator DID or a URL) meets the host rules. */
export function endpointMeetsHostRules(endpoint: string): boolean {
  if (endpoint.startsWith("did:")) return didMeetsHostRules(endpoint);
  const host = urlHost(endpoint);
  return host !== null && meetsHostRules(host);
}

/** Throw `HostRuleError` unless the VTA DID and every endpoint its document names meet the rules. */
export function assertContactable(vtaDid: string, document?: unknown): void {
  if (!didMeetsHostRules(vtaDid)) throw new HostRuleError();
  if (document !== undefined) {
    for (const e of documentEndpoints(document)) if (!endpointMeetsHostRules(e)) throw new HostRuleError();
  }
}
