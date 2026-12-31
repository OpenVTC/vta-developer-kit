//! What the service refuses: a non-loopback address, a weak secret, a caller with no secret or a wrong one, a request
//! that names another host; and what it never holds: a token in a response, a log line or a file in the clear.

mod common;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Command, Stdio};

use common::{APP, Api, Rig, SECRET};
use serde_json::json;
use vta_kit_connect_service::config::{ConfigError, ServiceConfig, check_listen};

fn run_service(listen: &str, secret: &str) -> (i32, String) {
    let dir = tempfile::tempdir().expect("dir");
    let out = Command::new(env!("CARGO_BIN_EXE_vta-kit-connect"))
        .args(["--app-name", APP, "--listen", listen, "--state-dir"])
        .arg(dir.path())
        .env("VTA_KIT_CONNECT_SECRET", secret)
        .stdin(Stdio::null())
        .output()
        .expect("runs");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn a_non_loopback_address_is_refused() {
    for addr in [
        "0.0.0.0:0",
        "192.0.2.10:7878",
        "[::]:0",
        "[2001:db8::1]:7878",
        "10.1.2.3:80",
    ] {
        let (code, err) = run_service(addr, SECRET);
        assert_eq!(code, 2, "{addr} must not start: {err}");
        assert!(err.contains("loopback"), "{addr}: {err}");
        assert!(!err.contains(SECRET));
        let parsed: SocketAddr = addr.parse().unwrap();
        assert_eq!(check_listen(parsed), Err(ConfigError::NotLoopback(parsed)));
    }
    for addr in ["127.0.0.1:0", "127.9.9.9:0", "[::1]:0"] {
        assert!(check_listen(addr.parse().unwrap()).is_ok(), "{addr}");
    }
}

#[test]
fn a_missing_or_short_secret_is_refused() {
    for secret in ["", "short", "   ", " leading-and-trailing-space-0123456789 "] {
        let (code, err) = run_service("127.0.0.1:0", secret);
        assert_eq!(code, 2, "{secret:?} must not start");
        assert!(err.contains("secret"), "{err}");
    }
    let cfg = ServiceConfig::new(APP, "127.0.0.1:0".parse().unwrap(), SECRET, "/nowhere");
    assert_eq!(cfg.validate(), Ok(()));
    assert!(!format!("{cfg:?}").contains(SECRET), "Debug must not print the secret");
}

#[test]
fn a_caller_with_no_secret_or_a_wrong_one_gets_the_same_refusal_and_nothing_happens() {
    let rig = Rig::new();
    let api = Api::new(&rig);
    let body = json!({ "target": { "vta": rig.vta_did }, "label": "x", "categories": ["travel_preferences"],
                       "purposes": ["https://purposes.example/travel-booking"], "actions": ["read"] });
    let none = api.raw("POST", "requestAccess", Some(&body.to_string()), "none");
    let wrong = api.raw("POST", "requestAccess", Some(&body.to_string()), "wrong");
    assert_eq!((none.status, wrong.status), (401, 401));
    assert_eq!(none.body, wrong.body, "the answer does not say which it was");
    // A secret of the right length with one byte changed, and one that is a prefix, are refused too.
    for bad in [
        format!("{}X", SECRET),
        SECRET[..SECRET.len() - 1].to_owned(),
        SECRET.to_uppercase(),
    ] {
        let r = send(
            &rig,
            &format!(
                "POST /v1/connections HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {bad}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert!(r.starts_with("HTTP/1.1 401"), "{bad}: {r}");
    }
    // A scheme other than Bearer, and an empty bearer, are refused.
    for header in [
        "Authorization: Basic dGVzdDp0ZXN0",
        "Authorization: Bearer ",
        "Authorization:",
    ] {
        let r = send(
            &rig,
            &format!(
                "POST /v1/connections HTTP/1.1\r\nHost: 127.0.0.1\r\n{header}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert!(r.starts_with("HTTP/1.1 401"), "{header}: {r}");
    }
    assert_eq!(rig.state()["requests"], json!(0), "the VTA heard nothing from them");
    assert_eq!(api.post("connections", &json!({})).body, json!({ "connections": [] }));
}

fn send(rig: &Rig, text: &str) -> String {
    let addr = rig.base().strip_prefix("http://").unwrap().to_owned();
    let mut s = TcpStream::connect(addr).expect("connect");
    s.write_all(text.as_bytes()).expect("write");
    let mut out = String::new();
    s.read_to_string(&mut out).expect("read");
    out
}

#[test]
fn a_request_for_another_host_is_refused_even_with_the_secret() {
    let rig = Rig::new();
    for host in ["evil.example", "evil.example:7878", "127.0.0.1.evil.example", ""] {
        let r = send(
            &rig,
            &format!(
                "POST /v1/connections HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {SECRET}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert!(r.starts_with("HTTP/1.1 401"), "Host {host:?}: {r}");
    }
    for host in ["localhost:1234", "127.0.0.1", "[::1]:99"] {
        let r = send(
            &rig,
            &format!(
                "POST /v1/connections HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {SECRET}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert!(r.starts_with("HTTP/1.1 200"), "Host {host:?}: {r}");
    }
}

#[test]
fn no_token_is_in_a_response_a_log_or_a_file_in_the_clear() {
    let rig = Rig::new();
    let api = Api::new(&rig);
    let target = json!({ "target": { "vta": rig.vta_did }, "label": "x", "categories": ["travel_preferences"],
                         "purposes": ["https://purposes.example/travel-booking"], "actions": ["read", "write"] });
    let mut outputs = Vec::new();
    let c = api.post("requestAccess", &target);
    outputs.push(c.body.to_string());
    let id = c.body["id"].as_str().unwrap().to_owned();
    api.ids.lock().unwrap().push(id.clone());
    rig.control("decide", &json!({ "index": 0, "decision": "approve" }));
    for (op, body) in [
        ("waitForGrant", json!({ "connection": id, "timeoutSeconds": 5 })),
        ("confirm", json!({ "connection": id })),
        (
            "query",
            json!({ "connection": id, "purpose": "https://purposes.example/travel-booking" }),
        ),
        ("readGrant", json!({ "connection": id })),
        (
            "createEntry",
            json!({ "connection": id, "category": "travel_preferences", "value": "Window seat", "purpose": "https://purposes.example/travel-booking", "idempotencyKey": "k" }),
        ),
        ("connections", json!({})),
        ("onEvent", json!({})),
    ] {
        outputs.push(api.post(op, &body).body.to_string());
    }
    // An error path too: the provider refuses the token.
    rig.control("failNext", &json!({ "code": "invalid-token" }));
    outputs.push(
        api.post(
            "query",
            &json!({ "connection": id, "purpose": "https://purposes.example/travel-booking" }),
        )
        .body
        .to_string(),
    );
    rig.restart();
    outputs.push(api.post("connections", &json!({})).body.to_string());
    let tokens = rig.tokens();
    assert_eq!(tokens.len(), 1);
    let mut haystack = outputs;
    haystack.push(rig.logs());
    for (path, bytes) in rig.state_bytes() {
        assert!(
            !bytes.is_empty() || path.extension().is_some_and(|e| e == "lock"),
            "{path:?}"
        );
        haystack.push(String::from_utf8_lossy(&bytes).into_owned());
    }
    assert!(
        rig.state_bytes().len() >= 3,
        "the state is kept in files: {:?}",
        rig.state_bytes().iter().map(|(p, _)| p).collect::<Vec<_>>()
    );
    for t in &tokens {
        assert!(
            haystack.iter().all(|h| !h.contains(t.as_str())),
            "the token is somewhere it must not be"
        );
    }
    // The secret is nowhere but the caller's header and the service's environment.
    assert!(haystack.iter().all(|h| !h.contains(SECRET)));
}

#[test]
fn control_the_search_finds_a_token_where_one_is_put() {
    let rig = Rig::new();
    let t = "hcp_at_0123456789abcdef";
    assert!(format!("body {t}").contains(t));
    assert!(!rig.logs().contains(t));
}

/// `docker stop` and a service manager send SIGTERM: the service closes its sessions and exits cleanly, rather than
/// being killed by the signal.
#[cfg(unix)]
#[test]
fn a_termination_signal_stops_the_service_cleanly() {
    use std::io::{BufRead, BufReader};
    let dir = tempfile::tempdir().expect("dir");
    for signal in ["-TERM", "-INT"] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_vta-kit-connect"))
            .args(["--app-name", APP, "--listen", "127.0.0.1:0", "--state-dir"])
            .arg(dir.path())
            .env("VTA_KIT_CONNECT_SECRET", SECRET)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("starts");
        let mut line = String::new();
        BufReader::new(child.stdout.take().expect("piped"))
            .read_line(&mut line)
            .expect("a first line");
        assert!(line.starts_with("listening on "), "{line:?}");
        let sent = Command::new("kill")
            .args([signal, &child.id().to_string()])
            .status()
            .expect("kill runs");
        assert!(sent.success());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        let status = loop {
            if let Some(status) = child.try_wait().expect("wait") {
                break status;
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                panic!("{signal}: the service did not stop");
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert_eq!(status.code(), Some(0), "{signal}: {status:?}");
    }
}
