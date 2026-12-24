//! A rig for the tests: the real `vta-kit-connect` and `fake-vta` binaries as processes, a blocking client of the
//! local API that implements the kit's `HcpClient`, and a provider control over the fake VTA's control routes.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use vta_kit_connect_service::fake::send_blocking;
use vta_kit_interface::client::Decision;
use vta_kit_interface::{
    AccessRequest, ConnectionId, ConnectionInfo, CreateEntryRequest, Entry, EntryResult, ErrorCode, GetEntryRequest,
    GrantInfo, HcpClient, HcpError, HcpEvent, ProviderControl, QueryRequest, QueryResult, ReportSharingRequest,
    ReviseEntryRequest, Subscription, WithdrawEntryRequest,
};

pub const SECRET: &str = "test-secret-0123456789-abcdefghij";
pub const APP: &str = "Test site";

pub fn spec_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec")
}

pub fn spec_json(rel: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(spec_dir().join(rel)).expect("spec file")).expect("json")
}

struct Proc {
    child: Child,
    log: PathBuf,
}

impl Proc {
    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        self.kill();
    }
}

/// One fake VTA and one service over it, with a state directory that outlives the service.
pub struct Rig {
    pub dir: tempfile::TempDir,
    vta: Proc,
    service: Mutex<Option<Proc>>,
    pub vta_url: String,
    pub vta_did: String,
    base: Mutex<String>,
    pub secret: String,
    pub hold_seconds: u64,
    starts: Mutex<u32>,
}

fn first_line(child: &mut Child) -> String {
    let out = child.stdout.take().expect("piped stdout");
    let mut reader = BufReader::new(out);
    let mut line = String::new();
    reader.read_line(&mut line).expect("a first line");
    // The rest of stdout goes to the log file by the child's own redirection of stderr; keep draining so it never blocks.
    std::thread::spawn(move || {
        let mut sink = Vec::new();
        let _ = reader.read_to_end(&mut sink);
    });
    line
}

impl Rig {
    pub fn new() -> Arc<Self> {
        Self::with_hold(300)
    }

    pub fn with_hold(hold_seconds: u64) -> Arc<Self> {
        let dir = tempfile::Builder::new()
            .prefix("connect-rig-")
            .tempdir()
            .expect("tempdir");
        let log = dir.path().join("fake-vta.log");
        let mut child = Command::new(env!("CARGO_BIN_EXE_fake-vta"))
            .arg("127.0.0.1:0")
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(&log).expect("log"))
            .spawn()
            .expect("fake-vta starts");
        let line = first_line(&mut child);
        let info: Value = serde_json::from_str(line.trim()).expect("the fake VTA's first line");
        let rig = Arc::new(Self {
            vta_url: info["url"].as_str().expect("url").to_owned(),
            vta_did: info["did"].as_str().expect("did").to_owned(),
            vta: Proc { child, log },
            dir,
            service: Mutex::new(None),
            base: Mutex::new(String::new()),
            secret: SECRET.to_owned(),
            hold_seconds,
            starts: Mutex::new(0),
        });
        rig.start();
        rig
    }

    pub fn state_dir(&self) -> PathBuf {
        self.dir.path().join("state")
    }

    fn spawn(&self, extra: &[&str]) -> (Child, PathBuf) {
        let n = {
            let mut s = self.starts.lock().unwrap();
            *s += 1;
            *s
        };
        let log = self.dir.path().join(format!("service-{n}.log"));
        let child = Command::new(env!("CARGO_BIN_EXE_vta-kit-connect"))
            .args([
                "--app-name",
                APP,
                "--listen",
                "127.0.0.1:0",
                "--fake-vta",
                &self.vta_url,
            ])
            .args(["--hold-seconds", &self.hold_seconds.to_string(), "--state-dir"])
            .arg(self.state_dir())
            .args(extra)
            .env("VTA_KIT_CONNECT_SECRET", &self.secret)
            .env("RUST_LOG", "info,vta_kit_connect_service=debug")
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(&log).expect("log"))
            .spawn()
            .expect("the service starts");
        (child, log)
    }

    /// Start the service (after `stop`). Waits for it to listen.
    pub fn start(&self) {
        let (mut child, log) = self.spawn(&[]);
        let line = first_line(&mut child);
        let addr = line
            .trim()
            .strip_prefix("listening on ")
            .unwrap_or_else(|| panic!("the service said {line:?}"))
            .to_owned();
        *self.base.lock().unwrap() = format!("http://{addr}");
        *self.service.lock().unwrap() = Some(Proc { child, log });
    }

    /// Stop the service the hard way (a crash): no shutdown code runs.
    pub fn stop(&self) {
        if let Some(mut p) = self.service.lock().unwrap().take() {
            p.kill();
        }
    }

    pub fn restart(&self) {
        self.stop();
        self.start();
    }

    pub fn base(&self) -> String {
        self.base.lock().unwrap().clone()
    }

    /// Every log of every run of the service and of the fake VTA, as text.
    pub fn logs(&self) -> String {
        let mut text = String::new();
        let mut paths: Vec<PathBuf> = std::fs::read_dir(self.dir.path())
            .expect("dir")
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "log"))
            .collect();
        paths.sort();
        for p in paths {
            text.push_str(&std::fs::read_to_string(p).unwrap_or_default());
        }
        text
    }

    pub fn control(&self, route: &str, body: &Value) -> Value {
        let (status, v) = send_blocking(
            "POST",
            &format!("{}/control/{route}", self.vta_url),
            Some(body),
            &[],
            60,
        )
        .expect("control call");
        assert_eq!(status, 200, "control {route}: {v}");
        v
    }

    pub fn state(&self) -> Value {
        send_blocking("GET", &format!("{}/control/state", self.vta_url), None, &[], 10)
            .expect("state")
            .1
    }

    pub fn tokens(&self) -> Vec<String> {
        self.state()["tokens"]
            .as_array()
            .expect("tokens")
            .iter()
            .filter_map(|t| t.as_str().map(str::to_owned))
            .collect()
    }

    /// Every byte of every file under the state directory.
    pub fn state_bytes(&self) -> Vec<(PathBuf, Vec<u8>)> {
        fn walk(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if let Ok(b) = std::fs::read(&p) {
                    out.push((p, b));
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.state_dir(), &mut out);
        out
    }
}

/// A call to the API: the status and the JSON body.
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

type Handler = Box<dyn Fn(HcpEvent) + Send + Sync>;

pub struct Api {
    pub rig: Arc<Rig>,
    /// Connection ids in the order they were first answered: the fake VTA numbers its requests the same way.
    pub ids: Arc<Mutex<Vec<String>>>,
    handlers: Mutex<Vec<(u64, Handler)>>,
    cursor: Mutex<Option<u64>>,
    next_sub: Mutex<u64>,
}

impl Api {
    pub fn new(rig: &Arc<Rig>) -> Arc<Self> {
        Arc::new(Self {
            rig: rig.clone(),
            ids: Arc::default(),
            handlers: Mutex::default(),
            cursor: Mutex::default(),
            next_sub: Mutex::default(),
        })
    }

    /// A raw call: `auth` is `good`, `none` or `wrong`.
    pub fn raw(&self, method: &str, op: &str, body: Option<&str>, auth: &str) -> Reply {
        let bearer = match auth {
            "none" => None,
            "wrong" => Some("Bearer not-the-secret-0123456789-abcdef".to_owned()),
            _ => Some(format!("Bearer {}", self.rig.secret)),
        };
        let headers: Vec<(&str, &str)> = bearer
            .as_deref()
            .map(|b| vec![("Authorization", b)])
            .unwrap_or_default();
        let url = format!("{}/v1/{op}", self.rig.base());
        let value = body.map(|b| serde_json::from_str::<Value>(b).unwrap_or(Value::String(b.to_owned())));
        // A body that is not JSON is sent as it is, through a raw socket.
        let (status, body) = match (&value, body) {
            (Some(Value::String(_)), Some(raw)) => raw_post(&url, raw, &headers),
            _ => send_blocking(method, &url, value.as_ref(), &headers, 20).unwrap_or_else(|e| panic!("{op}: {e}")),
        };
        Reply { status, body }
    }

    pub fn post(&self, op: &str, body: &Value) -> Reply {
        self.raw("POST", op, Some(&body.to_string()), "good")
    }

    fn call<T: serde::de::DeserializeOwned>(&self, op: &str, body: Value) -> Result<T, HcpError> {
        let r = self.post(op, &body);
        let out = if r.status == 200 {
            Ok(serde_json::from_value(r.body).unwrap_or_else(|e| panic!("{op}: an unexpected answer: {e}")))
        } else {
            Err(serde_json::from_value::<HcpError>(r.body["error"].clone())
                .unwrap_or_else(|e| panic!("{op}: status {}: {e}", r.status)))
        };
        self.drain();
        out
    }

    /// Poll the events and hand them to the subscribers.
    pub fn drain(&self) {
        if self.handlers.lock().unwrap().is_empty() {
            return;
        }
        let after = *self.cursor.lock().unwrap();
        let body = after.map_or_else(|| json!({}), |a| json!({ "after": a }));
        let r = self.post("onEvent", &body);
        if r.status != 200 {
            return;
        }
        *self.cursor.lock().unwrap() = r.body["cursor"].as_u64();
        for e in r.body["events"].as_array().cloned().unwrap_or_default() {
            let event: HcpEvent = serde_json::from_value(e).expect("an event");
            for (_, h) in self.handlers.lock().unwrap().iter() {
                h(event.clone());
            }
        }
    }

    fn note(&self, c: &ConnectionInfo) {
        let mut ids = self.ids.lock().unwrap();
        if !ids.contains(&c.id.0) {
            ids.push(c.id.0.clone());
        }
    }
}

fn raw_post(url: &str, body: &str, headers: &[(&str, &str)]) -> (u16, Value) {
    use std::io::Write;
    let rest = url.strip_prefix("http://").expect("http");
    let (host, path) = rest.split_once('/').expect("path");
    let mut stream = std::net::TcpStream::connect(host).expect("connect");
    let mut text = format!(
        "POST /{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (k, v) in headers {
        text.push_str(&format!("{k}: {v}\r\n"));
    }
    text.push_str("\r\n");
    text.push_str(body);
    stream.write_all(text.as_bytes()).expect("write");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("read");
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

impl HcpClient for Api {
    async fn request_access(&self, request: AccessRequest) -> Result<ConnectionInfo, HcpError> {
        let c: ConnectionInfo = self.call("requestAccess", serde_json::to_value(request).unwrap())?;
        self.note(&c);
        Ok(c)
    }

    async fn wait_for_grant(
        &self,
        connection: &ConnectionId,
        timeout_seconds: Option<u64>,
    ) -> Result<ConnectionInfo, HcpError> {
        self.call(
            "waitForGrant",
            json!({ "connection": connection, "timeoutSeconds": timeout_seconds }),
        )
    }

    async fn query(&self, connection: &ConnectionId, request: QueryRequest) -> Result<QueryResult, HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call("query", body)
    }

    async fn get_entry(&self, connection: &ConnectionId, request: GetEntryRequest) -> Result<EntryResult, HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call("getEntry", body)
    }

    async fn create_entry(&self, connection: &ConnectionId, request: CreateEntryRequest) -> Result<Entry, HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call("createEntry", body)
    }

    async fn revise_entry(&self, connection: &ConnectionId, request: ReviseEntryRequest) -> Result<Entry, HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call("reviseEntry", body)
    }

    async fn withdraw_entry(&self, connection: &ConnectionId, request: WithdrawEntryRequest) -> Result<(), HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call::<Value>("withdrawEntry", body).map(drop)
    }

    async fn read_grant(&self, connection: &ConnectionId) -> Result<GrantInfo, HcpError> {
        self.call("readGrant", json!({ "connection": connection }))
    }

    async fn relinquish(&self, connection: &ConnectionId) -> Result<(), HcpError> {
        self.call::<Value>("relinquish", json!({ "connection": connection }))
            .map(drop)
    }

    async fn report_sharing(&self, connection: &ConnectionId, request: ReportSharingRequest) -> Result<(), HcpError> {
        let mut body = serde_json::to_value(request).unwrap();
        body["connection"] = json!(connection);
        self.call::<Value>("reportSharing", body).map(drop)
    }

    fn on_event(&self, handler: Handler) -> Subscription {
        let first = self.handlers.lock().unwrap().is_empty();
        let id = {
            let mut n = self.next_sub.lock().unwrap();
            *n += 1;
            *n
        };
        if first {
            // Start the subscription: the cursor is where events begin.
            let r = self.post("onEvent", &json!({}));
            *self.cursor.lock().unwrap() = r.body["cursor"].as_u64();
        }
        self.handlers.lock().unwrap().push((id, handler));
        Subscription(id)
    }

    fn off_event(&self, subscription: Subscription) {
        self.handlers.lock().unwrap().retain(|(i, _)| *i != subscription.0);
    }

    fn connections(&self) -> Vec<ConnectionInfo> {
        let r = self.post("connections", &json!({}));
        let list = serde_json::from_value(r.body["connections"].clone()).expect("connections");
        self.drain();
        list
    }

    fn confirm(&self, connection: &ConnectionId) -> Result<ConnectionInfo, HcpError> {
        // `confirm` is local in the interface; here it is a call, and the trait is not async.
        let r = self.post("confirm", &json!({ "connection": connection }));
        let out = if r.status == 200 {
            Ok(serde_json::from_value(r.body).expect("a connection"))
        } else {
            Err(serde_json::from_value::<HcpError>(r.body["error"].clone()).expect("an error"))
        };
        self.drain();
        out
    }
}

/// The provider side, played through the fake VTA's control routes.
pub struct Control {
    pub api: Arc<Api>,
}

impl Control {
    fn index(&self, c: &ConnectionId) -> usize {
        self.api
            .ids
            .lock()
            .unwrap()
            .iter()
            .position(|i| *i == c.0)
            .unwrap_or_else(|| panic!("{c} was not answered by the service"))
    }
}

impl ProviderControl for Control {
    fn decide(&self, connection: &ConnectionId, decision: Decision) {
        let d = match decision {
            Decision::Approve => "approve",
            Decision::Decline => "decline",
            _ => "deny",
        };
        self.api
            .rig
            .control("decide", &json!({ "index": self.index(connection), "decision": d }));
    }

    fn revoke(&self, connection: &ConnectionId) {
        self.api
            .rig
            .control("revoke", &json!({ "index": self.index(connection) }));
        self.api.drain();
    }

    fn advance(&self, seconds: u64) {
        self.api.rig.control("advance", &json!({ "seconds": seconds }));
        self.api.drain();
    }

    fn fail_next(&self, code: ErrorCode) {
        self.api.rig.control("failNext", &json!({ "code": code.as_str() }));
    }

    fn set_reachable(&self, reachable: bool) {
        self.api.rig.control("setReachable", &json!({ "value": reachable }));
    }

    fn add_directive(&self, connection: &ConnectionId, text: &str) {
        self.api.rig.control(
            "addDirective",
            &json!({ "index": self.index(connection), "text": text }),
        );
    }

    fn issued_tokens(&self) -> Vec<String> {
        self.api.rig.tokens()
    }

    fn writes_received(&self) -> usize {
        self.api.rig.state()["writes"].as_u64().unwrap_or_default() as usize
    }
}
