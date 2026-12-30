//! The local API: `POST /v1/<operation>`, JSON in and out, loopback only, a bearer secret on every call.
//!
//! A caller sees a connection id and the interface's own errors (`{"error": {"code", "message", ...}}`). A token is
//! nowhere in a response or a log line: the service logs the operation and the status, never a body.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use vta_kit_interface::{ErrorCode, HcpError};

use crate::config::{ConfigError, ServiceConfig, check_listen};
use crate::connector::Connector;

/// The largest request body the service reads.
const MAX_BODY: usize = 64 * 1024;
/// The longest an `onEvent` call waits for an event.
const MAX_WAIT_SECONDS: u64 = 30;

#[derive(Clone)]
struct App {
    connector: Arc<Connector>,
    secret_digest: [u8; 32],
}

fn digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

/// Whether `a` and `b` are equal, taking the same time whatever they hold.
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn status_of(code: ErrorCode) -> StatusCode {
    match code {
        ErrorCode::MalformedRequest => StatusCode::BAD_REQUEST,
        ErrorCode::InvalidToken | ErrorCode::Declined | ErrorCode::Expired | ErrorCode::Revoked => StatusCode::GONE,
        ErrorCode::ScopeDenied => StatusCode::FORBIDDEN,
        ErrorCode::IdempotencyConflict | ErrorCode::VersionConflict | ErrorCode::NotConnected => StatusCode::CONFLICT,
        ErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::NotSupported | ErrorCode::UnsupportedVersion => StatusCode::NOT_IMPLEMENTED,
        ErrorCode::Unreachable => StatusCode::BAD_GATEWAY,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

fn error_response(e: &HcpError) -> Response {
    (status_of(e.code), axum::Json(json!({ "error": e }))).into_response()
}

/// One fixed answer for a caller with no secret or the wrong one: nothing says which.
fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Bearer")],
        axum::Json(json!({ "error": { "code": "unauthorized", "message": "A bearer secret is required." } })),
    )
        .into_response()
}

/// Whether the `Host` header names a loopback address. A page in a browser that rebinds a name to `127.0.0.1` sends
/// its own name here, and is refused.
fn host_is_loopback(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else {
        return false;
    };
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or_default(),
        None => host.rsplit_once(':').map_or(host, |(h, _)| h),
    };
    name == "localhost" || name.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn authorized(app: &App, headers: &HeaderMap) -> bool {
    let presented = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    // Compared as digests, so the length of the secret is not told by the time the comparison takes.
    same(&digest(presented), &app.secret_digest) && !presented.is_empty()
}

async fn operation(State(app): State<App>, Path(op): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    if !host_is_loopback(&headers) || !authorized(&app, &headers) {
        tracing::warn!(op = %op.chars().take(32).collect::<String>(), "refused a caller");
        return unauthorized();
    }
    let parsed: Result<Value, _> = if body.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_slice(&body)
    };
    let Ok(parsed) = parsed else {
        return error_response(&HcpError::new(ErrorCode::MalformedRequest));
    };
    let result = match op.as_str() {
        "onEvent" => poll_events(&app, &parsed).await,
        "discover" => Ok(discovery(&app)),
        other => app.connector.call(other, &parsed).await,
    };
    match result {
        Ok(v) => {
            tracing::info!(op = %op.chars().take(32).collect::<String>(), status = 200, "served");
            axum::Json(v).into_response()
        }
        Err(e) => {
            tracing::info!(op = %op.chars().take(32).collect::<String>(), code = e.code.as_str(), "failed");
            error_response(&e)
        }
    }
}

/// What the service says of itself (design note section 3.1, rule 6): what it is and where end-to-end proof stops.
fn discovery(app: &App) -> Value {
    json!({
        "service": "vta-kit-connect",
        "apiVersion": "0.1",
        "application": app.connector.app_name(),
        "operations": ["requestAccess", "requestAccessPersistent", "waitForGrant", "query", "getEntry", "createEntry", "reviseEntry", "withdrawEntry",
                       "readGrant", "relinquish", "reportSharing", "confirm", "connections", "onEvent", "discover"],
        "module": true,
        "proofStopsAt": "service",
        "proof": "This service verifies what the person's VTA signs and tells the application what it concluded. The \
                  application trusts the service and the loopback socket; it holds no proof of its own. A person's keys \
                  stay in their VTA.",
        "persistentGrants": true,
        "native": "A language with a native library does not use this service.",
    })
}

/// `onEvent`: events after a cursor, waiting up to `waitSeconds` for one. With no cursor, a subscription starts: it
/// answers the newest cursor and no events.
async fn poll_events(app: &App, body: &Value) -> Result<Value, HcpError> {
    let log = app.connector.events().clone();
    let Some(after) = body.get("after").and_then(Value::as_u64) else {
        return Ok(json!({ "events": [], "cursor": log.cursor() }));
    };
    let wait = body
        .get("waitSeconds")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(MAX_WAIT_SECONDS);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
    loop {
        let waiting = log.notified();
        app.connector.sweep().await;
        let (events, cursor) = log.after(after);
        if !events.is_empty() || tokio::time::Instant::now() >= deadline {
            return Ok(json!({ "events": events, "cursor": cursor }));
        }
        let _ = tokio::time::timeout(
            Duration::from_secs(1).min(deadline - tokio::time::Instant::now()),
            waiting,
        )
        .await;
    }
}

/// A running service.
pub struct ServerHandle {
    /// The address it listens on.
    pub addr: SocketAddr,
    server: JoinHandle<()>,
    sweeper: JoinHandle<()>,
    connector: Arc<Connector>,
}

impl ServerHandle {
    /// Stop serving and close the clients. Kept grants stay kept.
    pub async fn stop(self) {
        self.server.abort();
        self.sweeper.abort();
        let _ = self.server.await;
        self.connector.shutdown().await;
    }

    /// The connector behind the API.
    pub fn connector(&self) -> &Arc<Connector> {
        &self.connector
    }
}

/// Start serving `connector` as `config` says. Refuses a non-loopback address or a weak secret before it binds.
pub async fn serve(config: &ServiceConfig, connector: Arc<Connector>) -> Result<ServerHandle, ConfigError> {
    config.validate()?;
    let listener = TcpListener::bind(check_listen(config.listen)?)
        .await
        .map_err(|_| ConfigError::NotLoopback(config.listen))?;
    let addr = listener
        .local_addr()
        .map_err(|_| ConfigError::NotLoopback(config.listen))?;
    // The bound address is checked again: what the system chose must be loopback too.
    check_listen(addr)?;
    let app = App {
        connector: connector.clone(),
        secret_digest: digest(&config.secret),
    };
    let router = Router::new()
        .route("/v1/{op}", post(operation))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY))
        .with_state(app);
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let sweep = connector.clone();
    let sweeper = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            sweep.sweep().await;
        }
    });
    Ok(ServerHandle {
        addr,
        server,
        sweeper,
        connector,
    })
}
