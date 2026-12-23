//! A rig for the `auth/oob` flow against the kit's host.
//!
//! Proofs are not what these tests exercise (the host's `Crypto` is), so the test `Crypto` trusts a carried document's
//! `issuer` and checks only the purpose the crate asked for. The crate's own checks (lock, clocks, number, context, replay,
//! recipient, freshness and order) and the kit's binding run as in production.
#![allow(dead_code)]

use std::net::IpAddr;
use std::sync::Arc;

use serde_json::{Value, json};
use trust_tasks_rs::TrustTask;
use vta_kit_signin::host::{Crypto, OobHost, Settings};
use vta_kit_signin::store::{MemoryStore, SigninStore};
use vti_common::auth::session::now_epoch;
use vti_common::error::AppError;
use vti_oob_server::HttpContext;
use vti_oob_server::types::StepProof;
use vti_trust_task_server::InMemoryAcceptedIds;

pub const SERVICE: &str = "did:webvh:scidsvc:signin.example.org";
pub const ORIGIN: &str = "https://signin.example.org";
pub const BASE: &str = "https://trusttasks.org/spec/auth/oob";
pub const ALICE: &str = "did:webvh:scidalice:alice.example.org";

pub struct TrustingCrypto;

#[async_trait::async_trait]
impl Crypto for TrustingCrypto {
    async fn sign_step(&self, response: &mut Value, step: StepProof) -> Result<(), String> {
        let purpose = match step {
            StepProof::Authentication => "authentication",
            _ => "assertionMethod",
        };
        response["proof"] = proof(SERVICE, purpose);
        Ok(())
    }
    async fn sign_response(&self, response: &mut Value) -> Result<(), AppError> {
        response["proof"] = proof(SERVICE, "authentication");
        Ok(())
    }
    async fn verify_authentication(&self, received: &Value) -> Result<String, AppError> {
        signed_for(received, "authentication")
    }
    async fn verify_grant(&self, received: &Value, type_uri: &str) -> Result<String, AppError> {
        // The relationship the grant's version names: `authentication` from grant/0.5, `assertionMethod` before it.
        let purpose = if type_uri.contains("/0.5") {
            "authentication"
        } else {
            "assertionMethod"
        };
        signed_for(received, purpose)
    }
}

fn signed_for(received: &Value, purpose: &str) -> Result<String, AppError> {
    if received["proof"]["proofPurpose"] != purpose {
        return Err(AppError::Unauthorized("wrong purpose".into()));
    }
    Ok(received["issuer"].as_str().unwrap_or_default().to_string())
}

pub fn proof(issuer: &str, purpose: &str) -> Value {
    json!({
        "type": "DataIntegrityProof",
        "cryptosuite": "eddsa-jcs-2022",
        "verificationMethod": format!("{issuer}#key-0"),
        "created": vti_oob_server::rfc3339(now_epoch()),
        "proofPurpose": purpose,
        "proofValue": "zTestOnly",
    })
}

pub fn did_key(seed: u8) -> String {
    let sk = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    let mut buf = vec![0xed, 0x01];
    buf.extend_from_slice(&sk.verifying_key().to_bytes());
    format!("did:key:{}", multibase::encode(multibase::Base::Base58Btc, &buf))
}

pub fn t(task: &str) -> String {
    let version = match task {
        "request" | "claim" | "redeem" => "0.2",
        "prove" | "respond" | "grant" => "0.3",
        _ => "0.1",
    };
    format!("{BASE}/{task}/{version}")
}

pub fn doc(issuer: &str, task: &str, payload: Value, parent: Option<&str>, purpose: &str) -> Value {
    let mut d = json!({
        "id": format!("urn:uuid:{}", uuid_like()),
        "type": t(task),
        "issuer": issuer,
        "recipient": SERVICE,
        "issuedAt": vti_oob_server::rfc3339(now_epoch()),
        "payload": payload,
        "proof": proof(issuer, purpose),
    });
    if let Some(p) = parent {
        d["parentThreadId"] = json!(p);
    }
    d
}

fn uuid_like() -> String {
    let id = vti_oob_server::new_request_id();
    let hex: String = id.bytes().map(|b| format!("{:02x}", b)).collect();
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

pub fn code(v: &Value) -> &str {
    v["payload"]["code"].as_str().unwrap_or_default()
}

/// The host, its store and its request rows.
pub struct Rig {
    pub host: OobHost,
    pub store: Arc<MemoryStore>,
    pub _dir: tempfile::TempDir,
}

pub async fn rig(policy: Option<Arc<dyn vta_kit_signin::Policy>>) -> Rig {
    vti_oob_server::set_redeem_hold_for_tests(std::time::Duration::from_millis(200));
    let dir = tempfile::tempdir().unwrap();
    let kv = vti_common::store::Store::open(&vti_common::config::StoreConfig {
        data_dir: dir.path().to_path_buf(),
    })
    .unwrap();
    let store = Arc::new(MemoryStore::new());
    let mut host = OobHost::new(
        Settings::new(SERVICE, "Example Service", ORIGIN),
        kv.keyspace("oob").unwrap(),
        Arc::new(InMemoryAcceptedIds::default()),
        store.clone() as Arc<dyn SigninStore>,
        Arc::new(TrustingCrypto),
    );
    if let Some(p) = policy {
        host = host.with_policy(p);
    }
    Rig { host, store, _dir: dir }
}

impl Rig {
    /// One document through the handlers, over HTTPS from `ip`, carrying `cookies` (a `Cookie` header value).
    pub async fn send(&self, d: Value, ip: &str, origin: Option<&str>, cookies: Option<&str>) -> (Value, Vec<String>) {
        let doc: TrustTask<Value> = serde_json::from_value(d).unwrap();
        let type_uri = doc.type_uri.to_string();
        assert!(vti_oob_server::precheck(&doc, &type_uri).is_none());
        let signer = doc.issuer.clone().unwrap();
        let http = HttpContext::with_cookies(
            ip.parse::<IpAddr>().unwrap(),
            Some("Mozilla/5.0 (Macintosh) Firefox/140.0".into()),
            origin.map(str::to_string),
            Some("signin.example.org".into()),
            cookies,
        )
        .unwrap();
        let outcome = HttpContext::scope(
            Arc::clone(&http),
            vti_oob_server::dispatch(&self.host, doc, &type_uri, signer),
        )
        .await
        .expect("an auth/oob type");
        (serde_json::from_slice(&outcome.body).unwrap(), http.take_cookies())
    }

    /// `request` from the browser holding `K_b`, carrying `cookies`. Returns the request id.
    pub async fn request(&self, k_b: &str, cookies: Option<&str>) -> (Value, Vec<String>) {
        self.send(
            doc(
                k_b,
                "request",
                json!({ "purpose": "login", "mode": "scan" }),
                None,
                "authentication",
            ),
            "192.0.2.10",
            Some(ORIGIN),
            cookies,
        )
        .await
    }

    pub async fn claim(&self, k_a: &str, id: &str) -> Value {
        self.send(
            doc(k_a, "claim", json!({ "requestId": id }), Some(id), "authentication"),
            "192.0.2.11",
            None,
            None,
        )
        .await
        .0
    }

    pub async fn redeem(&self, k_b: &str, id: &str, cookies: Option<&str>) -> (Value, Vec<String>) {
        self.send(
            doc(k_b, "redeem", json!({ "requestId": id }), None, "authentication"),
            "192.0.2.10",
            Some(ORIGIN),
            cookies,
        )
        .await
    }

    /// `prove` with `identify` (built by [`Rig::identify`]); returns step 2.
    pub async fn prove(&self, k_a: &str, identify: Value) -> Value {
        self.send(
            doc(k_a, "prove", json!({ "identify": identify }), None, "authentication"),
            "192.0.2.11",
            None,
            None,
        )
        .await
        .0
    }

    pub fn identify(&self, who: &str, id: &str, k_a: &str, number: &str) -> Value {
        doc(
            who,
            "identify",
            json!({ "requestId": id, "approverKey": k_a, "enteredNumber": number }),
            None,
            "authentication",
        )
    }

    /// `respond` with an approving grant over `step2`. Returns the answer.
    pub async fn approve(&self, who: &str, id: &str, k_a: &str, k_b: &str, step2: &Value, not_after: u64) -> Value {
        let grant = doc(
            who,
            "grant",
            json!({
                "requestId": id,
                "decision": "approve",
                "sessionKey": k_b,
                "approverKey": k_a,
                "origin": ORIGIN,
                "contextDigest": vti_oob_server::context_digest(step2).unwrap(),
                "sessionEndsAt": vti_oob_server::rfc3339(not_after),
            }),
            None,
            "assertionMethod",
        );
        self.send(
            doc(k_a, "respond", json!({ "grant": grant }), None, "authentication"),
            "192.0.2.11",
            None,
            None,
        )
        .await
        .0
    }

    /// Request, claim and read the number: a sign-in ready for `prove`. Returns the request id and the number.
    pub async fn started(&self, k_b: &str, k_a: &str, cookies: Option<&str>) -> (String, String) {
        let (r, _) = self.request(k_b, cookies).await;
        let id = r["payload"]["requestId"]
            .as_str()
            .unwrap_or_else(|| panic!("a request id: {r}"))
            .to_string();
        let s1 = self.claim(k_a, &id).await;
        assert!(s1["payload"]["service"].is_object(), "{s1}");
        let (p, _) = self.redeem(k_b, &id, cookies).await;
        assert_eq!(code(&p), "auth/oob/redeem:pending", "{p}");
        let number = p["payload"]["details"]["matchNumber"].as_str().unwrap().to_string();
        (id, number)
    }

    /// A whole sign-in up to and including approval. Returns the request id.
    pub async fn approved(&self, who: &str, k_b: &str, k_a: &str, request_cookies: Option<&str>) -> String {
        let (id, number) = self.started(k_b, k_a, request_cookies).await;
        let s2 = self.prove(k_a, self.identify(who, &id, k_a, &number)).await;
        assert_eq!(s2["payload"]["identifiedAs"], who, "{s2}");
        let rs = self.approve(who, &id, k_a, k_b, &s2, now_epoch() + 600).await;
        assert_eq!(rs["payload"]["status"], "approved", "{rs}");
        id
    }
}

/// The value of one `name=value` pair of a `Set-Cookie` string.
pub fn cookie_value(set_cookie: &str) -> &str {
    set_cookie
        .split(';')
        .next()
        .and_then(|p| p.split_once('='))
        .map(|(_, v)| v)
        .unwrap_or_default()
}

/// A `Cookie` header value for the binding cookie.
pub fn bind_header(secret: &str) -> String {
    format!("{}={secret}", vta_kit_signin::cookie::BIND_COOKIE)
}
