//! The `auth/oob` flow against the kit's host (plan step 7's acceptance list).

mod common;

use std::sync::Arc;

use common::*;
use serde_json::{Value, json};
use vta_kit_signin::cookie::{self, BIND_COOKIE, SESSION_COOKIE};
use vta_kit_signin::store::{SigninStore, digest};
use vti_common::auth::session::now_epoch;
use vti_oob_server::{OobRequest, OobState, record_key};

fn bind_secret() -> String {
    cookie::new_bind_secret()
}

/// The `Set-Cookie` strings of a redeem, which must be exactly the session cookie.
fn session_cookie_of(cookies: &[String]) -> &str {
    assert_eq!(cookies.len(), 1, "{cookies:?}");
    assert!(cookies[0].starts_with(&format!("{SESSION_COOKIE}=")), "{cookies:?}");
    &cookies[0]
}

#[tokio::test]
async fn a_wallet_approves_and_redeem_returns_the_persona_once_with_a_session_cookie() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(1), did_key(2));
    let secret = bind_secret();
    let header = bind_header(&secret);
    let id = rig.approved(ALICE, &k_b, &k_a, Some(&header)).await;

    let (done, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert_eq!(done["payload"]["subject"], ALICE, "{done}");
    assert_eq!(done["payload"]["amr"], json!(["did", "oob", "uv"]));
    assert_eq!(done["payload"]["displayName"], "Example Service");

    // The cookie has the attributes of note section 3.4.
    let set = session_cookie_of(&cookies);
    assert!(set.starts_with("__Host-"), "{set}");
    for attr in ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"] {
        assert!(set.contains(attr), "{attr} missing from {set}");
    }
    assert!(set.contains("Max-Age="), "{set}");
    assert!(!set.contains("Domain"), "{set}");

    // The session it names is the persona's.
    let session = rig.host.session(cookie_value(set)).await.unwrap().expect("a session");
    assert_eq!(session.did, ALICE);

    // Once: a second redeem, even from the same browser, gets nothing.
    let (again, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert_eq!(code(&again), "auth/oob:alreadyDecided", "{again}");
    assert!(cookies.is_empty());
}

#[tokio::test]
async fn a_wrong_number_denies_the_request() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(3), did_key(4));
    let header = bind_header(&bind_secret());
    let (id, number) = rig.started(&k_b, &k_a, Some(&header)).await;
    let wrong = if number == "00" { "01" } else { "00" };
    let pr = rig.prove(&k_a, rig.identify(ALICE, &id, &k_a, wrong)).await;
    assert_eq!(code(&pr), "auth/oob/prove:numberMismatch", "{pr}");
    let (d, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert_eq!(code(&d), "auth/oob/redeem:declined", "{d}");
    assert!(cookies.is_empty(), "no session for a denied request");
}

#[tokio::test]
async fn an_expired_request_cannot_be_claimed_or_redeemed_into_a_session() {
    use vti_oob_server::OobHost as _;
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(5), did_key(6));
    let header = bind_header(&bind_secret());
    let (r, _) = rig.request(&k_b, Some(&header)).await;
    let id = r["payload"]["requestId"].as_str().unwrap().to_string();
    // Past its claim window.
    let mut row: OobRequest<vta_kit_signin::OnlyAudience> =
        rig.host.records().get(record_key(&id)).await.unwrap().unwrap();
    assert_eq!(row.state, OobState::Pending);
    row.claim_deadline = now_epoch() - 1;
    rig.host.records().insert(record_key(&id), &row).await.unwrap();
    let s1 = rig.claim(&k_a, &id).await;
    assert!(code(&s1).contains("xpired") || code(&s1).contains("NotFound"), "{s1}");
    let (d, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert!(cookies.is_empty(), "{d}");
    assert_ne!(d["payload"]["subject"], ALICE, "{d}");
}

#[tokio::test]
async fn an_approval_that_runs_out_before_redeem_gets_no_session() {
    use vti_oob_server::OobHost as _;
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(7), did_key(8));
    let header = bind_header(&bind_secret());
    let id = rig.approved(ALICE, &k_b, &k_a, Some(&header)).await;
    let mut row: OobRequest<vta_kit_signin::OnlyAudience> =
        rig.host.records().get(record_key(&id)).await.unwrap().unwrap();
    row.decision_deadline = Some(now_epoch() - 1);
    rig.host.records().insert(record_key(&id), &row).await.unwrap();
    let (d, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert!(cookies.is_empty(), "{d}");
    assert_ne!(d["payload"]["subject"], ALICE, "{d}");
}

#[tokio::test]
async fn a_replayed_carried_document_is_refused() {
    let rig = rig(None).await;
    let (k_a, k_a2) = (did_key(9), did_key(10));
    let (k_b1, k_b2) = (did_key(11), did_key(12));
    let h1 = bind_header(&bind_secret());
    let h2 = bind_header(&bind_secret());
    let (id1, n1) = rig.started(&k_b1, &k_a, Some(&h1)).await;
    let identify = rig.identify(ALICE, &id1, &k_a, &n1);
    let ok = rig.prove(&k_a, identify.clone()).await;
    assert_eq!(ok["payload"]["identifiedAs"], ALICE, "{ok}");
    // The same document again, even for a fresh request, is refused: its `id` was claimed.
    let (id2, _) = rig.started(&k_b2, &k_a2, Some(&h2)).await;
    let mut replay = identify;
    replay["payload"]["requestId"] = json!(id2);
    replay["payload"]["approverKey"] = json!(k_a2);
    let refused = rig.prove(&k_a2, replay).await;
    assert_eq!(code(&refused), "auth/oob:notAuthorized", "{refused}");
}

#[tokio::test]
async fn a_redeem_without_the_cookie_the_request_was_bound_to_gets_no_session() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(13), did_key(14));
    let bound = bind_secret();
    let id = rig.approved(ALICE, &k_b, &k_a, Some(&bind_header(&bound))).await;
    // No cookie at all: the sign-in was started in one browser and redeemed in another.
    let (none, cookies) = rig.redeem(&k_b, &id, None).await;
    assert_eq!(code(&none), "auth/oob:notAuthorized", "{none}");
    assert!(cookies.is_empty(), "no Set-Cookie without the binding");
    assert!(none["payload"].get("subject").is_none());
    // The request is spent whatever was answered: the right cookie now gets nothing either.
    let (late, cookies) = rig.redeem(&k_b, &id, Some(&bind_header(&bound))).await;
    assert!(cookies.is_empty(), "{late}");
    assert_ne!(late["payload"]["subject"], ALICE);
}

#[tokio::test]
async fn a_redeem_with_another_cookie_gets_no_session() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(15), did_key(16));
    let id = rig
        .approved(ALICE, &k_b, &k_a, Some(&bind_header(&bind_secret())))
        .await;
    let (r, cookies) = rig.redeem(&k_b, &id, Some(&bind_header(&bind_secret()))).await;
    assert_eq!(code(&r), "auth/oob:notAuthorized", "{r}");
    assert!(cookies.is_empty());
}

#[tokio::test]
async fn a_request_that_carried_no_binding_cookie_can_never_get_a_session() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(17), did_key(18));
    // The library accepts the `request` (the door is what refuses it); nothing is bound.
    let id = rig.approved(ALICE, &k_b, &k_a, None).await;
    let (r, cookies) = rig.redeem(&k_b, &id, Some(&bind_header(&bind_secret()))).await;
    assert_eq!(code(&r), "auth/oob:notAuthorized", "{r}");
    assert!(cookies.is_empty());
}

#[tokio::test]
async fn one_cookie_binds_one_request() {
    let rig = rig(None).await;
    let header = bind_header(&bind_secret());
    let (a, b) = (did_key(19), did_key(20));
    let (r1, _) = rig.request(&a, Some(&header)).await;
    let (r2, _) = rig.request(&b, Some(&header)).await;
    let id1 = r1["payload"]["requestId"].as_str().unwrap();
    let id2 = r2["payload"]["requestId"].as_str().unwrap();
    let d = digest(cookie_value(&header));
    assert_eq!(
        rig.store.bound(id1, now_epoch()).await.unwrap().as_deref(),
        Some(d.as_str())
    );
    assert_eq!(
        rig.store.bound(id2, now_epoch()).await.unwrap(),
        None,
        "the second request is not bound"
    );
}

#[tokio::test]
async fn the_session_id_is_fresh_and_one_the_browser_brought_is_ended() {
    let rig = rig(None).await;
    let (k_b, k_a) = (did_key(21), did_key(22));
    let header = bind_header(&bind_secret());
    // The browser arrives holding a session id of its own (an attacker's fixation attempt).
    let planted = cookie::new_session_id();
    rig.store
        .put_session(
            &digest(&planted),
            &vta_kit_signin::SessionRecord::new("did:key:old".into(), now_epoch(), now_epoch() + 600),
        )
        .await
        .unwrap();
    let id = rig.approved(ALICE, &k_b, &k_a, Some(&header)).await;
    let both = format!("{header}; {SESSION_COOKIE}={planted}");
    let (_, cookies) = rig.redeem(&k_b, &id, Some(&both)).await;
    let issued = cookie_value(session_cookie_of(&cookies)).to_string();
    assert_ne!(issued, planted, "an id the browser brought is never reused");
    assert!(cookie::is_session_id(&issued));
    assert!(rig.host.session(&planted).await.unwrap().is_none());
    assert_eq!(rig.host.session(&issued).await.unwrap().unwrap().did, ALICE);

    // Two sign-ins never share an id.
    let (k_b2, k_a2) = (did_key(23), did_key(24));
    let header2 = bind_header(&bind_secret());
    let id2 = rig.approved(ALICE, &k_b2, &k_a2, Some(&header2)).await;
    let (_, cookies2) = rig.redeem(&k_b2, &id2, Some(&header2)).await;
    assert_ne!(cookie_value(session_cookie_of(&cookies2)), issued);
}

struct Deny;

#[async_trait::async_trait]
impl vta_kit_signin::Policy for Deny {
    async fn admits(&self, did: &str) -> Result<bool, vti_common::error::AppError> {
        Ok(did != ALICE)
    }
}

/// Admits the first time it is asked (the gate before resolution) and refuses after: a persona removed mid-sign-in.
struct RemovedMidway(std::sync::atomic::AtomicUsize);

#[async_trait::async_trait]
impl vta_kit_signin::Policy for RemovedMidway {
    async fn admits(&self, _did: &str) -> Result<bool, vti_common::error::AppError> {
        Ok(self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0)
    }
}

#[tokio::test]
async fn a_persona_the_policy_does_not_know_is_refused_without_a_reason() {
    let rig = rig(Some(Arc::new(Deny))).await;
    let (k_b, k_a) = (did_key(25), did_key(26));
    let header = bind_header(&bind_secret());
    let (id, number) = rig.started(&k_b, &k_a, Some(&header)).await;
    let pr = rig.prove(&k_a, rig.identify(ALICE, &id, &k_a, &number)).await;
    // Before the DID has proved anything, nothing is said of why (T15).
    assert_eq!(code(&pr), "auth/oob:notAuthorized", "{pr}");
    let (d, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert_eq!(code(&d), "auth/oob/redeem:declined", "{d}");
    assert!(d["payload"]["details"].get("reason").is_none(), "{d}");
    assert!(cookies.is_empty());
}

#[tokio::test]
async fn a_persona_refused_after_it_proved_itself_is_told_and_gets_no_session() {
    let rig = rig(Some(Arc::new(RemovedMidway(Default::default())))).await;
    let (k_b, k_a) = (did_key(27), did_key(28));
    let header = bind_header(&bind_secret());
    let (id, number) = rig.started(&k_b, &k_a, Some(&header)).await;
    let pr = rig.prove(&k_a, rig.identify(ALICE, &id, &k_a, &number)).await;
    assert_eq!(code(&pr), "auth/oob:notAuthorized", "{pr}");
    let (d, cookies) = rig.redeem(&k_b, &id, Some(&header)).await;
    assert_eq!(code(&d), "auth/oob/redeem:declined", "{d}");
    assert_eq!(d["payload"]["details"]["reason"], vta_kit_signin::NOT_ADMITTED, "{d}");
    assert!(cookies.is_empty());
}

#[tokio::test]
async fn the_binding_cookie_name_is_host_prefixed() {
    assert!(BIND_COOKIE.starts_with("__Host-"));
    assert!(SESSION_COOKIE.starts_with("__Host-"));
    let _: Value = json!(null);
}

/// VTI-KEY-235: the host answers whether a grant's signer is a key the service armed as an approver's delegate. The
/// kit's service arms none (no starter, console or session key), so no signer is refused on that ground.
#[tokio::test]
async fn no_signer_acts_for_an_approver_on_this_service() {
    use vti_oob_server::OobHost as _;
    let rig = rig(None).await;
    for signer in [ALICE, &did_key(40), &did_key(41)] {
        assert_eq!(rig.host.acts_for_approver(signer).await.unwrap(), false, "{signer}");
    }
}
