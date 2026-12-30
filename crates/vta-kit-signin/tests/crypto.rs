//! [`VtaCrypto`] over real signatures (the other tests use a `Crypto` that trusts `issuer`).
#![cfg(feature = "vta-crypto")]

mod common;

use common::{SERVICE, did_key, doc};
use serde_json::{Value, json};
use trust_tasks_rs::TrustTask;
use vta_kit_signin::VtaCrypto;
use vta_kit_signin::host::Crypto;
use vta_sdk::trust_task_proof::TrustTaskVmResolver;
use vta_sdk::trust_task_sign::{HolderKey, sign_in_place_with};
use vti_common::error::AppError;

/// The key of `did_key(seed)`.
fn key(seed: u8) -> HolderKey {
    let private = [&[0x80, 0x26][..], &[seed; 32]].concat();
    HolderKey::from_did_key(&did_key(seed), multibase::encode(multibase::Base::Base58Btc, private)).unwrap()
}

fn crypto() -> VtaCrypto {
    VtaCrypto::new(SERVICE, key(1), TrustTaskVmResolver::did_key_only())
}

/// A `claim` naming `issuer` (or no issuer), signed by `did_key(seed)`.
async fn signed(issuer: Option<&str>, seed: u8) -> Value {
    let mut d = doc("", "claim", json!({ "requestId": "r" }), None, "authentication");
    let members = d.as_object_mut().unwrap();
    members.remove("proof");
    members.remove("issuer");
    if let Some(issuer) = issuer {
        d["issuer"] = json!(issuer);
    }
    let mut typed: TrustTask<Value> = serde_json::from_value(d).unwrap();
    sign_in_place_with(&mut typed, &key(seed)).await.unwrap();
    serde_json::to_value(typed).unwrap()
}

#[tokio::test]
async fn a_document_signed_by_its_issuer_verifies_as_that_issuer() {
    let d = signed(Some(&did_key(50)), 50).await;
    assert_eq!(crypto().verify_authentication(&d).await.unwrap(), did_key(50));
}

/// The signature is good in each case; only the issuer is not its signer.
#[tokio::test]
async fn a_document_that_names_another_issuer_or_none_is_refused() {
    let another = did_key(51);
    for issuer in [Some(another.as_str()), None] {
        let d = signed(issuer, 50).await;
        let signer =
            vti_trust_task_server::verify::verify_received_proof(&TrustTaskVmResolver::did_key_only(), &d).await;
        assert_eq!(signer.unwrap(), did_key(50), "the signature itself verifies");
        let refused = crypto().verify_authentication(&d).await;
        assert!(
            matches!(refused, Err(AppError::Unauthorized(_))),
            "{issuer:?}: {refused:?}"
        );
    }
}

#[tokio::test]
async fn a_document_changed_after_signing_is_refused() {
    let mut d = signed(Some(&did_key(50)), 50).await;
    d["payload"]["requestId"] = json!("another");
    assert!(crypto().verify_authentication(&d).await.is_err());
}
