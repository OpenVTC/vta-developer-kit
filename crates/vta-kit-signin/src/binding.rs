//! Binding an `auth/oob` request to the browser that started it (design note section 3.4, the binding rule).
//!
//! The browser holds the binding cookie ([`crate::cookie::BIND_COOKIE`]), set when the sign-in page was served. Three
//! points use it:
//!
//! 1. the door, before dispatch: [`may_start_request`] refuses a `request` unless the connection carries a binding cookie
//!    that no live request already uses;
//! 2. `audit(stage = "requested")`: [`bind`] writes the binding (one per request and one per cookie, in one step);
//! 3. `complete`: [`bound_to_this_browser`] requires the cookie on the `redeem` connection to be the one the request was
//!    bound to.
//!
//! Every failure is a refusal: a request that was never bound can never get a session.

use vti_common::error::AppError;
use vti_oob_server::HttpContext;

use crate::cookie::{BIND_COOKIE, is_bind_secret};
use crate::store::{SigninStore, digest};

/// Why the door refuses a `request`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Refusal {
    /// The connection carries no binding cookie, or one that is not shaped like one.
    NoBinding,
    /// A live request is already bound to this cookie.
    AlreadyStarted,
}

/// The binding secret the connection's cookie holds, if it holds a well-formed one.
pub fn bind_secret(http: &HttpContext) -> Option<&str> {
    http.cookie(BIND_COOKIE).filter(|v| is_bind_secret(v))
}

/// The door's fast refusal for a `request`. The compare-and-set in [`bind`] is what makes one binding per cookie hold; this
/// keeps the library from creating a request that could never get a session.
pub async fn may_start_request(
    store: &dyn SigninStore,
    http: &HttpContext,
    now: u64,
) -> Result<Result<(), Refusal>, AppError> {
    let Some(secret) = bind_secret(http) else {
        return Ok(Err(Refusal::NoBinding));
    };
    if store.bind_in_use(&digest(secret), now).await? {
        return Ok(Err(Refusal::AlreadyStarted));
    }
    Ok(Ok(()))
}

/// At `audit(stage = "requested")`: bind `request_id` to the connection's cookie until `expires_at`. `true` when this call
/// made the binding. `false` (fail closed: the request can never get a session) when there is no connection, no cookie, or
/// a binding already exists.
pub async fn bind(
    store: &dyn SigninStore,
    http: Option<&HttpContext>,
    request_id: &str,
    expires_at: u64,
    now: u64,
) -> Result<bool, AppError> {
    let Some(secret) = http.and_then(bind_secret) else {
        return Ok(false);
    };
    store.bind(request_id, &digest(secret), expires_at, now).await
}

/// At `complete`: whether the `redeem` connection's cookie is the one `request_id` was bound to. A missing cookie, a
/// different one and a missing binding are all `false`.
pub async fn bound_to_this_browser(
    store: &dyn SigninStore,
    http: &HttpContext,
    request_id: &str,
    now: u64,
) -> Result<bool, AppError> {
    let Some(secret) = bind_secret(http) else {
        return Ok(false);
    };
    let Some(bound) = store.bound(request_id, now).await? else {
        return Ok(false);
    };
    Ok(bound == digest(secret))
}
