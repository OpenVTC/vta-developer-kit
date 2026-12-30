use std::collections::BTreeSet;
use std::path::PathBuf;

use vta_kit_interface::contract::{self, Recording, flatten, leak_check, load, run_case};
use vta_kit_interface::fake::FakeHcp;
use vta_kit_interface::{ErrorCode, ProviderControl};

fn spec() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec")
}

fn json(name: &str) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(spec().join(name)).expect("spec file")).expect("json")
}

#[test]
fn every_contract_case_passes_on_the_fake() {
    let c = load(&spec()).expect("cases");
    assert!(c.cases.len() >= 40, "{} cases", c.cases.len());
    let mut failures = Vec::new();
    for case in &c.cases {
        let fake = FakeHcp::new();
        if let Err(e) = run_case(case, &c.presets, &fake, &fake, &Recording::default()) {
            failures.push(e);
        }
    }
    assert!(
        failures.is_empty(),
        "{} failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn the_contract_covers_every_operation() {
    let (calls, _) = contract::coverage(&load(&spec()).expect("cases"));
    let ops: BTreeSet<String> = json("operations.json")["operations"]
        .as_array()
        .expect("list")
        .iter()
        .map(|o| {
            let o = o.as_str().expect("name");
            o.chars()
                .flat_map(|c| {
                    if c.is_ascii_uppercase() {
                        vec!['_', c.to_ascii_lowercase()]
                    } else {
                        vec![c]
                    }
                })
                .collect()
        })
        .collect();
    let missing: Vec<_> = ops.difference(&calls).collect();
    assert!(missing.is_empty(), "no case for {missing:?}");
}

#[test]
fn the_contract_covers_every_error_code_and_the_lists_agree() {
    let spec_codes = json("errors.json");
    let listed: Vec<(String, String)> = spec_codes["codes"]
        .as_array()
        .expect("codes")
        .iter()
        .map(|c| {
            (
                c["code"].as_str().unwrap().to_owned(),
                c["message"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    let bound: Vec<(String, String)> = ErrorCode::ALL
        .iter()
        .map(|c| (c.as_str().to_owned(), c.message().to_owned()))
        .collect();
    assert_eq!(listed, bound);
    let (_, errors) = contract::coverage(&load(&spec()).expect("cases"));
    let missing: Vec<_> = ErrorCode::ALL.iter().filter(|c| !errors.contains(c.as_str())).collect();
    assert!(missing.is_empty(), "no case for {missing:?}");
    // every code round-trips through serde in the spelling of the specification
    for c in ErrorCode::ALL {
        assert_eq!(serde_json::to_value(c).unwrap(), serde_json::json!(c.as_str()));
    }
}

#[test]
fn the_contract_covers_every_not_connected_reason() {
    let c = load(&spec()).expect("cases");
    let used: BTreeSet<String> = c
        .cases
        .iter()
        .flat_map(|case| flatten(&case.steps, &c.presets))
        .filter_map(|s| s["expect"]["reason"].as_str().map(str::to_owned))
        .collect();
    for r in json("errors.json")["reasons"].as_array().expect("reasons") {
        assert!(used.contains(r.as_str().unwrap()), "no case for reason {r}");
    }
}

#[test]
fn control_the_no_token_check_fails_when_an_output_holds_a_token() {
    let c = load(&spec()).expect("cases");
    let case = c
        .cases
        .iter()
        .find(|x| x.id == "no-output-holds-an-access-token")
        .expect("case");
    let fake = FakeHcp::new();
    let rec = Recording::default();
    run_case(case, &c.presets, &fake, &fake, &rec).expect("passes");
    let tokens = fake.issued_tokens();
    assert_eq!(tokens.len(), 1);
    let mut leaky = rec.outputs();
    assert!(leak_check(&leaky, &tokens, "found").is_ok());
    leaky.push(format!("leak {}", tokens[0]));
    assert!(leak_check(&leaky, &tokens, "found").is_err());
}

#[test]
fn control_a_failing_expectation_fails_the_case() {
    let c = load(&spec()).expect("cases");
    let wrong = contract::Case {
        id: "wrong".into(),
        steps: vec![
            serde_json::json!({"preset": "granted"}),
            serde_json::json!({"call": "confirm", "on": "c1", "expect": {"error": "revoked"}}),
        ],
    };
    let fake = FakeHcp::new();
    let err = run_case(&wrong, &c.presets, &fake, &fake, &Recording::default()).unwrap_err();
    assert!(err.contains("wanted error revoked"), "{err}");
}
