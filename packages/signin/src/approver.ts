/**
 * Which of an approver's keys may sign its decision, a `grant` (VTI-KEY-089, VTI-KEY-101, VTI-KEY-234). The rule is that of
 * `vta-sdk`'s `key_assurance::approver`, which the Rust crate applies.
 */
import type { DidDocument } from "@openvtc/rp-sdk";
import type { Json } from "./wire.js";

/** The roles that separate an identity's keys. A passkey's (`authenticator`) separates nothing else. */
const SEPARATING_ROLES = ["attestation", "operational", "messaging", "update"];

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** The absolute ids listed under `role`. */
function idsOf(document: DidDocument, roles: Json, role: string): string[] {
  if (!Object.hasOwn(roles, role)) return [];
  const entries: unknown = roles[role];
  if (!Array.isArray(entries)) throw new Error("malformed keyRoles");
  return entries.map((entry: unknown) => {
    const id = isObject(entry) ? entry.id : entry;
    if (typeof id !== "string") throw new Error("malformed keyRoles");
    return id.startsWith("#") ? document.id + id : id;
  });
}

/** The declared key level, 1 when there is none. Throws for a declaration that cannot be read: it is never taken as absent. */
function declaredLevel(declared: unknown): number {
  if (declared === undefined) return 1;
  const known = isObject(declared) && Object.keys(declared).every((k) => k === "level" || k === "recoveryCommitment");
  if (!known || ![1, 2, 3].includes(declared.level)) throw new Error("malformed keyAssurance");
  const commitment: unknown = declared.recoveryCommitment;
  if (commitment !== undefined && (declared.level !== 3 || !isCommitment(commitment))) throw new Error("malformed keyAssurance");
  return declared.level;
}

/** One commitment, or `{threshold, commitments}`. */
function isCommitment(v: unknown): boolean {
  if (typeof v === "string") return true;
  return (
    isObject(v) &&
    Object.keys(v).every((k) => k === "threshold" || k === "commitments") &&
    Number.isSafeInteger(v.threshold) &&
    v.threshold >= 0 &&
    Array.isArray(v.commitments) &&
    v.commitments.every((c) => typeof c === "string")
  );
}

/**
 * Throws unless the key `methodId` (absolute) may sign a decision of the identity whose DID document is `document`. Where the
 * identity separates its keys by role, or declares level 2 or 3, only an `operational` key may. An `authenticator` key never may.
 */
export function requireApproverMethod(document: DidDocument, methodId: string): void {
  const { keyAssurance, keyRoles } = document as Json;
  const level = declaredLevel(keyAssurance);
  if (keyRoles !== undefined && !isObject(keyRoles)) throw new Error("malformed keyRoles");
  const roles: Json = keyRoles ?? {};
  if (idsOf(document, roles, "authenticator").includes(methodId)) throw new Error("a passkey does not sign a document");
  const separates = level > 1 || SEPARATING_ROLES.some((role) => Object.hasOwn(roles, role));
  if (separates && !idsOf(document, roles, "operational").includes(methodId)) throw new Error("not an operational key");
}
