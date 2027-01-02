//! What a caller reads when the VTA refuses a request for a grant: the first one, and a held one asked again. The same
//! table as the TypeScript client's (`packages/hcp/test/held-request.test.ts`).

mod common;

use std::sync::Arc;

use common::{Api, Rig};
use serde_json::{Value, json};

fn ask(rig: &Arc<Rig>) -> Value {
    json!({ "target": { "vta": rig.vta_did }, "label": "Test", "categories": ["travel_preferences"],
            "purposes": ["https://purposes.example/travel-booking"], "actions": ["read"] })
}

/// The error of a call that must fail: its code, and its reason or null.
fn refused(api: &Api, op: &str, body: &Value) -> Value {
    let r = api.post(op, body);
    assert_ne!(r.status, 200, "{op}: {}", r.body);
    json!([r.body["error"]["code"], r.body["error"]["reason"]])
}

/// A connection whose request the VTA holds.
fn held(api: &Api, rig: &Arc<Rig>) -> Value {
    let r = api.post("requestAccess", &ask(rig));
    assert_eq!(r.body["state"], "pending", "{}", r.body);
    json!({ "connection": r.body["id"], "timeoutSeconds": 3 })
}

fn only_connection(api: &Api) -> Value {
    let r = api.post("connections", &json!({}));
    let all = r.body["connections"].as_array().expect("a list").clone();
    assert_eq!(all.len(), 1, "{all:?}");
    all[0].clone()
}

#[test]
fn a_held_request_the_vta_cannot_take_ends_as_denied_and_the_call_that_learns_it_says_why() {
    for (code, first) in [
        ("malformedRequest", json!(["malformed-request", null])),
        ("unsupportedVersion", json!(["unsupported-version", null])),
        (
            "hcp/grants/request:managementClientNotConfigured",
            json!(["not-connected", "denied"]),
        ),
        ("taskFailed", json!(["not-connected", "denied"])),
        ("hcp/grants/request:somethingNew", json!(["not-connected", "denied"])),
    ] {
        let rig = Rig::new();
        let api = Api::new(&rig);
        let wait = held(&api, &rig);
        rig.control("failNextRequest", &json!({ "code": code }));
        assert_eq!(refused(&api, "waitForGrant", &wait), first, "{code}");
        assert_eq!(only_connection(&api)["endedReason"], "denied", "{code}");
        let later = json!(["not-connected", "denied"]);
        assert_eq!(refused(&api, "waitForGrant", &wait), later, "{code}, asked again");
        rig.restart();
        assert_eq!(
            only_connection(&api)["endedReason"],
            "denied",
            "{code}, after a restart"
        );
    }
}

#[test]
fn a_held_request_refused_with_permission_denied_is_the_persons_no() {
    let rig = Rig::new();
    let api = Api::new(&rig);
    let wait = held(&api, &rig);
    rig.control("failNextRequest", &json!({ "code": "permissionDenied" }));
    assert_eq!(refused(&api, "waitForGrant", &wait), json!(["declined", null]));
    assert_eq!(only_connection(&api)["endedReason"], "declined");
}

#[test]
fn a_refusal_for_now_leaves_the_request_held() {
    let rig = Rig::new();
    let api = Api::new(&rig);
    let wait = held(&api, &rig);
    rig.control("failNextRequest", &json!({ "code": "unavailable" }));
    assert_eq!(
        refused(&api, "waitForGrant", &wait),
        json!(["subject-unavailable", null])
    );
    assert_eq!(only_connection(&api)["state"], "pending");
}

#[test]
fn a_first_request_refused_says_why_and_leaves_no_connection() {
    let rig = Rig::new();
    let api = Api::new(&rig);
    for (code, expected) in [
        ("permissionDenied", json!(["not-connected", "denied"])),
        ("unavailable", json!(["subject-unavailable", null])),
        ("internalError", json!(["subject-unavailable", null])),
        ("malformedRequest", json!(["malformed-request", null])),
        ("unsupportedVersion", json!(["unsupported-version", null])),
        (
            "hcp/grants/request:managementClientNotConfigured",
            json!(["not-connected", "denied"]),
        ),
        ("hcp/grants/request:somethingNew", json!(["not-connected", "denied"])),
    ] {
        rig.control("failNextRequest", &json!({ "code": code }));
        assert_eq!(refused(&api, "requestAccess", &ask(&rig)), expected, "{code}");
    }
    held(&api, &rig);
    only_connection(&api);
}
