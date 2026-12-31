//! The runner for the language-neutral cases in `spec/contract/cases.json`. A real implementation's tests call
//! [`run_case`] with their own client and a [`ProviderControl`] that plays the other end.

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use serde::Serialize;
use serde_json::{Value, json};

use crate::client::{Decision, HcpClient, ProviderControl};
use crate::error::{ErrorCode, HcpError};
use crate::types::ConnectionId;

/// The cases file, parsed.
pub struct Contract {
    pub presets: HashMap<String, Vec<Value>>,
    pub cases: Vec<Case>,
}

pub struct Case {
    pub id: String,
    pub steps: Vec<Value>,
}

/// Read `spec/contract/cases.json` from the kit's `spec` directory.
pub fn load(spec_dir: &Path) -> Result<Contract, String> {
    let text = std::fs::read_to_string(spec_dir.join("contract").join("cases.json")).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let arr = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let presets = v["presets"]
        .as_object()
        .map(|m| m.iter().map(|(k, s)| (k.clone(), arr(s))).collect())
        .unwrap_or_default();
    let cases = arr(&v["cases"])
        .iter()
        .map(|c| Case {
            id: c["id"].as_str().unwrap_or_default().to_owned(),
            steps: arr(&c["steps"]),
        })
        .collect();
    Ok(Contract { presets, cases })
}

/// Expand presets, so a case is a flat list of steps.
pub fn flatten(steps: &[Value], presets: &HashMap<String, Vec<Value>>) -> Vec<Value> {
    steps
        .iter()
        .flat_map(|s| match s["preset"].as_str() {
            Some(name) => flatten(presets.get(name).map(Vec::as_slice).unwrap_or(&[]), presets),
            None => vec![s.clone()],
        })
        .collect()
}

/// The operations and codes a contract exercises, for the coverage tests.
pub fn coverage(c: &Contract) -> (std::collections::BTreeSet<String>, std::collections::BTreeSet<String>) {
    let (mut calls, mut errors) = (std::collections::BTreeSet::new(), std::collections::BTreeSet::new());
    for case in &c.cases {
        for s in flatten(&case.steps, &c.presets) {
            if let Some(op) = s["call"].as_str() {
                calls.insert(camel_to_snake(op));
            }
            if s.get("events").is_some() {
                calls.insert("on_event".to_owned());
            }
            if let Some(e) = s["expect"]["error"].as_str() {
                errors.insert(e.to_owned());
            }
        }
    }
    (calls, errors)
}

fn camel_to_snake(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        if ch.is_ascii_uppercase() {
            out.push('_');
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

/// Everything the client handed back (results, errors, events) as JSON text, for the no-token search.
#[derive(Clone, Default)]
pub struct Recording(pub Arc<Mutex<Vec<String>>>);

impl Recording {
    fn push(&self, s: String) {
        self.0.lock().expect("recording").push(s);
    }
    pub fn outputs(&self) -> Vec<String> {
        self.0.lock().expect("recording").clone()
    }
}

/// Fails if any token appears in any output. Exported so a test can show the check can fail.
pub fn leak_check(outputs: &[String], tokens: &[String], message: &str) -> Result<(), String> {
    for t in tokens {
        if outputs.iter().any(|o| o.contains(t.as_str())) {
            return Err(format!("{message} ({}...)", &t[..4]));
        }
    }
    Ok(())
}

/// Drive a future that needs no I/O (the fake's) to completion on this thread.
pub fn block_on<F: Future>(f: F) -> F::Output {
    let mut f = std::pin::pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
        std::thread::yield_now();
    }
}

fn lookup(path: &str, vars: &HashMap<String, Value>) -> Result<Value, String> {
    let mut it = path.split('.');
    let mut v = vars
        .get(it.next().unwrap_or_default())
        .ok_or_else(|| format!("no value for ${path}"))?;
    for k in it {
        v = v.get(k).ok_or_else(|| format!("no value for ${path}"))?;
    }
    Ok(v.clone())
}

fn resolve(v: &Value, vars: &HashMap<String, Value>) -> Result<Value, String> {
    Ok(match v {
        Value::String(s) if s.starts_with('$') => lookup(&s[1..], vars)?,
        Value::Array(a) => Value::Array(a.iter().map(|x| resolve(x, vars)).collect::<Result<_, _>>()?),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| Ok((k.clone(), resolve(x, vars)?)))
                .collect::<Result<_, String>>()?,
        ),
        other => other.clone(),
    })
}

/// Every key of `want` is in `got` with a matching value; arrays match in length and order.
pub fn subset(want: &Value, got: &Value, at: &str) -> Result<(), String> {
    match want {
        Value::Array(w) => {
            let g = got
                .as_array()
                .filter(|g| g.len() == w.len())
                .ok_or_else(|| format!("{at}: wanted {want}, got {got}"))?;
            w.iter()
                .zip(g)
                .enumerate()
                .try_for_each(|(i, (w, g))| subset(w, g, &format!("{at}[{i}]")))
        }
        Value::Object(w) if w.contains_key("$fourDigits") => got
            .as_str()
            .filter(|s| s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit()))
            .map(|_| ())
            .ok_or_else(|| format!("{at}: wanted four digits, got {got}")),
        Value::Object(w) if w.contains_key("$absent") => got
            .is_null()
            .then_some(())
            .ok_or_else(|| format!("{at}: wanted nothing, got {got}")),
        Value::Object(w) => {
            if !got.is_object() {
                return Err(format!("{at}: wanted an object, got {got}"));
            }
            w.iter()
                .try_for_each(|(k, w)| subset(w, got.get(k).unwrap_or(&Value::Null), &format!("{at}.{k}")))
        }
        _ if want == got => Ok(()),
        _ => Err(format!("{at}: wanted {want}, got {got}")),
    }
}

fn handle(step: &Value, vars: &HashMap<String, Value>) -> Result<ConnectionId, String> {
    let on = step["on"].as_str().ok_or("step has no `on`")?;
    if step["raw"].as_bool() == Some(true) {
        return Ok(ConnectionId(on.to_owned()));
    }
    vars.get(on)
        .and_then(|v| v["id"].as_str())
        .map(|s| ConnectionId(s.to_owned()))
        .ok_or_else(|| format!("no connection named {on}"))
}

fn to_json<T: Serialize>(r: Result<T, HcpError>) -> Result<Value, HcpError> {
    r.map(|v| serde_json::to_value(v).expect("serializes"))
}

async fn invoke<C: HcpClient>(
    c: &C,
    op: &str,
    step: &Value,
    vars: &HashMap<String, Value>,
    args: Value,
) -> Result<Value, HcpError> {
    let on = || handle(step, vars).map_err(|e| panic!("{e}")).unwrap();
    fn arg<T: serde::de::DeserializeOwned>(args: &Value, what: &str) -> T {
        serde_json::from_value(args.clone()).unwrap_or_else(|e| panic!("bad `with` for {what}: {e}"))
    }
    match op {
        "requestAccess" => to_json(c.request_access(arg(&args, "requestAccess")).await),
        "waitForGrant" => to_json(c.wait_for_grant(&on(), args["timeoutSeconds"].as_u64()).await),
        "query" => to_json(c.query(&on(), arg(&args, "query")).await),
        "getEntry" => to_json(c.get_entry(&on(), arg(&args, "getEntry")).await),
        "createEntry" => to_json(c.create_entry(&on(), arg(&args, "createEntry")).await),
        "reviseEntry" => to_json(c.revise_entry(&on(), arg(&args, "reviseEntry")).await),
        "withdrawEntry" => to_json(
            c.withdraw_entry(&on(), arg(&args, "withdrawEntry"))
                .await
                .map(|()| json!({})),
        ),
        "readGrant" => to_json(c.read_grant(&on()).await),
        "relinquish" => to_json(c.relinquish(&on()).await.map(|()| json!({}))),
        "reportSharing" => to_json(
            c.report_sharing(&on(), arg(&args, "reportSharing"))
                .await
                .map(|()| json!({})),
        ),
        "connections" => Ok(serde_json::to_value(c.connections()).expect("serializes")),
        "confirm" => to_json(c.confirm(&on())),
        other => panic!("unknown call {other}"),
    }
}

/// Run one case against a client and the provider that plays the other end. `Err` carries the first mismatch.
pub fn run_case<C: HcpClient, P: ProviderControl>(
    case: &Case,
    presets: &HashMap<String, Vec<Value>>,
    client: &C,
    provider: &P,
    recording: &Recording,
) -> Result<(), String> {
    let mut vars: HashMap<String, Value> = HashMap::new();
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let sub = {
        let (seen, recording) = (seen.clone(), recording.clone());
        client.on_event(Box::new(move |e| {
            let v = serde_json::to_value(&e).expect("serializes");
            recording.push(v.to_string());
            seen.lock().expect("events").push(v);
        }))
    };
    let result = (|| {
        for (i, s) in flatten(&case.steps, presets).iter().enumerate() {
            let here = |what: String| format!("{} step {}: {what}", case.id, i + 1);
            if let Some(p) = s["provider"].as_str() {
                match p {
                    "decide" => {
                        let d = match s["decision"].as_str() {
                            Some("approve") => Decision::Approve,
                            Some("decline") => Decision::Decline,
                            _ => Decision::Deny,
                        };
                        provider.decide(&handle(s, &vars).map_err(here)?, d);
                    }
                    "revoke" => provider.revoke(&handle(s, &vars).map_err(here)?),
                    "advance" => provider.advance(s["seconds"].as_u64().ok_or_else(|| here("no seconds".into()))?),
                    "failNext" => {
                        let code: ErrorCode =
                            serde_json::from_value(s["code"].clone()).map_err(|e| here(e.to_string()))?;
                        provider.fail_next(code);
                    }
                    "setReachable" => provider.set_reachable(s["value"].as_bool().unwrap_or(true)),
                    "addDirective" => {
                        provider.add_directive(&handle(s, &vars).map_err(here)?, s["text"].as_str().unwrap_or_default())
                    }
                    "assertNothingWritten" => {
                        if provider.writes_received() != 0 {
                            return Err(here(format!(
                                "{} writes reached the provider",
                                provider.writes_received()
                            )));
                        }
                    }
                    "assertNoToken" => {
                        recording.push(serde_json::to_string(&client.connections()).expect("serializes"));
                        let tokens = provider.issued_tokens();
                        if tokens.is_empty() {
                            return Err(here("no token was issued, so the search proves nothing".into()));
                        }
                        leak_check(&recording.outputs(), &tokens, &here("token found in an output".into()))?;
                    }
                    other => return Err(here(format!("unknown provider step {other}"))),
                }
                continue;
            }
            if let Some(want) = s.get("events") {
                let want = resolve(want, &vars).map_err(here)?;
                let got = Value::Array(std::mem::take(&mut *seen.lock().expect("events")));
                subset(&want, &got, &here("events".into()))?;
                continue;
            }
            let op = s["call"].as_str().ok_or_else(|| here("no call".into()))?;
            let args = resolve(s.get("with").unwrap_or(&Value::Null), &vars).map_err(here)?;
            let outcome = block_on(invoke(client, op, s, &vars, args));
            match &outcome {
                Ok(v) => recording.push(v.to_string()),
                Err(e) => {
                    recording.push(serde_json::to_string(e).expect("serializes"));
                    recording.push(format!("{e} {e:?}"));
                }
            }
            let want = &s["expect"];
            if let Some(code) = want["error"].as_str() {
                let e = outcome
                    .as_ref()
                    .err()
                    .ok_or_else(|| here(format!("{op}: wanted error {code}, got {}", outcome.as_ref().unwrap())))?;
                if e.code.as_str() != code {
                    return Err(here(format!("{op}: wanted error {code}, got {}", e.code.as_str())));
                }
                if let Some(r) = want["reason"].as_str() {
                    if e.reason.map(|r| r.as_str()) != Some(r) {
                        return Err(here(format!("{op}: wanted reason {r}, got {:?}", e.reason)));
                    }
                }
                if let Some(m) = want["message"].as_str() {
                    if e.message != m {
                        return Err(here(format!("{op}: wanted message {m}, got {}", e.message)));
                    }
                }
                if let Some(n) = want["retryAfter"].as_u64() {
                    if e.retry_after != Some(n) {
                        return Err(here(format!("{op}: wanted retryAfter {n}, got {:?}", e.retry_after)));
                    }
                }
            } else {
                let v = outcome
                    .as_ref()
                    .map_err(|e| here(format!("{op}: unexpected error {e}")))?;
                if let Some(ok) = want.get("ok") {
                    subset(&resolve(ok, &vars).map_err(here)?, v, &here(op.to_owned()))?;
                }
            }
            if let (Some(name), Ok(v)) = (s["as"].as_str(), &outcome) {
                vars.insert(name.to_owned(), v.clone());
            }
        }
        Ok(())
    })();
    client.off_event(sub);
    result
}
