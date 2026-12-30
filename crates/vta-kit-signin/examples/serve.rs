//! A service with wallet sign-in, on one machine: `cargo run --example serve`, then open http://127.0.0.1:8080/.
//!
//! What it shows is the wiring a service writes: its settings and keys, a store for the `auth/oob` request rows, a
//! `SigninStore` for bindings and sessions, the kit's router, and one page of its own that asks the host who is signed in.
//!
//! What it is not: a service a wallet can reach. A wallet resolves the service's DID and reads its `TrustTaskHTTPS` and
//! `SignInPortal` from the document (`vta_kit_signin::did_document`), and the portal must be `https`. This example
//! makes its DID a throwaway `did:key` so it needs no hosting, and nothing is published. Run a real service as a
//! `did:webvh` behind TLS. The example holds no secret that matters: its key is made at start and never written down.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::Html;
use axum::routing::get;
use vta_kit_signin::cookie::SESSION_COOKIE;
use vta_kit_signin::door::{DoorConfig, router};
use vta_kit_signin::{MemoryStore, OobHost, Settings, SigninStore, VtaCrypto};
use vta_sdk::trust_task_proof::TrustTaskVmResolver;
use vta_sdk::trust_task_sign::HolderKey;
use vti_trust_task_server::InMemoryAcceptedIds;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let addr: SocketAddr = std::env::var("SIGNIN_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()?;
    let public_url = format!("http://{addr}");

    // The service's key: a throwaway Ed25519 `did:key`.
    let seed: [u8; 32] = rand::random();
    let sk = ed25519_dalek::SigningKey::from_bytes(&seed);
    let mut public = vec![0xed, 0x01];
    public.extend_from_slice(&sk.verifying_key().to_bytes());
    let did = format!("did:key:{}", multibase::encode(multibase::Base::Base58Btc, &public));
    let mut private = vec![0x80, 0x26];
    private.extend_from_slice(&seed);
    let key = HolderKey::from_did_key(&did, multibase::encode(multibase::Base::Base58Btc, &private))?;

    // Where the `auth/oob` request rows live.
    let dir = tempfile::tempdir()?;
    let kv = vti_common::store::Store::open(&vti_common::config::StoreConfig {
        data_dir: dir.path().to_path_buf(),
    })?;

    let host = OobHost::new(
        Settings::new(&did, "Example Service", &public_url),
        kv.keyspace("oob")?,
        Arc::new(InMemoryAcceptedIds::default()),
        Arc::new(MemoryStore::new()) as Arc<dyn SigninStore>,
        Arc::new(VtaCrypto::new(&did, key, TrustTaskVmResolver::did_key_only())),
    );

    let app = Router::new()
        .route("/", get(home))
        .with_state(host.clone())
        .merge(router(host, DoorConfig::default()));

    println!("service DID: {did}");
    println!("open {public_url}/ (sign in at {public_url}/signin)");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await?;
    Ok(())
}

/// The application's own page: who is signed in, from the session the host issued.
async fn home(State(host): State<OobHost>, headers: HeaderMap) -> Html<String> {
    let session = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|p| p.trim().split_once('='))
        .find(|(n, _)| *n == SESSION_COOKIE)
        .map(|(_, v)| v.to_string());
    let who = match session {
        Some(id) => host.session(&id).await.ok().flatten(),
        None => None,
    };
    Html(match who {
        // The persona DID is a DID, not markup, but never put a value in a page unescaped.
        Some(s) => format!(
            "<p>Signed in as <code>{}</code>.</p>",
            s.did.replace('&', "&amp;").replace('<', "&lt;")
        ),
        None => "<p>Not signed in. <a href=\"/signin\">Sign in with your wallet</a>.</p>".into(),
    })
}
