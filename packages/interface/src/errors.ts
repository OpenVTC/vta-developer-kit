/** Error codes (spec/errors.json). HCP's nine Core codes keep HCP's names; the other six are the kit's. */
export const ERROR_CODES = [
  "malformed-request",
  "invalid-token",
  "scope-denied",
  "idempotency-conflict",
  "version-conflict",
  "credential-invalid",
  "subject-unavailable",
  "rate-limited",
  "unsupported-version",
  "not-supported",
  "unreachable",
  "declined",
  "expired",
  "revoked",
  "not-connected",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Why a `not-connected` failed. */
export const REASONS = ["pending", "unconfirmed", "denied", "relinquished", "unknown-connection"] as const;
export type Reason = (typeof REASONS)[number];

/** One fixed message per code. A message is never built from the token or the request. */
export const MESSAGES: Record<ErrorCode, string> = {
  "malformed-request": "The request is not valid.",
  "invalid-token": "The grant is no longer accepted.",
  "scope-denied": "The request is not authorized.",
  "idempotency-conflict": "The idempotency key was used with different content.",
  "version-conflict": "The entry is not at the expected version.",
  "credential-invalid": "A credential in the entry did not verify.",
  "subject-unavailable": "The person's context is not available now.",
  "rate-limited": "Too many requests.",
  "unsupported-version": "The provider does not support this version.",
  "not-supported": "This is not supported by this client.",
  unreachable: "The provider could not be reached.",
  declined: "The person declined the request.",
  expired: "The grant or the request has expired.",
  revoked: "The grant was revoked.",
  "not-connected": "There is no usable connection.",
};

export class HcpError extends Error {
  readonly code: ErrorCode;
  readonly reason: Reason | undefined;
  readonly retryAfter: number | undefined;

  constructor(code: ErrorCode, opts: { reason?: Reason; retryAfter?: number } = {}) {
    super(MESSAGES[code]);
    this.name = "HcpError";
    this.code = code;
    this.reason = opts.reason;
    this.retryAfter = opts.retryAfter;
  }

  /** The error as plain data, for logs and the contract runner. */
  toJSON(): { code: ErrorCode; message: string; reason?: Reason; retryAfter?: number } {
    return {
      code: this.code,
      message: this.message,
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
      ...(this.retryAfter !== undefined ? { retryAfter: this.retryAfter } : {}),
    };
  }
}
