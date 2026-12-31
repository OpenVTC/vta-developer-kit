//! The connect service's own cases (`spec/connect-service/cases.json`): authentication, the error shape, events as a
//! cursor, and what a restart keeps. A Python runner reads the same file (`examples/python-connect`).

mod common;

use std::collections::HashMap;
use std::sync::Arc;

use common::{Api, Rig};
use serde_json::{Value, json};
use vta_kit_interface::contract::subset;

fn resolve(v: &Value, vars: &HashMap<String, Value>) -> Result<Value, String> {
    Ok(match v {
        Value::String(s) if s.starts_with('$') => {
            let mut it = s[1..].split('.');
            let mut cur = vars
                .get(it.next().unwrap_or_default())
                .ok_or_else(|| format!("no value for {s}"))?;
            for k in it {
                cur = cur.get(k).ok_or_else(|| format!("no value for {s}"))?;
            }
            cur.clone()
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| resolve(x, vars)).collect::<Result<_, _>>()?),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| Ok((k.clone(), resolve(x, vars)?)))
                .collect::<Result<_, String>>()?,
        ),
        other => other.clone(),
    })
}

fn id_of(step: &Value, vars: &HashMap<String, Value>) -> Result<String, String> {
    let on = step["on"].as_str().ok_or("no `on`")?;
    if step["raw_on"] == json!(true) {
        return Ok(on.to_owned());
    }
    vars.get(on)
        .and_then(|v| v["id"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| format!("no connection {on}"))
}

fn index_of(api: &Api, id: &str) -> usize {
    api.ids
        .lock()
        .unwrap()
        .iter()
        .position(|i| i == id)
        .expect("a known connection")
}

fn run(case: &Value) -> Result<(), String> {
    let rig = Rig::new();
    let api = Api::new(&rig);
    let mut vars: HashMap<String, Value> = HashMap::from([("vta".to_owned(), json!(rig.vta_did))]);
    let mut outputs: Vec<String> = Vec::new();
    for (i, s) in case["steps"].as_array().expect("steps").iter().enumerate() {
        let here = |m: String| format!("{} step {}: {m}", case["id"].as_str().unwrap_or_default(), i + 1);
        if let Some(p) = s["provider"].as_str() {
            match p {
                "decide" => {
                    let id = id_of(s, &vars).map_err(here)?;
                    let mut body = json!({ "index": index_of(&api, &id), "decision": s["decision"] });
                    if let Some(seconds) = s.get("expiresInSeconds") {
                        body["expiresInSeconds"] = seconds.clone();
                    }
                    rig.control("decide", &body);
                }
                // Real time: the wait after a refusal for now is the library's own clock.
                "pause" => std::thread::sleep(std::time::Duration::from_secs_f64(
                    s["seconds"].as_f64().unwrap_or_default(),
                )),
                "revoke" | "revokeQuietly" => {
                    let id = id_of(s, &vars).map_err(here)?;
                    let wait = p == "revoke" && s["wait"] != json!(false);
                    rig.control("revoke", &json!({ "index": index_of(&api, &id), "wait": wait }));
                }
                "advance" => drop(rig.control("advance", &json!({ "seconds": s["seconds"] }))),
                "failNext" => drop(rig.control("failNext", &json!({ "code": s["code"] }))),
                "assertRequests" => {
                    let n = rig.state()["requests"].as_u64().unwrap_or_default();
                    if Some(n) != s["count"].as_u64() {
                        return Err(here(format!("{n} requests reached the VTA")));
                    }
                }
                "assertNoToken" => {
                    let tokens = rig.tokens();
                    if tokens.is_empty() {
                        return Err(here("no token was issued, so the search proves nothing".into()));
                    }
                    let mut haystack = outputs.clone();
                    haystack.push(rig.logs());
                    haystack.extend(
                        rig.state_bytes()
                            .iter()
                            .map(|(_, b)| String::from_utf8_lossy(b).into_owned()),
                    );
                    for t in &tokens {
                        if haystack.iter().any(|h| h.contains(t.as_str())) {
                            return Err(here("a token is in a response, a log or the state directory".into()));
                        }
                    }
                }
                other => return Err(here(format!("unknown provider step {other}"))),
            }
            continue;
        }
        if let Some(act) = s["service"].as_str() {
            match act {
                "stop" => rig.stop(),
                "start" => rig.start(),
                _ => rig.restart(),
            }
            continue;
        }
        let op = s["call"].as_str().ok_or_else(|| here("no call".into()))?;
        let mut body = resolve(s.get("with").unwrap_or(&json!({})), &vars).map_err(here)?;
        if s.get("on").is_some() {
            body["connection"] = json!(id_of(s, &vars).map_err(here)?);
        }
        let auth = s["auth"].as_str().unwrap_or("good");
        let method = s["method"].as_str().unwrap_or("POST");
        let reply = match s["raw"].as_str() {
            Some(raw) => api.raw(method, op, Some(raw), auth),
            None if method == "POST" => api.raw(method, op, Some(&body.to_string()), auth),
            None => api.raw(method, op, None, auth),
        };
        outputs.push(reply.body.to_string());
        let want = &s["expect"];
        if let Some(code) = want["status"].as_u64() {
            if u64::from(reply.status) != code {
                return Err(here(format!(
                    "{op}: wanted status {code}, got {} {}",
                    reply.status, reply.body
                )));
            }
        } else if want.get("error").is_none() && reply.status != 200 {
            return Err(here(format!("{op}: status {} {}", reply.status, reply.body)));
        }
        if let Some(code) = want["error"].as_str() {
            let e = &reply.body["error"];
            if e["code"] != json!(code) {
                return Err(here(format!("{op}: wanted error {code}, got {}", reply.body)));
            }
            for k in ["reason", "message"] {
                if let Some(w) = want.get(k)
                    && &e[k] != w
                {
                    return Err(here(format!("{op}: wanted {k} {w}, got {}", e[k])));
                }
            }
        }
        if let Some(ok) = want.get("ok") {
            subset(&resolve(ok, &vars).map_err(here)?, &reply.body, &here(op.to_owned()))?;
        }
        if let Some(name) = s["as"].as_str()
            && reply.status == 200
        {
            if op == "requestAccess" || op == "requestAccessPersistent" {
                api.ids
                    .lock()
                    .unwrap()
                    .push(reply.body["id"].as_str().unwrap_or_default().to_owned());
            }
            vars.insert(name.to_owned(), reply.body.clone());
        }
    }
    let _: &Arc<Api> = &api;
    Ok(())
}

#[test]
fn every_connect_service_case_passes() {
    let cases = common::spec_json("connect-service/cases.json");
    let list = cases["cases"].as_array().expect("cases");
    assert!(list.len() >= 18, "{} cases", list.len());
    let failures: Vec<String> = list
        .iter()
        .filter_map(|c| {
            let t = std::time::Instant::now();
            let r = std::panic::catch_unwind(|| run(c)).unwrap_or_else(|_| Err(format!("{} panicked", c["id"])));
            eprintln!(
                "{} {:?} {}",
                c["id"],
                t.elapsed(),
                if r.is_ok() { "ok" } else { "FAILED" }
            );
            r.err()
        })
        .collect();
    assert!(
        failures.is_empty(),
        "{} failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
