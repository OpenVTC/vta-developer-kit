//! The one-scan cases (`spec/contract/one-scan.json`, step 10d) are run over the real `OpenOffer` by the TypeScript
//! library. The Rust interface does not model one scan (docs/assumptions.md, A10d-1), so this only keeps the file honest
//! on this side: its shape, its ids, and that every case names a test in the Rust client (`open_scan/tests.rs`) it mirrors.

use std::collections::HashSet;
use std::path::PathBuf;

fn spec(path: &str) -> serde_json::Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec").join(path);
    serde_json::from_str(&std::fs::read_to_string(p).expect("spec file")).expect("json")
}

/// The Rust client's tests that the cases mirror, by the name of the test function.
const RUST_TESTS: &[&str] = &[
    "a_code_is_made_before_any_vta_is_known_and_nothing_is_sent",
    "a_request_the_client_would_refuse_makes_no_code",
    "the_first_provable_fetch_binds_the_offer_and_gets_the_request_over_tsp",
    "a_didcomm_only_vta_is_bound_on_didcomm",
    "a_vta_that_speaks_neither_transport_is_not_bound",
    "a_fetch_that_does_not_prove_itself_is_ignored_and_does_not_count",
    "a_stale_fetch_or_an_expired_code_binds_nothing",
    "a_vta_or_mediator_that_breaks_the_host_rules_is_not_contacted",
    "a_second_fetch_of_one_code_from_another_sender_gets_nothing",
    "two_fetches_at_once_give_one_winner",
    "the_push_is_held_to_the_vta_that_fetched",
    "a_code_nobody_fetches_sends_nothing_and_expires",
    "a_declined_approval_pushes_no_grant",
    "the_visitor_confirms_what_arrived_before_it_is_used_and_revoking_ends_it",
    "a_revocation_notice_from_another_sender_is_ignored",
];

#[test]
fn every_one_scan_case_mirrors_a_rust_client_test_and_has_steps_the_runner_knows() {
    let file = spec("contract/one-scan.json");
    assert_eq!(file["version"], 1);
    let cases = file["cases"].as_array().expect("cases");
    let ids: Vec<String> = cases
        .iter()
        .map(|c| c["id"].as_str().expect("id").replace('-', "_"))
        .collect();
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len(), "ids are unique");
    assert_eq!(ids, RUST_TESTS, "the cases are the Rust client's tests, in order");
    let acts: HashSet<&str> = [
        "fetch",
        "fetch-both",
        "push",
        "revoke",
        "advance",
        "confirm",
        "confirmed",
    ]
    .into();
    for c in cases {
        for step in c["steps"].as_array().expect("steps") {
            let known = step
                .get("act")
                .and_then(|a| a.as_str())
                .is_some_and(|a| acts.contains(a))
                || step.get("expect").is_some()
                || step.get("document").is_some()
                || step.get("mark").is_some();
            assert!(known, "{}: a step this file does not define: {step}", c["id"]);
        }
    }
}

#[test]
fn the_shared_fetch_vector_is_the_rust_clients_fixture() {
    let v = spec("vectors/hcp-fetch.json");
    let link = v["code"]["link"].as_str().expect("link");
    assert!(link.starts_with("https://link.trustoverip.org/t#_from=did:peer:2."));
    assert!(link.contains("&_type=/vti/flow/hcp-fetch/0.1"));
    assert!(
        v["code"]["linkFromSite"]
            .as_str()
            .expect("site link")
            .ends_with("&_c=site")
    );
    // VTI-LNK-033: the request id is 32 bytes as canonical base64url, 43 characters, last character with its 2 unused
    // bits clear (`E`, not `e`), and the code's `_id` carries it.
    let id = v["code"]["requestId"].as_str().expect("request id");
    assert_eq!(id.len(), 43);
    assert!("AEIMQUYcgkosw048".contains(id.chars().last().unwrap()), "{id}");
    assert!(link.contains(&format!("&_id={id}&")));
}
