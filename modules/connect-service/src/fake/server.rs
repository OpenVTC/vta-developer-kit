//! The fake VTA's HTTP face: `/wire/*` is what the service talks to, `/control/*` is what a test drives. Loopback only.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use super::vta::FakeVta;

type Vta = State<Arc<FakeVta>>;
type Reply = (StatusCode, axum::Json<Value>);

fn ok(v: Value) -> Reply {
    (StatusCode::OK, axum::Json(v))
}

fn bad(why: &str) -> Reply {
    (StatusCode::BAD_REQUEST, axum::Json(json!({ "error": why })))
}

fn down() -> Reply {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        axum::Json(json!({ "error": "unreachable" })),
    )
}

async fn exchange(State(v): Vta, axum::Json(doc): axum::Json<Value>) -> Reply {
    match v.answer(&doc).await {
        Ok(Some(reply)) => ok(reply),
        Ok(None) => down(),
        Err(why) => bad(&why),
    }
}

async fn send(State(v): Vta, axum::Json(doc): axum::Json<Value>) -> Reply {
    if !v.reachable() {
        return down();
    }
    v.receive_ack(&doc);
    ok(json!({}))
}

async fn inbound(State(v): Vta, Query(q): Query<HashMap<String, String>>) -> Reply {
    if !v.reachable() {
        return down();
    }
    let wait = q.get("wait").and_then(|w| w.parse::<u64>().ok()).unwrap_or(1).min(5);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
    loop {
        let pushed = v.pushed.notified();
        if let Some(doc) = v.take_inbound() {
            return ok(json!({ "document": doc }));
        }
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return ok(json!({ "document": null }));
        }
        let _ = tokio::time::timeout(left.min(Duration::from_millis(250)), pushed).await;
    }
}

async fn clock(State(v): Vta) -> Reply {
    ok(json!({ "nowMs": v.now_ms() }))
}

fn index(b: &Value) -> Result<usize, Reply> {
    b["index"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .ok_or_else(|| bad("no index"))
}

async fn decide(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    let (Ok(i), Some(d)) = (index(&b), b["decision"].as_str()) else {
        return bad("index and decision");
    };
    if let Some(seconds) = b["expiresInSeconds"].as_u64()
        && let Err(e) = v.keep_for(i, seconds)
    {
        return bad(&e);
    }
    v.decide(i, d).map_or_else(|e| bad(&e), |()| ok(json!({})))
}

async fn revoke(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    let Ok(i) = index(&b) else { return bad("no index") };
    let id = match v.revoke(i).await {
        Ok(id) => id,
        Err(e) => return bad(&e),
    };
    if b["wait"] == json!(false) {
        return ok(json!({ "acknowledged": false }));
    }
    // Return once the client has acknowledged the notice, so a test reads the state the notice leaves.
    for _ in 0..200 {
        if v.acknowledged(&id) {
            return ok(json!({ "acknowledged": true }));
        }
        let acked = v.acked.notified();
        let _ = tokio::time::timeout(Duration::from_millis(50), acked).await;
    }
    ok(json!({ "acknowledged": false }))
}

async fn advance(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    v.advance(b["seconds"].as_u64().unwrap_or_default());
    ok(json!({}))
}

async fn fail_next(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    // The interface's code, as the provider says it on the wire.
    let wire = match b["code"].as_str() {
        Some("invalid-token") => "hcp:invalidToken",
        Some("credential-invalid") => "credentialInvalid",
        Some("subject-unavailable" | "rate-limited") => "unavailable",
        Some("unsupported-version") => "unsupportedVersion",
        // What a VTA says when it refuses a renewal for good: these have no code of their own in the interface.
        Some("renewalLapsed") => "renewalLapsed",
        Some("grantExpired") => "grantExpired",
        Some("permissionDenied") => "permissionDenied",
        _ => return bad("an unknown code"),
    };
    v.fail_next(wire);
    ok(json!({}))
}

/// `code` is the VTA's own, as it is on the wire.
async fn fail_next_request(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    let Some(code) = b["code"].as_str() else {
        return bad("no code");
    };
    v.fail_next_request(code);
    ok(json!({}))
}

async fn reachable(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    v.set_reachable(b["value"].as_bool().unwrap_or(true));
    ok(json!({}))
}

async fn directive(State(v): Vta, axum::Json(b): axum::Json<Value>) -> Reply {
    let (Ok(i), Some(t)) = (index(&b), b["text"].as_str()) else {
        return bad("index and text");
    };
    v.add_directive(i, t).map_or_else(|e| bad(&e), |()| ok(json!({})))
}

async fn state(State(v): Vta) -> Reply {
    ok(
        json!({ "tokens": v.issued_tokens(), "writes": v.writes(), "requests": v.requests(), "held": v.held(), "did": v.did }),
    )
}

/// Serve `vta` on `addr` (loopback). Answers the bound address and the task.
pub async fn start(vta: Arc<FakeVta>, addr: SocketAddr) -> std::io::Result<(SocketAddr, JoinHandle<()>)> {
    if !addr.ip().is_loopback() {
        return Err(std::io::Error::other("the fake VTA serves loopback only"));
    }
    let listener = TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let router = Router::new()
        .route("/wire/exchange", post(exchange))
        .route("/wire/send", post(send))
        .route("/wire/inbound", get(inbound))
        .route("/clock", get(clock))
        .route("/control/decide", post(decide))
        .route("/control/revoke", post(revoke))
        .route("/control/advance", post(advance))
        .route("/control/failNext", post(fail_next))
        .route("/control/failNextRequest", post(fail_next_request))
        .route("/control/setReachable", post(reachable))
        .route("/control/addDirective", post(directive))
        .route("/control/state", get(state))
        .with_state(vta);
    Ok((
        bound,
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        }),
    ))
}
