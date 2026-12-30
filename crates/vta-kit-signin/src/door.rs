//! The HTTP door: the trust-task endpoint, the sign-in page, its assets, the QR image, `me` and `logout`.
//!
//! The door is built on the receive pipeline of `vti-trust-task-server` ([`vti_trust_task_server::Spine`]) because it
//! must read the binding cookie there and put it on the [`HttpContext`] (design note section 3.4). What it adds:
//!
//! - an [`HttpContext`] with the client address, `User-Agent`, `Origin`, `Host` and the request's cookies (two cookies of
//!   one name are refused);
//! - for a `request` document, a refusal before dispatch unless the connection carries a binding cookie no live request
//!   already uses;
//! - the library call inside [`HttpContext::scope`], so `audit` and `complete` see the connection;
//! - every response signed, `Cache-Control: no-store`, and the `Set-Cookie` values `complete` asked for;
//! - a 1 MB body cap.
//!
//! The sign-in page sets the binding cookie, fresh on every load.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use axum::Router;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::{Value, json};
use trust_tasks_rs::{RejectReason, TrustTask};
use vti_common::auth::session::now_epoch;
use vti_common::error::AppError;
use vti_oob_server::{HttpContext, OobRequest, URIS, record_key};
use vti_trust_task_server::reject::{reject_with, unsupported_type_or_version};
use vti_trust_task_server::spine::{BoxFuture, Dispatcher, SpineHooks};
use vti_trust_task_server::{ArrivalCtx, ProofVerifier, ResponseSigner, Spine, TrustTaskOutcome};

use crate::binding::{self, Refusal};
use crate::cookie::{self, BIND_COOKIE, SESSION_COOKIE};
use crate::host::{OnlyAudience, OobHost};
use crate::page::{self, Paths};
use crate::store::digest;

/// The body cap: 1 MB.
pub const MAX_BODY_BYTES: usize = 1024 * 1024;

/// The type URI of `auth/oob/request`, the one document the door checks the binding cookie for.
const REQUEST_TYPE: &str = "https://trusttasks.org/spec/auth/oob/request/0.2";

/// What the door needs besides the host.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct DoorConfig {
    /// The host a trigger link is built on (VTI-LNK-040), `link.trustoverip.org` unless the service runs its own.
    pub link_host: String,
    /// Where the pieces are served.
    pub paths: Paths,
    /// How long the binding cookie lasts, seconds. It must outlive a sign-in: a request, a claim and the decision.
    pub bind_cookie_secs: u64,
    /// Read the client address from the last `X-Forwarded-For` entry. Turn on only behind a proxy that sets it and strips
    /// what a client sends; otherwise a client chooses its own address. Off, the address is the socket's.
    pub trust_forwarded_for: bool,
}

impl Default for DoorConfig {
    fn default() -> Self {
        Self {
            link_host: vti_oob_server::DEFAULT_LINK_HOST.into(),
            paths: Paths::default(),
            bind_cookie_secs: 1800,
            trust_forwarded_for: false,
        }
    }
}

struct Door {
    host: OobHost,
    config: DoorConfig,
}

/// A router serving the whole sign-in surface for `host`. Merge it into the application's router, and serve it with
/// `into_make_service_with_connect_info::<SocketAddr>()` so the door sees client addresses.
pub fn router(host: OobHost, config: DoorConfig) -> Router {
    let paths = config.paths.clone();
    let door = Arc::new(Door { host, config });
    let script_path = format!("{}/signin.js", paths.assets.trim_end_matches('/'));
    let style_path = format!("{}/signin.css", paths.assets.trim_end_matches('/'));
    let qr_path = format!("{}{{id}}", paths.qr);
    Router::new()
        .route(&paths.door, post(trust_tasks))
        .route(&paths.page, get(page_route))
        .route(&script_path, get(script))
        .route(&style_path, get(style))
        .route(&qr_path, get(qr_route))
        .route(&paths.me, get(me))
        .route(&paths.logout, post(logout))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(door)
}

async fn script() -> Response {
    page::asset_response("text/javascript; charset=utf-8", page::SCRIPT)
}

async fn style() -> Response {
    page::asset_response("text/css; charset=utf-8", page::STYLE)
}

fn header_value(headers: &HeaderMap, name: header::HeaderName) -> Option<String> {
    headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string)
}

fn client_ip(door: &Door, request_headers: &HeaderMap, peer: Option<IpAddr>) -> IpAddr {
    let forwarded = door
        .config
        .trust_forwarded_for
        .then(|| {
            request_headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .next_back()
                .and_then(|last| last.trim().parse::<IpAddr>().ok())
        })
        .flatten();
    forwarded.or(peer).unwrap_or(IpAddr::from([0, 0, 0, 0]))
}

fn peer_of(request: &Request) -> Option<IpAddr> {
    request.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip())
}

/// The cookies of a request, or `None` when two share a name.
fn cookies_of(headers: &HeaderMap, ip: IpAddr) -> Option<Arc<HttpContext>> {
    let cookie_headers: Vec<&str> = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    HttpContext::with_cookies(
        ip,
        header_value(headers, header::USER_AGENT),
        header_value(headers, header::ORIGIN),
        header_value(headers, header::HOST),
        cookie_headers,
    )
    .ok()
}

/// `GET <page>`: the sign-in page, with a fresh binding cookie.
async fn page_route(State(door): State<Arc<Door>>) -> Response {
    let s = door.host.settings();
    let html = page::page_html(
        &s.service_name,
        &s.service_did,
        &door.config.link_host,
        &door.config.paths,
    );
    let mut response = page::page_response(html);
    let value = cookie::set_cookie(BIND_COOKIE, &cookie::new_bind_secret(), door.config.bind_cookie_secs);
    if let Ok(v) = HeaderValue::from_str(&value) {
        response.headers_mut().append(header::SET_COOKIE, v);
    }
    response
}

/// `POST <door>`.
async fn trust_tasks(State(door): State<Arc<Door>>, request: Request) -> Response {
    let peer = peer_of(&request);
    let (parts, body) = request.into_parts();
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(body) => body,
        Err(_) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
    };
    let ip = client_ip(&door, &parts.headers, peer);
    let Some(http) = cookies_of(&parts.headers, ip) else {
        // Which cookie counts is a guess: refuse without a context.
        let mut response = vti_trust_task_server::reject::unrouted_error_response(
            RejectReason::MalformedRequest {
                reason: "the request carries two cookies of one name".into(),
            }
            .into(),
        )
        .into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    };

    let pipeline = Pipeline { host: &door.host };
    let spine = Spine::new(
        &pipeline,
        &pipeline,
        &pipeline,
        door.host.accepted_ids_store(),
        &pipeline,
    )
    .with_freshness(vti_oob_server::OobHost::freshness_policy(&door.host))
    .with_signer(Some(&pipeline));

    let outcome = match request_precheck(&door, &http, &body).await {
        Some(refused) => spine.sign(refused).await,
        None => HttpContext::scope(http.clone(), spine.receive(&ArrivalCtx::rest(), &body)).await,
    };
    finish(outcome, http.take_cookies())
}

/// The refusal for a `request` that may not start a sign-in, or `None` for every other document and for a `request` that
/// may.
async fn request_precheck(door: &Door, http: &HttpContext, body: &[u8]) -> Option<TrustTaskOutcome> {
    let doc: TrustTask<Value> = serde_json::from_slice(body).ok()?;
    if doc.type_uri.for_routing().to_string() != REQUEST_TYPE {
        return None;
    }
    let refuse = |reason: &str| {
        Some(reject_with(
            &doc,
            RejectReason::PermissionDenied { reason: reason.into() },
        ))
    };
    match binding::may_start_request(&**door.host.store(), http, now_epoch()).await {
        Err(e) => Some(reject_with(&doc, RejectReason::InternalError { reason: e.to_string() })),
        Ok(Err(Refusal::NoBinding)) => refuse("this sign-in was not started from the service's sign-in page"),
        Ok(Err(Refusal::AlreadyStarted)) => refuse("this page already started a sign-in"),
        Ok(Ok(())) => None,
    }
}

/// The HTTP response for an outcome, with the cookies a handler asked for.
fn finish(outcome: TrustTaskOutcome, set_cookies: Vec<String>) -> Response {
    let mut response = outcome.into_response();
    // `auth/oob/*` responses carry a sign-in's state and a session: never cached.
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for cookie in set_cookies {
        match HeaderValue::from_str(&cookie) {
            Ok(value) => {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
            Err(_) => {
                tracing::error!("a Set-Cookie value was not a valid header; sign-in fails closed");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    response
}

/// `GET <me>`: the persona DID of the session the browser's cookie names, or 401.
async fn me(State(door): State<Arc<Door>>, request: Request) -> Response {
    let ip = client_ip(&door, request.headers(), peer_of(&request));
    let session = match cookies_of(request.headers(), ip)
        .as_deref()
        .and_then(|h| h.cookie(SESSION_COOKIE))
    {
        Some(id) => door.host.session(id).await,
        None => Ok(None),
    };
    let mut response = match session {
        Ok(Some(s)) => axum::Json(json!({ "did": s.did, "endsAt": s.ends_at })).into_response(),
        Ok(None) => StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `POST <logout>`: end the session the browser's cookie names, and clear the cookie.
async fn logout(State(door): State<Arc<Door>>, request: Request) -> Response {
    let ip = client_ip(&door, request.headers(), peer_of(&request));
    if let Some(id) = cookies_of(request.headers(), ip)
        .as_deref()
        .and_then(|h| h.cookie(SESSION_COOKIE))
        .filter(|v| cookie::is_session_id(v))
        && let Err(e) = door.host.store().delete_session(&digest(id)).await
    {
        tracing::error!(error = %e, "could not end a session");
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&cookie::clear_cookie(SESSION_COOKIE)) {
        headers.append(header::SET_COOKIE, v);
    }
    response
}

/// `GET <qr><id>`: the trigger link of a request the service holds and no wallet has claimed, as an SVG. Anything else is
/// `404` with no body that tells held from unknown.
async fn qr_route(State(door): State<Arc<Door>>, Path(id): Path<String>) -> Response {
    use vti_oob_server::OobHost as _;
    let not_found = || StatusCode::NOT_FOUND.into_response();
    if !page::is_request_id(&id) {
        return not_found();
    }
    let row = match door
        .host
        .records()
        .get::<OobRequest<OnlyAudience>>(record_key(&id))
        .await
    {
        Ok(row) => row,
        Err(e) => {
            tracing::error!(error = %e, "could not read an auth/oob request for its QR code");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let Some(link) = row.as_ref().and_then(|r| {
        page::link_for(
            &door.config.link_host,
            &door.host.settings().service_did,
            r,
            now_epoch(),
        )
    }) else {
        return not_found();
    };
    match page::qr_svg(&link) {
        Ok(svg) => {
            let mut response = ([(header::CONTENT_TYPE, "image/svg+xml")], svg).into_response();
            let headers = response.headers_mut();
            // The image is tied to a request that ends: never cached. Opened directly, the document may run nothing.
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            headers.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'"),
            );
            response
        }
        Err(e) => {
            tracing::error!(error = %e, "could not render a sign-in QR code");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// The service's pieces of the receive pipeline.
struct Pipeline<'a> {
    host: &'a OobHost,
}

impl vti_trust_task_server::SpecPolicySource for Pipeline<'_> {
    fn spec_policy_for(&self, type_uri: &str) -> Option<trust_tasks_rs::SpecPolicy> {
        // Only the six served tasks: anything else is `unsupportedType`.
        URIS.contains(&type_uri)
            .then(|| vti_specs_core::schema_index::spec_policy_for(type_uri))
            .flatten()
    }
}

#[async_trait::async_trait]
impl SpineHooks for Pipeline<'_> {
    async fn recipient(&self) -> Option<String> {
        Some(self.host.settings().service_did.clone())
    }

    async fn before_proof(&self, doc: &TrustTask<Value>, type_uri: &str) -> Option<TrustTaskOutcome> {
        if !URIS.contains(&type_uri) {
            return Some(unsupported_type_or_version(
                doc,
                type_uri,
                URIS.iter().copied(),
                "this sign-in service",
            ));
        }
        // The signer must be an Ed25519 `did:key` (T21).
        vti_oob_server::precheck(doc, type_uri)
    }
}

#[async_trait::async_trait]
impl ProofVerifier for Pipeline<'_> {
    async fn verify(&self, received: &Value, _type_uri: &str) -> Result<String, AppError> {
        self.host.crypto().verify_authentication(received).await
    }
}

impl Dispatcher for Pipeline<'_> {
    fn dispatch<'a>(
        &'a self,
        ctx: &'a ArrivalCtx,
        doc: TrustTask<Value>,
        type_uri: &'a str,
        _received: Arc<Value>,
    ) -> BoxFuture<'a, TrustTaskOutcome> {
        Box::pin(async move {
            // The spine verified the proof against `issuer`; `precheck` required one.
            let signer = ctx.verified_signer.clone().unwrap_or_default();
            match vti_oob_server::dispatch(self.host, doc.clone(), type_uri, signer).await {
                Some(outcome) => outcome,
                None => unsupported_type_or_version(&doc, type_uri, URIS.iter().copied(), "this sign-in service"),
            }
        })
    }
}

#[async_trait::async_trait]
impl ResponseSigner for Pipeline<'_> {
    async fn sign_response_document(&self, doc: &mut Value) -> Result<(), AppError> {
        self.host.crypto().sign_response(doc).await
    }
}
