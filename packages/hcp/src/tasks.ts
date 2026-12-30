/**
 * The Trust Tasks the client sends and reads, and what their answers mean in the interface's terms. Every Type URI comes
 * from the published package's pinned version, never a literal; nothing here is part of the kit's public surface.
 */
import { createHash } from "node:crypto";

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import * as create from "@openvtc/trust-tasks/hcp/entries/create/0.2/payload";
import * as get from "@openvtc/trust-tasks/hcp/entries/get/0.3/payload";
import * as query from "@openvtc/trust-tasks/hcp/entries/query/0.1/payload";
import * as revise from "@openvtc/trust-tasks/hcp/entries/revise/0.3/payload";
import * as withdraw from "@openvtc/trust-tasks/hcp/entries/withdraw/0.3/payload";
import * as fetchRequest01 from "@openvtc/trust-tasks/hcp/grants/fetch-request/0.1/payload";
import * as fetchRequest from "@openvtc/trust-tasks/hcp/grants/fetch-request/0.2/payload";
import * as issued from "@openvtc/trust-tasks/hcp/grants/issued/0.1/payload";
import * as readOwn from "@openvtc/trust-tasks/hcp/grants/read-own/0.1/payload";
import * as renew from "@openvtc/trust-tasks/hcp/grants/renew/0.1/payload";
import * as relinquish from "@openvtc/trust-tasks/hcp/grants/relinquish/0.1/payload";
import * as request from "@openvtc/trust-tasks/hcp/grants/request/0.3/payload";
import * as revoked from "@openvtc/trust-tasks/hcp/grants/revoked/0.1/payload";
import * as sharesReport from "@openvtc/trust-tasks/hcp/shares/report/0.1/payload";
import * as taskError from "@openvtc/trust-tasks/trust-task-error/0.6/payload";
import * as nextStep from "@openvtc/trust-tasks/trust-task-next-step/0.1/payload";

import { HcpError, type ErrorCode } from "@vta-developer-kit/interface";

export const URI = {
  request: request.TYPE_URI,
  query: query.TYPE_URI,
  get: get.TYPE_URI,
  create: create.TYPE_URI,
  revise: revise.TYPE_URI,
  withdraw: withdraw.TYPE_URI,
  readOwn: readOwn.TYPE_URI,
  relinquish: relinquish.TYPE_URI,
  renew: renew.TYPE_URI,
  report: sharesReport.TYPE_URI,
  revoked: revoked.TYPE_URI,
  fetchRequest: fetchRequest.TYPE_URI,
  /** The earlier fetch, which the Rust client still pins; read and answered in its own version. */
  fetchRequestV01: fetchRequest01.TYPE_URI,
  issued: issued.TYPE_URI,
  /** The version the kit sends. To read one, use `isErrorType`. */
  error: taskError.TYPE_URI,
  nextStep: nextStep.TYPE_URI,
} as const;

/** The schema each reply must satisfy, by its `type`. */
const REPLY_SCHEMAS: Record<string, object> = {
  [request.RESPONSE_TYPE_URI]: request.RESPONSE_PAYLOAD_SCHEMA,
  [query.RESPONSE_TYPE_URI]: query.RESPONSE_PAYLOAD_SCHEMA,
  [get.RESPONSE_TYPE_URI]: get.RESPONSE_PAYLOAD_SCHEMA,
  [create.RESPONSE_TYPE_URI]: create.RESPONSE_PAYLOAD_SCHEMA,
  [revise.RESPONSE_TYPE_URI]: revise.RESPONSE_PAYLOAD_SCHEMA,
  [withdraw.RESPONSE_TYPE_URI]: withdraw.RESPONSE_PAYLOAD_SCHEMA,
  [readOwn.RESPONSE_TYPE_URI]: readOwn.RESPONSE_PAYLOAD_SCHEMA,
  [relinquish.RESPONSE_TYPE_URI]: relinquish.RESPONSE_PAYLOAD_SCHEMA,
  [renew.RESPONSE_TYPE_URI]: renew.RESPONSE_PAYLOAD_SCHEMA,
  [sharesReport.RESPONSE_TYPE_URI]: sharesReport.RESPONSE_PAYLOAD_SCHEMA,
  [nextStep.TYPE_URI]: nextStep.PAYLOAD_SCHEMA,
};
const REQUEST_SCHEMAS: Record<string, object> = {
  [request.TYPE_URI]: request.PAYLOAD_SCHEMA,
  [query.TYPE_URI]: query.PAYLOAD_SCHEMA,
  [get.TYPE_URI]: get.PAYLOAD_SCHEMA,
  [create.TYPE_URI]: create.PAYLOAD_SCHEMA,
  [revise.TYPE_URI]: revise.PAYLOAD_SCHEMA,
  [withdraw.TYPE_URI]: withdraw.PAYLOAD_SCHEMA,
  [readOwn.TYPE_URI]: readOwn.PAYLOAD_SCHEMA,
  [relinquish.TYPE_URI]: relinquish.PAYLOAD_SCHEMA,
  [renew.TYPE_URI]: renew.PAYLOAD_SCHEMA,
  [sharesReport.TYPE_URI]: sharesReport.PAYLOAD_SCHEMA,
  [revoked.TYPE_URI]: revoked.PAYLOAD_SCHEMA,
};

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
const compiled = new WeakMap<object, ReturnType<typeof ajv.compile>>();

function valid(schema: object, payload: unknown): boolean {
  let v = compiled.get(schema);
  if (v === undefined) {
    v = ajv.compile(schema);
    compiled.set(schema, v);
  }
  return v(payload) === true;
}

/** Whether a request payload satisfies its pinned schema. Errors are not returned: they could quote the token. */
export function requestIsValid(type: string, payload: unknown): boolean {
  const schema = REQUEST_SCHEMAS[type];
  return schema !== undefined && valid(schema, payload);
}

const ERROR_FAMILY = taskError.TYPE_URI.slice(0, taskError.TYPE_URI.lastIndexOf("/") + 1);

/**
 * Whether a Type URI is `trust-task-error`, in any version. A VTA answers in the version it was built with, and a version
 * the kit does not know is still a refusal.
 */
export function isErrorType(type: unknown): boolean {
  return typeof type === "string" && type.startsWith(ERROR_FAMILY) && /^\d+\.\d+$/.test(type.slice(ERROR_FAMILY.length));
}

/**
 * Whether an error's payload holds what the kit reads, whatever its version: a `code`, and a `retryAfter` that is text if
 * there is one. A pinned schema would refuse the codes and members that later versions add.
 */
function errorIsReadable(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const { code, retryAfter } = payload as { code?: unknown; retryAfter?: unknown };
  return typeof code === "string" && code !== "" && (retryAfter === undefined || typeof retryAfter === "string");
}

/** Whether a reply's payload satisfies the schema for its type; an error only has to be readable. Unknown types are not valid. */
export function replyIsValid(type: string, payload: unknown): boolean {
  if (isErrorType(type)) return errorIsReadable(payload);
  const schema = REPLY_SCHEMAS[type];
  return schema !== undefined && valid(schema, payload);
}

/** The code's last segment: `hcp:invalidToken` and `hcp/grants/request:invalidToken` both read `invalidToken`. */
function tail(code: string): string {
  return code.split(/[:/]/).pop() ?? code;
}

/** What a trust-task-error means to the caller. `retryAfterSeconds` is computed from the error's RFC 3339 instant. */
export function errorCodeOf(payload: { code: string; retryAfter?: string }): ErrorCode {
  switch (tail(payload.code)) {
    case "malformedRequest":
      return "malformed-request";
    case "invalidToken":
      return "invalid-token";
    case "permissionDenied":
      return "scope-denied";
    case "idConflict":
    case "idempotencyConflict":
    case "idempotencyKeyReused":
      return "idempotency-conflict";
    case "versionConflict":
      return "version-conflict";
    case "credentialInvalid":
      return "credential-invalid";
    case "unavailable":
      return payload.retryAfter !== undefined ? "rate-limited" : "subject-unavailable";
    case "unsupportedVersion":
    case "unsupportedType":
      return "unsupported-version";
    default:
      return "subject-unavailable";
  }
}

/** Whether a refusal says the grant was revoked (otherwise it ran out: `grantExpired`, `renewalLapsed`). */
export function isRevocationCode(payload: { code: string }): boolean {
  return /revoked/i.test(tail(payload.code)) || isInvalidToken(payload);
}
/**
 * Whether a refusal of a renewal, or of the check of a restored grant, says the grant is gone: revoked, run out, or none of
 * this client's. Every other refusal, `unavailable`, one marked `retryable` and a code the kit does not know among them, is
 * about this attempt and says nothing about the grant.
 */
export function saysGrantIsGone(payload: { code: string; retryable?: unknown }): boolean {
  if (isRevocationCode(payload)) return true;
  const code = tail(payload.code);
  if (code === "grantExpired" || code === "renewalLapsed") return true;
  return code === "permissionDenied" && payload.retryable !== true;
}
/**
 * Whether a refusal of a held request asked again leaves it held: the provider could not answer (`unavailable`,
 * `internalError`, `indeterminate`: the framework's codes for a failure on its own side), or says to ask again. Every other
 * one ends it, a code the kit does not know among them: no grant exists yet, and a request that can never succeed must not
 * look open for good.
 */
export function keepsHeldRequest(payload: { code: string; retryable?: unknown }): boolean {
  return payload.retryable === true || ["unavailable", "internalError", "indeterminate"].includes(tail(payload.code));
}
/**
 * What the caller reads of a request's refusal that is not the person's: `rate-limited` or `subject-unavailable` when it
 * passes (`keepsHeldRequest`); otherwise `malformed-request` or `unsupported-version` where the provider said that, and
 * `not-connected` (reason `denied`) for the rest.
 */
export function requestRefusal(payload: { code: string; retryable?: unknown; retryAfter?: string }, nowMs: number): HcpError {
  const error = toHcpError(payload, nowMs);
  if (keepsHeldRequest(payload)) return error.code === "rate-limited" ? error : new HcpError("subject-unavailable");
  if (error.code === "malformed-request" || error.code === "unsupported-version") return error;
  return new HcpError("not-connected", { reason: "denied" });
}
export function isInvalidToken(payload: { code: string }): boolean {
  return tail(payload.code) === "invalidToken";
}
export function isPermissionDenied(payload: { code: string }): boolean {
  return tail(payload.code) === "permissionDenied";
}

/** The error a trust-task-error becomes. The message is the kit's fixed one for the code; nothing is copied from it. */
export function toHcpError(payload: { code: string; retryAfter?: string }, nowMs: number): HcpError {
  const code = errorCodeOf(payload);
  if (code === "rate-limited" && payload.retryAfter !== undefined) {
    const at = Date.parse(payload.retryAfter);
    return new HcpError(code, { retryAfter: Number.isFinite(at) ? Math.max(0, Math.ceil((at - nowMs) / 1000)) : 0 });
  }
  return new HcpError(code);
}

/** A deterministic `urn:uuid` from text: the same idempotency key makes the same document id (HCP 9.6 via the task). */
export function uuidFrom(text: string): string {
  const h = createHash("sha256").update(text, "utf8").digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `urn:uuid:${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export const GENERAL_CONTEXT_PROFILE = "https://hcp.example/spec/profiles/general-context/2.0";
export const ENTRY_SCHEMA = "https://hcp.example/spec/entry/2.0";
export const AUTHORIZATION_TYPE = "https://hcp.example/spec/authorization/context-access";
