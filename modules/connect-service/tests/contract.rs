//! The kit's language-neutral contract cases (`spec/contract/cases.json`), run through the connect service's local API
//! against a fake VTA: the service is the real binary, the client is a blocking HTTP client of its API, and the
//! provider is the fake VTA's control routes. `spec/connect-service/contract-map.json` says which cases do not map.

mod common;

use std::collections::BTreeSet;

use common::{Api, Control, Rig};
use vta_kit_interface::contract::{self, Recording, flatten, load, run_case};

fn skipped() -> BTreeSet<String> {
    common::spec_json("connect-service/contract-map.json")["skipped"]
        .as_array()
        .expect("skipped")
        .iter()
        .map(|s| s["id"].as_str().expect("id").to_owned())
        .collect()
}

#[test]
fn every_mapped_contract_case_passes_over_the_local_api() {
    let c = load(&common::spec_dir()).expect("cases");
    let skip = skipped();
    let mut failures = Vec::new();
    let mut ran = 0;
    for case in c.cases.iter().filter(|case| !skip.contains(&case.id)) {
        let rig = Rig::new();
        let api = Api::new(&rig);
        let control = Control { api: api.clone() };
        // The cases name the VTA `did:web:vta.example.com`; the fake VTA has its own DID, so the target is swapped in.
        let mapped = contract::Case {
            id: case.id.clone(),
            steps: case.steps.iter().map(|s| swap_vta(s, &rig.vta_did)).collect(),
        };
        let presets = c
            .presets
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().map(|s| swap_vta(s, &rig.vta_did)).collect()))
            .collect();
        if let Err(e) = run_case(&mapped, &presets, &*api, &control, &Recording::default()) {
            failures.push(e);
        }
        ran += 1;
        // No log of the service or of the fake VTA holds a token any of them issued.
        let logs = rig.logs();
        for t in rig.tokens() {
            if logs.contains(&t) {
                failures.push(format!("{}: a log holds a token", case.id));
            }
        }
        if logs.contains(&rig.secret) {
            failures.push(format!("{}: a log holds the secret", case.id));
        }
    }
    assert!(ran >= 40, "{ran} cases ran");
    assert!(
        failures.is_empty(),
        "{} failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

fn swap_vta(step: &serde_json::Value, vta: &str) -> serde_json::Value {
    serde_json::from_str(&step.to_string().replace("did:web:vta.example.com", vta)).expect("json")
}

#[test]
fn the_cases_that_do_not_map_are_few_and_named_and_the_rest_cover_every_operation() {
    let c = load(&common::spec_dir()).expect("cases");
    let skip = skipped();
    let ids: BTreeSet<String> = c.cases.iter().map(|x| x.id.clone()).collect();
    assert!(
        skip.iter().all(|s| ids.contains(s)),
        "a skipped id is not a contract case"
    );
    assert!(skip.len() <= 3, "{skip:?}");
    let kept = contract::Contract {
        presets: c.presets.clone(),
        cases: c
            .cases
            .iter()
            .filter(|x| !skip.contains(&x.id))
            .map(|x| contract::Case {
                id: x.id.clone(),
                steps: x.steps.clone(),
            })
            .collect(),
    };
    let (calls, _) = contract::coverage(&kept);
    for op in common::spec_json("operations.json")["operations"]
        .as_array()
        .expect("ops")
    {
        let snake: String = op
            .as_str()
            .unwrap()
            .chars()
            .flat_map(|c| {
                if c.is_ascii_uppercase() {
                    vec!['_', c.to_ascii_lowercase()]
                } else {
                    vec![c]
                }
            })
            .collect();
        assert!(calls.contains(&snake), "no mapped case calls {snake}");
    }
    let _ = flatten(&[], &c.presets);
}
