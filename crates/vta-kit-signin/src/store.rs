//! The record store the sign-in needs besides the `auth/oob` request rows: which browser each request is bound to, and
//! the sessions issued.
//!
//! [`SigninStore`] is the pluggable part: a service keeps these in its own database. [`MemoryStore`] is the one in this
//! crate, for tests, examples and a single process.
//!
//! The host never gives a store a secret. A binding is stored under the SHA-256 of the cookie's value and a session under
//! the SHA-256 of its id, so a copy of the store cannot be turned into a cookie ([`digest`]).

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vti_common::error::AppError;

/// A session the sign-in issued.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct SessionRecord {
    /// The persona DID that signed in: the identity the wallet made for this service.
    pub did: String,
    /// When the person approved, epoch seconds.
    pub auth_time: u64,
    /// When the session ends, epoch seconds.
    pub ends_at: u64,
}

impl SessionRecord {
    /// A record for `did`.
    pub fn new(did: String, auth_time: u64, ends_at: u64) -> Self {
        Self {
            did,
            auth_time,
            ends_at,
        }
    }
}

/// The lowercase hex SHA-256 of `secret`: what a store holds in place of a cookie value.
pub fn digest(secret: &str) -> String {
    Sha256::digest(secret.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Bindings and sessions. Every method is told `now` (epoch seconds) so an implementation need not read a clock, and may
/// drop what has ended.
#[async_trait::async_trait]
pub trait SigninStore: Send + Sync {
    /// Bind `request_id` to the browser whose cookie digests to `bind_digest`, until `expires_at`. The check and the write
    /// are one step: `true` only when neither the request nor the cookie was bound (and live) before. A second `request`
    /// for one cookie, or a second binding of one request, gets `false` and binds nothing.
    async fn bind(&self, request_id: &str, bind_digest: &str, expires_at: u64, now: u64) -> Result<bool, AppError>;

    /// The digest `request_id` is bound to, if the binding is live.
    async fn bound(&self, request_id: &str, now: u64) -> Result<Option<String>, AppError>;

    /// Whether a live binding already uses `bind_digest`.
    async fn bind_in_use(&self, bind_digest: &str, now: u64) -> Result<bool, AppError>;

    /// Store a session under `session_digest`.
    async fn put_session(&self, session_digest: &str, record: &SessionRecord) -> Result<(), AppError>;

    /// The session under `session_digest`, if it is live.
    async fn session(&self, session_digest: &str, now: u64) -> Result<Option<SessionRecord>, AppError>;

    /// Remove a session. Removing one that is not there is not an error.
    async fn delete_session(&self, session_digest: &str) -> Result<(), AppError>;
}

#[derive(Default)]
struct Inner {
    /// request id -> (cookie digest, expiry)
    by_request: HashMap<String, (String, u64)>,
    /// cookie digest -> (request id, expiry)
    by_cookie: HashMap<String, (String, u64)>,
    sessions: HashMap<String, SessionRecord>,
}

/// An in-memory [`SigninStore`]. Lost on restart.
#[derive(Default)]
pub struct MemoryStore {
    inner: Mutex<Inner>,
}

impl MemoryStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[async_trait::async_trait]
impl SigninStore for MemoryStore {
    async fn bind(&self, request_id: &str, bind_digest: &str, expires_at: u64, now: u64) -> Result<bool, AppError> {
        let mut inner = self.lock();
        inner.by_request.retain(|_, (_, exp)| *exp > now);
        inner.by_cookie.retain(|_, (_, exp)| *exp > now);
        if inner.by_request.contains_key(request_id) || inner.by_cookie.contains_key(bind_digest) {
            return Ok(false);
        }
        inner
            .by_request
            .insert(request_id.into(), (bind_digest.into(), expires_at));
        inner
            .by_cookie
            .insert(bind_digest.into(), (request_id.into(), expires_at));
        Ok(true)
    }

    async fn bound(&self, request_id: &str, now: u64) -> Result<Option<String>, AppError> {
        Ok(self
            .lock()
            .by_request
            .get(request_id)
            .filter(|(_, exp)| *exp > now)
            .map(|(d, _)| d.clone()))
    }

    async fn bind_in_use(&self, bind_digest: &str, now: u64) -> Result<bool, AppError> {
        Ok(self
            .lock()
            .by_cookie
            .get(bind_digest)
            .is_some_and(|(_, exp)| *exp > now))
    }

    async fn put_session(&self, session_digest: &str, record: &SessionRecord) -> Result<(), AppError> {
        self.lock().sessions.insert(session_digest.into(), record.clone());
        Ok(())
    }

    async fn session(&self, session_digest: &str, now: u64) -> Result<Option<SessionRecord>, AppError> {
        let mut inner = self.lock();
        inner.sessions.retain(|_, s| s.ends_at > now);
        Ok(inner.sessions.get(session_digest).cloned())
    }

    async fn delete_session(&self, session_digest: &str) -> Result<(), AppError> {
        self.lock().sessions.remove(session_digest);
        Ok(())
    }
}
