use std::fmt;

use serde::{Deserialize, Serialize};

/// Error codes (`spec/errors.json`). HCP's nine Core codes keep HCP's names; the other six are the kit's.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum ErrorCode {
    MalformedRequest,
    InvalidToken,
    ScopeDenied,
    IdempotencyConflict,
    VersionConflict,
    CredentialInvalid,
    SubjectUnavailable,
    RateLimited,
    UnsupportedVersion,
    NotSupported,
    Unreachable,
    Declined,
    Expired,
    Revoked,
    NotConnected,
}

impl ErrorCode {
    /// Every code, in the order of `spec/errors.json`.
    pub const ALL: [ErrorCode; 15] = [
        ErrorCode::MalformedRequest,
        ErrorCode::InvalidToken,
        ErrorCode::ScopeDenied,
        ErrorCode::IdempotencyConflict,
        ErrorCode::VersionConflict,
        ErrorCode::CredentialInvalid,
        ErrorCode::SubjectUnavailable,
        ErrorCode::RateLimited,
        ErrorCode::UnsupportedVersion,
        ErrorCode::NotSupported,
        ErrorCode::Unreachable,
        ErrorCode::Declined,
        ErrorCode::Expired,
        ErrorCode::Revoked,
        ErrorCode::NotConnected,
    ];

    /// The code as written in the specification.
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::MalformedRequest => "malformed-request",
            ErrorCode::InvalidToken => "invalid-token",
            ErrorCode::ScopeDenied => "scope-denied",
            ErrorCode::IdempotencyConflict => "idempotency-conflict",
            ErrorCode::VersionConflict => "version-conflict",
            ErrorCode::CredentialInvalid => "credential-invalid",
            ErrorCode::SubjectUnavailable => "subject-unavailable",
            ErrorCode::RateLimited => "rate-limited",
            ErrorCode::UnsupportedVersion => "unsupported-version",
            ErrorCode::NotSupported => "not-supported",
            ErrorCode::Unreachable => "unreachable",
            ErrorCode::Declined => "declined",
            ErrorCode::Expired => "expired",
            ErrorCode::Revoked => "revoked",
            ErrorCode::NotConnected => "not-connected",
        }
    }

    /// The one fixed message of the code. It is never built from the token or the request.
    pub fn message(self) -> &'static str {
        match self {
            ErrorCode::MalformedRequest => "The request is not valid.",
            ErrorCode::InvalidToken => "The grant is no longer accepted.",
            ErrorCode::ScopeDenied => "The request is not authorized.",
            ErrorCode::IdempotencyConflict => "The idempotency key was used with different content.",
            ErrorCode::VersionConflict => "The entry is not at the expected version.",
            ErrorCode::CredentialInvalid => "A credential in the entry did not verify.",
            ErrorCode::SubjectUnavailable => "The person's context is not available now.",
            ErrorCode::RateLimited => "Too many requests.",
            ErrorCode::UnsupportedVersion => "The provider does not support this version.",
            ErrorCode::NotSupported => "This is not supported by this client.",
            ErrorCode::Unreachable => "The provider could not be reached.",
            ErrorCode::Declined => "The person declined the request.",
            ErrorCode::Expired => "The grant or the request has expired.",
            ErrorCode::Revoked => "The grant was revoked.",
            ErrorCode::NotConnected => "There is no usable connection.",
        }
    }
}

/// Why a `not-connected` failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum Reason {
    Pending,
    Unconfirmed,
    Denied,
    Relinquished,
    UnknownConnection,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::Pending => "pending",
            Reason::Unconfirmed => "unconfirmed",
            Reason::Denied => "denied",
            Reason::Relinquished => "relinquished",
            Reason::UnknownConnection => "unknown-connection",
        }
    }
}

/// An error of the interface. It has nowhere to put an access token.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct HcpError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
}

impl HcpError {
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            message: code.message().to_owned(),
            reason: None,
            retry_after: None,
        }
    }

    pub fn not_connected(reason: Reason) -> Self {
        Self {
            reason: Some(reason),
            ..Self::new(ErrorCode::NotConnected)
        }
    }

    pub fn rate_limited(retry_after: u64) -> Self {
        Self {
            retry_after: Some(retry_after),
            ..Self::new(ErrorCode::RateLimited)
        }
    }
}

impl fmt::Display for HcpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for HcpError {}
