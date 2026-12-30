//! The HTTP door end to end, through the router: the page sets the binding cookie, the `request` needs it, and a `redeem`
//! from another browser gets no session.

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, Response, header};
use common::*;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use vta_kit_signin::cookie::{BIND_COOKIE, SESSION_COOKIE};
use vta_kit_signin::door::{DoorConfig, router};
use vti_common::auth::session::now_epoch;

async fn app() -> (Router, Rig) {
    let rig = rig(None).await;
    (router(rig.host.clone(), DoorConfig::default()), rig)
}

async fn body(resp: Response<Body>) -> (axum::http::response::Parts, Vec<u8>) {
    let (parts, b) = resp.into_parts();
    (parts, b.collect().await.unwrap().to_bytes().to_vec())
}

async fn get(app: &Router, uri: &str, cookie: Option<&str>) -> (axum::http::response::Parts, Vec<u8>) {
    let mut r = Request::get(uri);
    if let Some(c) = cookie {
        r = r.header(header::COOKIE, c);
    }
    body(app.clone().oneshot(r.body(Body::empty()).unwrap()).await.unwrap()).await
}

async fn post_json(app: &Router, d: Value, cookie: Option<&str>) -> (Value, Vec<String>) {
    let mut r = Request::post("/v1/trust-tasks")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "signin.example.org")
        .header(header::ORIGIN, ORIGIN);
    if let Some(c) = cookie {
        r = r.header(header::COOKIE, c);
    }
    let (parts, bytes) = body(
        app.clone()
            .oneshot(r.body(Body::from(serde_json::to_vec(&d).unwrap())).unwrap())
            .await
            .unwrap(),
    )
    .await;
    let cookies = parts
        .headers
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|v| v.to_str().unwrap().to_string())
        .collect();
    assert_eq!(parts.headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
    (serde_json::from_slice(&bytes).unwrap_or(Value::Null), cookies)
}

fn request_doc(k_b: &str) -> Value {
    doc(
        k_b,
        "request",
        json!({ "purpose": "login", "mode": "scan" }),
        None,
        "authentication",
    )
}

#[tokio::test]
async fn the_page_sets_a_fresh_binding_cookie_with_the_attributes_and_strict_headers() {
    let (app, _rig) = app().await;
    let (p1, html) = get(&app, "/signin", None).await;
    let (p2, _) = get(&app, "/signin", None).await;
    let set =
        |p: &axum::http::response::Parts| p.headers.get(header::SET_COOKIE).unwrap().to_str().unwrap().to_string();
    let (c1, c2) = (set(&p1), set(&p2));
    assert!(c1.starts_with(&format!("{BIND_COOKIE}=")), "{c1}");
    for attr in ["Secure", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age="] {
        assert!(c1.contains(attr), "{attr} missing from {c1}");
    }
    assert!(!c1.contains("Domain"));
    assert_ne!(cookie_value(&c1), cookie_value(&c2), "fresh on every load");
    assert!(
        p1.headers
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("script-src 'self'")
    );
    let html = String::from_utf8(html).unwrap();
    assert!(html.contains(&format!("data-service-did=\"{SERVICE}\"")));
    // The script the page loads is served too.
    let (js, script) = get(&app, "/signin/signin.js", None).await;
    assert_eq!(js.status, 200);
    assert!(String::from_utf8(script).unwrap().contains("generateSessionKey"));
}

#[tokio::test]
async fn a_request_not_started_from_the_page_is_refused_and_one_page_starts_one_sign_in() {
    let (app, _rig) = app().await;
    let (none, cookies) = post_json(&app, request_doc(&did_key(31)), None).await;
    assert_eq!(code(&none), "permissionDenied", "{none}");
    assert!(cookies.is_empty());

    let header = bind_header(&vta_kit_signin::cookie::new_bind_secret());
    let (ok, _) = post_json(&app, request_doc(&did_key(32)), Some(&header)).await;
    assert!(ok["payload"]["requestId"].is_string(), "{ok}");
    let (twice, _) = post_json(&app, request_doc(&did_key(33)), Some(&header)).await;
    assert_eq!(code(&twice), "permissionDenied", "{twice}");

    // A cookie that is not shaped like a binding secret is no binding.
    let (junk, _) = post_json(&app, request_doc(&did_key(34)), Some(&bind_header("x"))).await;
    assert_eq!(code(&junk), "permissionDenied", "{junk}");

    // Two cookies of one name are refused outright.
    let (dup, _) = post_json(&app, request_doc(&did_key(35)), Some(&format!("{header}; {header}"))).await;
    assert_ne!(dup["payload"]["requestId"].as_str(), Some("x"));
    assert!(dup["payload"]["requestId"].is_null(), "{dup}");
}

#[tokio::test]
async fn a_sign_in_through_the_door_gives_a_session_only_to_the_browser_that_started_it() {
    let (app, _rig) = app().await;
    let (k_b, k_a) = (did_key(41), did_key(42));
    let secret = vta_kit_signin::cookie::new_bind_secret();
    let header = bind_header(&secret);

    let (r, _) = post_json(&app, request_doc(&k_b), Some(&header)).await;
    let id = r["payload"]["requestId"].as_str().expect("an id").to_string();

    // The QR image of a request nobody has claimed.
    let (qr, svg) = get(&app, &format!("/signin/qr/{id}"), None).await;
    assert_eq!(qr.status, 200);
    assert!(String::from_utf8(svg).unwrap().contains("</svg>"));
    assert_eq!(get(&app, "/signin/qr/AAAAAAAAAAAAAAAAAAAAAA", None).await.0.status, 404);

    // The wallet.
    let (s1, _) = post_json(
        &app,
        doc(&k_a, "claim", json!({ "requestId": id }), Some(&id), "authentication"),
        None,
    )
    .await;
    assert!(s1["payload"]["service"].is_object(), "{s1}");
    let redeem = |k: &str| doc(k, "redeem", json!({ "requestId": id }), None, "authentication");
    let (p, _) = post_json(&app, redeem(&k_b), Some(&header)).await;
    let number = p["payload"]["details"]["matchNumber"].as_str().unwrap().to_string();
    let identify = doc(
        ALICE,
        "identify",
        json!({ "requestId": id, "approverKey": k_a, "enteredNumber": number }),
        None,
        "authentication",
    );
    let (s2, _) = post_json(
        &app,
        doc(&k_a, "prove", json!({ "identify": identify }), None, "authentication"),
        None,
    )
    .await;
    assert_eq!(s2["payload"]["identifiedAs"], ALICE, "{s2}");
    let grant = doc(
        ALICE,
        "grant",
        json!({
            "requestId": id, "decision": "approve", "sessionKey": k_b, "approverKey": k_a,
            "origin": ORIGIN,
            "contextDigest": vti_oob_server::context_digest(&s2).unwrap(),
            "sessionEndsAt": vti_oob_server::rfc3339(now_epoch() + 600),
        }),
        None,
        "assertionMethod",
    );
    let (rs, _) = post_json(
        &app,
        doc(&k_a, "respond", json!({ "grant": grant }), None, "authentication"),
        None,
    )
    .await;
    assert_eq!(rs["payload"]["status"], "approved", "{rs}");

    // Another browser (no cookie) redeeming gets no session; the sign-in is spent.
    let (other, cookies) = post_json(&app, redeem(&k_b), None).await;
    assert_eq!(code(&other), "auth/oob:notAuthorized", "{other}");
    assert!(cookies.is_empty());

    // A second sign-in from the right browser, to show the cookie is what decides.
    let (k_b2, k_a2) = (did_key(43), did_key(44));
    let header2 = bind_header(&vta_kit_signin::cookie::new_bind_secret());
    let (r2, _) = post_json(&app, request_doc(&k_b2), Some(&header2)).await;
    let id2 = r2["payload"]["requestId"].as_str().unwrap().to_string();
    post_json(
        &app,
        doc(
            &k_a2,
            "claim",
            json!({ "requestId": id2 }),
            Some(&id2),
            "authentication",
        ),
        None,
    )
    .await;
    let redeem2 = |k: &str| doc(k, "redeem", json!({ "requestId": id2 }), None, "authentication");
    let (p2, _) = post_json(&app, redeem2(&k_b2), Some(&header2)).await;
    let number2 = p2["payload"]["details"]["matchNumber"].as_str().unwrap().to_string();
    let identify2 = doc(
        ALICE,
        "identify",
        json!({ "requestId": id2, "approverKey": k_a2, "enteredNumber": number2 }),
        None,
        "authentication",
    );
    let (s22, _) = post_json(
        &app,
        doc(&k_a2, "prove", json!({ "identify": identify2 }), None, "authentication"),
        None,
    )
    .await;
    let grant2 = doc(
        ALICE,
        "grant",
        json!({
            "requestId": id2, "decision": "approve", "sessionKey": k_b2, "approverKey": k_a2, "origin": ORIGIN,
            "contextDigest": vti_oob_server::context_digest(&s22).unwrap(),
            "sessionEndsAt": vti_oob_server::rfc3339(now_epoch() + 600),
        }),
        None,
        "assertionMethod",
    );
    post_json(
        &app,
        doc(&k_a2, "respond", json!({ "grant": grant2 }), None, "authentication"),
        None,
    )
    .await;
    let (done, cookies) = post_json(&app, redeem2(&k_b2), Some(&header2)).await;
    assert_eq!(done["payload"]["subject"], ALICE, "{done}");
    assert_eq!(cookies.len(), 1, "{cookies:?}");
    let session = cookie_value(&cookies[0]).to_string();

    // `me` names the persona; `logout` ends the session.
    let sc = format!("{SESSION_COOKIE}={session}");
    let (me, b) = get(&app, "/signin/me", Some(&sc)).await;
    assert_eq!(me.status, 200);
    assert_eq!(serde_json::from_slice::<Value>(&b).unwrap()["did"], ALICE);
    assert_eq!(get(&app, "/signin/me", None).await.0.status, 401);
    let out = app
        .clone()
        .oneshot(
            Request::post("/signin/logout")
                .header(header::COOKIE, &sc)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(out.status(), 204);
    assert!(
        out.headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    assert_eq!(get(&app, "/signin/me", Some(&sc)).await.0.status, 401);
}
