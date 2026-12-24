use std::path::PathBuf;

use vta_kit_interface::links::*;

fn load(name: &str) -> serde_json::Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../spec/vectors")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(p).expect("vector file")).expect("json")
}

fn s(v: &serde_json::Value) -> &str {
    v.as_str().expect("string")
}

#[test]
fn match_number_vectors_agree_with_keyring() {
    let v = load("match-number.json");
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 5);
    for c in cases {
        assert_eq!(match_number(s(&c["threadId"]), s(&c["clientVid"])), s(&c["number"]));
        assert!(number_matches(s(&c["number"]), s(&c["threadId"]), s(&c["clientVid"])));
    }
    // control: a changed thread gives another number
    let c = &cases[0];
    let changed = format!("{}2", &s(&c["threadId"])[..s(&c["threadId"]).len() - 1]);
    assert_ne!(match_number(&changed, s(&c["clientVid"])), s(&c["number"]));
}

#[test]
fn the_typed_number_is_exactly_four_ascii_digits() {
    let c = &load("match-number.json")["cases"][0];
    let (t, v) = (s(&c["threadId"]), s(&c["clientVid"]));
    for typed in ["264", "26444", "26 4", "٢٦٤٤", " 2644", "2644 ", "", "+644"] {
        assert!(!number_matches(typed, t, v), "{typed:?}");
    }
    assert!(number_matches("2644", t, v));
}

#[test]
fn connect_link_vectors() {
    let v = load("hcp-connect-link.json");
    assert_eq!(v["maxBytes"].as_u64().unwrap() as usize, HCP_LINK_MAX_BYTES);
    for c in v["accept"].as_array().unwrap() {
        let got = read_connect_link(s(&c["link"])).unwrap_or_else(|| panic!("{} refused", c["name"]));
        assert_eq!(got.client_vid, s(&c["parts"]["clientVid"]), "{}", c["name"]);
        assert_eq!(got.uuid, s(&c["parts"]["uuid"]));
        assert_eq!(got.thread_id, s(&c["parts"]["threadId"]));
        if let Some(claims) = c.get("claims") {
            let got = read_connect_link_claims(s(&c["link"])).unwrap();
            assert_eq!(got.site, claims.get("site").is_some(), "{}", c["name"]);
            assert_eq!(got.label.as_deref(), claims.get("label").map(s), "{}", c["name"]);
        }
    }
    let refused = v["refuse"].as_array().unwrap();
    assert!(refused.len() >= 20);
    for c in refused {
        assert!(read_connect_link(s(&c["link"])).is_none(), "{} was read", c["name"]);
    }
}

#[test]
fn a_written_connect_link_reads_back_and_the_writer_refuses_what_the_reader_would() {
    let c = &load("match-number.json")["cases"][0];
    let uuid = s(&c["threadId"]).strip_prefix("urn:uuid:").unwrap();
    let link = write_connect_link(s(&c["clientVid"]), uuid).unwrap();
    assert_eq!(read_connect_link(&link).unwrap().uuid, uuid);
    assert!(write_connect_link("did:web:example.org", uuid).is_none());
}

#[test]
fn vta_ask_link_vectors() {
    let v = load("vta-ask-link.json");
    for c in v["accept"].as_array().unwrap() {
        let got = read_vta_ask_link(s(&c["link"]), c["now"].as_u64().unwrap())
            .unwrap_or_else(|e| panic!("{}: {e:?}", c["name"]));
        let r = &c["read"];
        assert_eq!(got.from, s(&r["from"]), "{}", c["name"]);
        assert_eq!(got.id, s(&r["id"]));
        assert_eq!(got.exp, r["exp"].as_u64().unwrap());
        assert_eq!(got.label.as_deref(), r.get("label").map(s));
        assert_eq!(got.site, r.get("site").is_some());
        assert_eq!(got.agent.as_deref(), r.get("agent").map(s));
    }
    for c in v["refuse"].as_array().unwrap() {
        let got = read_vta_ask_link(s(&c["link"]), c["now"].as_u64().unwrap());
        assert_eq!(got.err().map(|e| e.as_str()), Some(s(&c["refusal"])), "{}", c["name"]);
    }
}
