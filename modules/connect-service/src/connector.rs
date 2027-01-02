//! The interface's rules (`spec/interface.md`) over the Rust library `vta-hcp-client`.
//!
//! One `vta_hcp_client::HcpClient` per VTA, each with a client identity the service minted and kept sealed. The service
//! hands a caller a connection (the library's handle) and never a token: every answer is built here from the library's
//! scrubbed one, and every error is a fixed message of the interface.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::Notify;
use vta_hcp_client::vta_sdk::session::{RecordStore, SealKey};
use vta_hcp_client::{
    ClientSecrets, EndReason, GrantInfo, GrantStatus, GrantStore, HcpClient, HcpConfig, HcpError as LibError, HcpEvent,
    HcpObserver, HcpWire, QueryArgs,
};
use vta_kit_interface::links::match_number;
use vta_kit_interface::{AccessRequest, ErrorCode, GrantType, HcpError, Reason};

use crate::clock::Clock;
use crate::time::parse_rfc3339;

/// Gives the wire for a VTA, in place of connecting to it (the test build's fake VTA).
pub type WireFactory = Arc<dyn Fn(&str) -> Option<Arc<dyn HcpWire>> + Send + Sync>;

const AUTHORIZATION_TYPE: &str = "https://hcp.example/spec/authorization/context-access";
const ENTRY_SCHEMA: &str = "https://hcp.example/spec/entry/2.0";
const GENERAL_CONTEXT_PROFILE: &str = "https://hcp.example/spec/profiles/general-context/2.0";
const MAX_GRANT_SECONDS: u64 = 24 * 3600;
/// How many events are kept for a caller that is slow to ask.
const EVENT_CAPACITY: usize = 1000;
const INDEX_KEY: &str = "connect-service:vtas";
const ENDED_KEY: &str = "connect-service:ended";
/// How many ended connections are remembered across restarts; the oldest is forgotten first.
const ENDED_CAPACITY: usize = 1000;

/// How a connection ended, in the interface's terms.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    Declined,
    Denied,
    Expired,
    Revoked,
    Relinquished,
}

impl Ended {
    fn as_str(self) -> &'static str {
        match self {
            Self::Declined => "declined",
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Revoked => "revoked",
            Self::Relinquished => "relinquished",
        }
    }

    fn from_kept(reason: &str) -> Option<Self> {
        [
            Self::Declined,
            Self::Denied,
            Self::Expired,
            Self::Revoked,
            Self::Relinquished,
        ]
        .into_iter()
        .find(|how| how.as_str() == reason)
    }

    fn error(self) -> HcpError {
        match self {
            Self::Declined => HcpError::new(ErrorCode::Declined),
            Self::Expired => HcpError::new(ErrorCode::Expired),
            Self::Revoked => HcpError::new(ErrorCode::Revoked),
            Self::Denied => HcpError::not_connected(Reason::Denied),
            Self::Relinquished => HcpError::not_connected(Reason::Relinquished),
        }
    }
}

/// What the service itself knows of one connection, beside what the library holds.
struct Meta {
    vta: String,
    /// The caller's name for the connection. After a restart it is the configured application name: the library keeps
    /// no label with a grant.
    label: String,
    /// The four digits a wallet may ask the person to type, while the request is pending (spec/interface.md).
    match_number: Option<String>,
    requested_ms: u64,
    /// How long it may stay pending: the hold, and for a grant to keep the VTA's election window after it.
    pending_ms: u64,
    /// When the grant ends (milliseconds), once it is known: what tells `expired` from `revoked` when the VTA refuses a token.
    end_ms: Option<u64>,
    /// How the connection ended, and whether it was confirmed then. Final, and kept across a restart: the library
    /// forgets a grant once it has ended.
    ended: Option<(Ended, bool)>,
    seen_directives: HashSet<String>,
}

/// What is kept of an ended connection: no token, key or entry.
#[derive(serde::Serialize, serde::Deserialize)]
struct KeptEnd {
    id: String,
    vta: String,
    reason: String,
    confirmed: bool,
    requested_ms: u64,
}

/// The events a caller reads with `onEvent`, each with a sequence number, and what has been told already.
#[derive(Default)]
pub struct EventLog {
    inner: Mutex<EventState>,
    notify: Notify,
}

#[derive(Default)]
struct EventState {
    next: u64,
    buf: VecDeque<(u64, Value)>,
    /// One terminal event (`revoked` or `expired`) per connection.
    terminal: HashSet<String>,
}

impl EventLog {
    fn push(&self, event: Value) {
        let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        s.next += 1;
        let seq = s.next;
        s.buf.push_back((seq, event));
        while s.buf.len() > EVENT_CAPACITY {
            s.buf.pop_front();
        }
        drop(s);
        self.notify.notify_waiters();
    }

    /// `revoked` or `expired`, once for a connection.
    fn terminal(&self, kind: &str, connection: &str) {
        {
            let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !s.terminal.insert(connection.to_owned()) {
                return;
            }
        }
        self.push(json!({ "type": kind, "connection": connection }));
    }

    /// Resolves when an event is pushed.
    pub fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.notify.notified()
    }

    /// The newest sequence number: where a new subscriber starts.
    pub fn cursor(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).next
    }

    /// Events after `after`, and the cursor to ask from next.
    pub fn after(&self, after: u64) -> (Vec<Value>, u64) {
        let s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let events = s
            .buf
            .iter()
            .filter(|(n, _)| *n > after)
            .map(|(_, e)| e.clone())
            .collect();
        (events, s.next.max(after))
    }
}

/// What the library tells, turned into events. A directive event comes from an answer (once per directive), not from here.
struct Sink(Arc<EventLog>);

impl HcpObserver for Sink {
    fn on_event(&self, event: &HcpEvent) {
        match event {
            HcpEvent::Revoked { handles, .. } => handles.iter().for_each(|h| self.0.terminal("revoked", h)),
            HcpEvent::Renewed { handle, .. } => self.0.push(json!({ "type": "renewed", "connection": handle })),
            HcpEvent::Ended { handle, reason, .. } => match reason {
                EndReason::TokenRefused { .. } | EndReason::Unreadable => self.0.terminal("revoked", handle),
                EndReason::RenewalRefused { code } if code.to_lowercase().contains("revoked") => {
                    self.0.terminal("revoked", handle);
                }
                EndReason::RenewalRefused { .. } | EndReason::Expired => self.0.terminal("expired", handle),
                _ => {}
            },
            _ => {}
        }
    }
}

/// The service's heart: the interface over the library.
pub struct Connector {
    app_name: String,
    hold_ms: u64,
    election_window_ms: u64,
    clock: Arc<dyn Clock>,
    records: Arc<RecordStore>,
    #[cfg(feature = "fake-vta")]
    wires: Option<WireFactory>,
    clients: tokio::sync::Mutex<HashMap<String, Arc<HcpClient>>>,
    metas: Mutex<HashMap<String, Meta>>,
    events: Arc<EventLog>,
}

/// A client over a wire given to it (`with_wire`) does not read what the VTA pushes: its host does. Real clients start
/// their own listener when they connect. This is that host, for the test build.
#[cfg(feature = "fake-vta")]
fn pump_inbound(client: &Arc<HcpClient>, wire: Arc<dyn HcpWire>) {
    let weak = Arc::downgrade(client);
    tokio::spawn(async move {
        loop {
            let doc = wire.next_inbound(2).await;
            let Some(c) = weak.upgrade() else { break };
            match doc {
                Ok(Some(doc)) => c.handle_inbound(doc).await,
                Ok(None) => {}
                Err(_) => tokio::time::sleep(Duration::from_millis(300)).await,
            }
        }
    });
}

fn lib_to_kit(e: &LibError) -> HcpError {
    match e {
        LibError::UnknownHandle { .. } => HcpError::not_connected(Reason::UnknownConnection),
        LibError::NotGranted { .. } => HcpError::not_connected(Reason::Pending),
        LibError::GrantEnded { reason, .. } => end_of(reason).error(),
        LibError::InvalidArguments(_)
        | LibError::TokenInRequest
        | LibError::InvalidRequest { .. }
        | LibError::ThreadInUse { .. } => HcpError::new(ErrorCode::MalformedRequest),
        LibError::Refused { code, .. } => code_of(code),
        // The VTA refused a renewal, a check or a held request only for now: the connection stays, and a later call asks
        // again (after the library's wait).
        LibError::PutOff { .. } => HcpError::new(ErrorCode::SubjectUnavailable),
        // The answer came, but the key that signed it could not be looked up: as with no answer, what was asked may have been done.
        LibError::NoAnswer(_) | LibError::NotChecked { .. } | LibError::Connect(_) => {
            HcpError::new(ErrorCode::Unreachable)
        }
        _ => HcpError::new(ErrorCode::SubjectUnavailable),
    }
}

/// How the library's end reason reads in the interface. A held request refused with `permissionDenied` is the person's
/// "no" (`declined`); with any other code it can never succeed (`denied`).
fn end_of(reason: &EndReason) -> Ended {
    match reason {
        EndReason::Refused { code } if !is_permission_denied(code) => Ended::Denied,
        EndReason::Refused { .. } | EndReason::CodeExpired | EndReason::NoPush => Ended::Declined,
        EndReason::RenewalRefused { code } if code.to_lowercase().contains("revoked") => Ended::Revoked,
        EndReason::RenewalRefused { .. } | EndReason::Expired => Ended::Expired,
        EndReason::Relinquished => Ended::Relinquished,
        _ => Ended::Revoked,
    }
}

/// A refusal code's last segment: `hcp:invalidToken` and `hcp/grants/request:invalidToken` both read `invalidToken`.
fn tail(code: &str) -> &str {
    code.rsplit([':', '/']).next().unwrap_or(code)
}

fn is_permission_denied(code: &str) -> bool {
    tail(code) == "permissionDenied"
}

/// What the caller reads of a request's refusal that is not the person's, as in the TypeScript client
/// (`requestRefusal`): `subject-unavailable` when the VTA could not answer, `malformed-request` or `unsupported-version`
/// where it said that, and `not-connected` (`denied`) for the rest.
fn request_refusal(code: &str) -> HcpError {
    if matches!(tail(code), "unavailable" | "internalError" | "indeterminate") {
        return unavailable();
    }
    let error = code_of(code);
    match error.code {
        ErrorCode::MalformedRequest | ErrorCode::UnsupportedVersion => error,
        _ => HcpError::not_connected(Reason::Denied),
    }
}

/// The error a VTA's refusal code becomes under a grant.
fn code_of(code: &str) -> HcpError {
    HcpError::new(match tail(code) {
        "malformedRequest" => ErrorCode::MalformedRequest,
        "invalidToken" | "grantRevoked" => ErrorCode::InvalidToken,
        "permissionDenied" => ErrorCode::ScopeDenied,
        "idConflict" | "idempotencyConflict" => ErrorCode::IdempotencyConflict,
        "versionConflict" => ErrorCode::VersionConflict,
        "credentialInvalid" => ErrorCode::CredentialInvalid,
        "unsupportedVersion" | "unsupportedType" => ErrorCode::UnsupportedVersion,
        _ => ErrorCode::SubjectUnavailable,
    })
}

fn unavailable() -> HcpError {
    HcpError::new(ErrorCode::SubjectUnavailable)
}

fn malformed() -> HcpError {
    HcpError::new(ErrorCode::MalformedRequest)
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// The interface's access (categories, purposes, actions) from a grant's authorization details.
fn access_of(grant: &Value) -> Option<Value> {
    let details = grant.get("access")?.as_array().filter(|a| !a.is_empty())?;
    let (mut cats, mut purposes, mut actions) = (Vec::new(), Vec::new(), Vec::new());
    let add = |list: &mut Vec<Value>, v: &Value| {
        if !list.contains(v) {
            list.push(v.clone());
        }
    };
    for d in details {
        for c in d.get("categories").and_then(Value::as_array).into_iter().flatten() {
            add(&mut cats, c);
        }
        for p in d.get("purposes").and_then(Value::as_array).into_iter().flatten() {
            if let Some(code) = p.get("code") {
                add(&mut purposes, code);
            }
        }
        for a in d.get("actions").and_then(Value::as_array).into_iter().flatten() {
            if matches!(a.as_str(), Some("read" | "write")) {
                add(&mut actions, a);
            }
        }
    }
    Some(json!({ "categories": cats, "purposes": purposes, "actions": actions }))
}

/// The grant's end in milliseconds: its `expiresAt`, the token's end, and 24 hours from its issue, whichever is first.
fn grant_end_ms(info: &GrantInfo) -> Option<u64> {
    end_of_grant(&info.grant, &info.token_expires_at, info.persistent)
}

/// A persistent grant ends only when the grant itself says so: its token is renewed, and the 24 hours are a temporary
/// grant's limit. An `expiresAt` that is there but cannot be read counts as past, never as "no end".
fn end_of_grant(grant: &Value, token_expires_at: &str, persistent: bool) -> Option<u64> {
    if persistent {
        return match grant.get("expiresAt") {
            None | Some(Value::Null) => None,
            Some(end) => Some(end.as_str().and_then(parse_rfc3339).map_or(0, |s| s * 1000)),
        };
    }
    let ends = [
        str_of(grant, "expiresAt").and_then(parse_rfc3339),
        parse_rfc3339(token_expires_at),
        str_of(grant, "issuedAt")
            .and_then(parse_rfc3339)
            .map(|t| t + MAX_GRANT_SECONDS),
    ];
    ends.into_iter().flatten().min().map(|s| s * 1000)
}

fn to_entry(v: &Value) -> Result<Value, HcpError> {
    let category = v
        .pointer("/classification/categories/0")
        .and_then(Value::as_str)
        .ok_or_else(unavailable)?;
    Ok(json!({
        "ref": str_of(v, "ref").ok_or_else(unavailable)?,
        "category": category,
        "value": v.pointer("/content/value").and_then(Value::as_str).ok_or_else(unavailable)?,
        "version": v.get("version").and_then(Value::as_u64).ok_or_else(unavailable)?,
    }))
}

/// A request body as a typed value, or `malformed-request`.
fn parse<T: serde::de::DeserializeOwned>(body: &Value) -> Result<T, HcpError> {
    serde_json::from_value(body.clone()).map_err(|_| malformed())
}

fn need<'a>(body: &'a Value, key: &str) -> Result<&'a str, HcpError> {
    str_of(body, key).filter(|s| !s.is_empty()).ok_or_else(malformed)
}

impl Connector {
    /// A connector over `records` (the sealed store of identities and kept grants).
    pub fn new(
        app_name: impl Into<String>,
        hold_seconds: u64,
        election_window_seconds: u64,
        clock: Arc<dyn Clock>,
        records: RecordStore,
    ) -> Arc<Self> {
        Arc::new(Self {
            app_name: app_name.into(),
            hold_ms: hold_seconds.saturating_mul(1000),
            election_window_ms: election_window_seconds.saturating_mul(1000),
            clock,
            records: Arc::new(records),
            #[cfg(feature = "fake-vta")]
            wires: None,
            clients: tokio::sync::Mutex::default(),
            metas: Mutex::default(),
            events: Arc::default(),
        })
    }

    /// The sealed record store the service keeps its state in: files in `dir`, sealed under `seal` (32 bytes).
    pub fn records(dir: std::path::PathBuf, seal: [u8; 32]) -> RecordStore {
        RecordStore::file(dir).with_seal_key(SealKey::from_bytes(seal))
    }

    /// Reach VTAs through `factory` rather than connecting. For the test build.
    #[cfg(feature = "fake-vta")]
    pub fn with_wires(self: Arc<Self>, factory: WireFactory) -> Arc<Self> {
        match Arc::try_unwrap(self) {
            Ok(mut me) => {
                me.wires = Some(factory);
                Arc::new(me)
            }
            Err(_) => panic!("with_wires is called before the connector is shared"),
        }
    }

    /// The application's name, from the configuration.
    pub fn app_name(&self) -> &str {
        &self.app_name
    }

    /// The events a caller polls.
    pub fn events(&self) -> &Arc<EventLog> {
        &self.events
    }

    // ── Clients and restarts ────────────────────────────────────────────────

    fn vta_index(&self) -> Vec<String> {
        self.records
            .get(INDEX_KEY)
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn remember_vta(&self, vta: &str) {
        let mut all = self.vta_index();
        if !all.iter().any(|v| v == vta) {
            all.push(vta.to_owned());
            if let Ok(bytes) = serde_json::to_vec(&all)
                && self.records.put(INDEX_KEY, &bytes).is_err()
            {
                tracing::warn!("the list of VTAs could not be kept; after a restart the person connects again");
            }
        }
    }

    /// The client identity for `vta`: kept, or minted on first use and kept.
    fn identity(&self, vta: &str) -> Result<ClientSecrets, HcpError> {
        let key = format!("connect-service:identity:{vta}");
        if let Ok(Some(bytes)) = self.records.get(&key)
            && let Ok(v) = serde_json::from_slice::<Value>(&bytes)
            && let (Some(did), Some(secret)) = (str_of(&v, "did"), str_of(&v, "key"))
        {
            return Ok(ClientSecrets::did_key(did, secret));
        }
        let minted = ClientSecrets::mint().map_err(|_| unavailable())?;
        if let ClientSecrets::DidKey { did, key_multibase } = &minted {
            let record = serde_json::to_vec(&json!({ "did": did, "key": key_multibase })).map_err(|_| unavailable())?;
            self.records.put(&key, &record).map_err(|_| {
                tracing::error!("the client identity could not be kept");
                unavailable()
            })?;
        }
        Ok(minted)
    }

    async fn client_for(&self, vta: &str) -> Result<Arc<HcpClient>, HcpError> {
        let mut map = self.clients.lock().await;
        if let Some(c) = map.get(vta) {
            return Ok(c.clone());
        }
        let config = HcpConfig::new(self.identity(vta)?, vta)
            .with_observer(Arc::new(Sink(self.events.clone())))
            .with_grant_store(GrantStore::new(self.records.clone(), vta));
        #[cfg(feature = "fake-vta")]
        let wire = self.wires.as_ref().and_then(|f| f(vta));
        #[cfg(feature = "fake-vta")]
        let wire_for_pump = wire.clone();
        #[cfg(feature = "fake-vta")]
        let client = match wire {
            Some(w) => HcpClient::with_wire(config, w),
            None => HcpClient::new(config),
        };
        #[cfg(not(feature = "fake-vta"))]
        let client = HcpClient::new(config);
        let client = client.map_err(|e| lib_to_kit(&e))?;
        #[cfg(feature = "fake-vta")]
        if let Some(w) = wire_for_pump {
            pump_inbound(&client, w);
        }
        map.insert(vta.to_owned(), client.clone());
        drop(map);
        self.remember_vta(vta);
        Ok(client)
    }

    /// After a restart: take back every kept grant of every VTA this service has met, each checked at its VTA before it
    /// is served from. A VTA that cannot be reached now leaves its grants unchecked, and checked on first use.
    pub async fn restore(&self) {
        // Ended connections first: an ending is final, whatever the library still holds for the grant.
        for kept in self.kept_ends() {
            let Some(how) = Ended::from_kept(&kept.reason) else {
                continue;
            };
            let meta = Meta {
                vta: kept.vta,
                label: self.app_name.clone(),
                match_number: None,
                requested_ms: kept.requested_ms,
                pending_ms: 0,
                end_ms: None,
                ended: Some((how, kept.confirmed)),
                seen_directives: HashSet::new(),
            };
            self.metas
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(kept.id, meta);
        }
        for vta in self.vta_index() {
            let Ok(client) = self.client_for(&vta).await else {
                continue;
            };
            // What the kept records say of each grant's end, read before the library asks the VTA about them: a token the
            // VTA then refuses after that end ran out; it was not revoked.
            let ends: HashMap<String, u64> = GrantStore::new(self.records.clone(), vta.as_str())
                .load_all()
                .into_iter()
                .filter_map(|(h, r)| {
                    r.ok()
                        .and_then(|r| end_of_grant(&r.grant, &r.token_expires_at, r.persistent).map(|e| (h, e)))
                })
                .collect();
            if client.restore_grants().await.is_err() {
                tracing::warn!("some kept grants could not be checked yet; they are checked on first use");
            }
            for status in client.grants().await {
                let mut metas = self.metas.lock().unwrap_or_else(|e| e.into_inner());
                let handle = status.handle().to_owned();
                metas.entry(handle.clone()).or_insert_with(|| Meta {
                    vta: vta.clone(),
                    label: self.app_name.clone(),
                    match_number: None,
                    requested_ms: self.clock.now_ms(),
                    pending_ms: self.pending_ms(true),
                    end_ms: ends.get(&handle).copied(),
                    ended: None,
                    seen_directives: HashSet::new(),
                });
            }
        }
    }

    /// How long a request may stay pending. An approved request for a grant to keep is held by the VTA until the
    /// person elects, or its election window closes and the grant is issued temporary.
    fn pending_ms(&self, persistent: bool) -> u64 {
        if persistent {
            self.hold_ms.saturating_add(self.election_window_ms)
        } else {
            self.hold_ms
        }
    }

    /// Notice grants and holds that have run out, and say so. The service runs this every second.
    pub async fn sweep(&self) {
        let handles: Vec<String> = self
            .metas
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        for h in handles {
            let _ = self.describe(&h).await;
        }
    }

    // ── What a connection is ────────────────────────────────────────────────

    fn meta_vta(&self, id: &str) -> Option<String> {
        self.metas
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .map(|m| m.vta.clone())
    }

    fn kept_ends(&self) -> Vec<KeptEnd> {
        self.records
            .get(ENDED_KEY)
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn set_ended(&self, id: &str, how: Ended, confirmed: bool) {
        {
            // The lock is held over the write, so that two endings do not overwrite each other's record.
            let mut metas = self.metas.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(m) = metas.get_mut(id)
                && m.ended.is_none()
            {
                m.ended = Some((how, confirmed));
                let mut all = self.kept_ends();
                all.push(KeptEnd {
                    id: id.to_owned(),
                    vta: m.vta.clone(),
                    reason: how.as_str().to_owned(),
                    confirmed,
                    requested_ms: m.requested_ms,
                });
                all.drain(..all.len().saturating_sub(ENDED_CAPACITY));
                let kept = serde_json::to_vec(&all)
                    .ok()
                    .is_some_and(|bytes| self.records.put(ENDED_KEY, &bytes).is_ok());
                if !kept {
                    tracing::warn!("an ended connection could not be kept; after a restart it is not listed");
                }
            }
        }
        match how {
            Ended::Revoked => self.events.terminal("revoked", id),
            Ended::Expired => self.events.terminal("expired", id),
            _ => {}
        }
    }

    /// The connection as the interface shows it, with the library's `GrantInfo` when it is granted.
    async fn state_of(&self, id: &str) -> Result<(Value, Option<GrantInfo>), HcpError> {
        let vta = self
            .meta_vta(id)
            .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))?;
        if let Some(view) = self.ended_view(id) {
            return Ok((view, None));
        }
        let client = self.client_for(&vta).await?;
        let status = client
            .status(id)
            .await
            .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))?;
        let now = self.clock.now_ms();
        let (requested, pending_ms, label, known_end, number) = {
            let mut metas = self.metas.lock().unwrap_or_else(|e| e.into_inner());
            let m = metas
                .get_mut(id)
                .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))?;
            if let GrantStatus::Granted(info) = &status {
                m.end_ms = grant_end_ms(info).or(m.end_ms);
            }
            (
                m.requested_ms,
                m.pending_ms,
                m.label.clone(),
                m.end_ms,
                m.match_number.clone(),
            )
        };
        let base = |state: &str| {
            let mut o = Map::new();
            o.insert("id".into(), json!(id));
            o.insert("state".into(), json!(state));
            o.insert("label".into(), json!(label));
            o.insert("vta".into(), json!(vta));
            o
        };
        let ended = |how: Ended, confirmed: bool| {
            self.set_ended(id, how, confirmed);
            let view = self
                .ended_view(id)
                .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))?;
            Ok((view, None))
        };
        match status {
            GrantStatus::Granted(info) => {
                // A temporary grant with no readable end is not used; a persistent one need not have one.
                let end = grant_end_ms(&info);
                if (end.is_none() && !info.persistent) || end.is_some_and(|end| now >= end) {
                    return ended(Ended::Expired, info.confirmed);
                }
                let mut o = base("granted");
                o.insert("confirmed".into(), json!(info.confirmed));
                if info.persistent {
                    o.insert("persistent".into(), json!(true));
                }
                if let Some(a) = access_of(&info.grant) {
                    o.insert("access".into(), a);
                }
                if let Some(end) = grant_end_ms(&info) {
                    o.insert("expiresAt".into(), json!(end / 1000));
                }
                Ok((Value::Object(o), Some(info)))
            }
            GrantStatus::Ended { reason, .. } => {
                tracing::debug!(?reason, ?known_end, now, "an ended connection");
                let how = match reason {
                    // A "no" to a request held longer than the hold is its timeout: the VTA answers both alike.
                    EndReason::Refused { code }
                        if is_permission_denied(&code) && now.saturating_sub(requested) >= self.hold_ms =>
                    {
                        Ended::Expired
                    }
                    // A token the VTA refuses after the grant's end ran out; it was not revoked.
                    EndReason::TokenRefused { .. } | EndReason::Unreadable | EndReason::Revoked
                        if known_end.is_some_and(|end| now >= end) =>
                    {
                        Ended::Expired
                    }
                    other => end_of(&other),
                };
                ended(how, false)
            }
            _ => {
                if now.saturating_sub(requested) >= pending_ms {
                    return ended(Ended::Expired, false);
                }
                let mut o = base("pending");
                o.insert("confirmed".into(), json!(false));
                if let Some(n) = number {
                    o.insert("matchNumber".into(), json!(n));
                }
                Ok((Value::Object(o), None))
            }
        }
    }

    /// An ended connection as the interface shows it. It needs no VTA.
    fn ended_view(&self, id: &str) -> Option<Value> {
        let metas = self.metas.lock().unwrap_or_else(|e| e.into_inner());
        let m = metas.get(id)?;
        let (how, confirmed) = m.ended?;
        Some(json!({ "id": id, "state": "ended", "label": m.label, "vta": m.vta,
                     "confirmed": confirmed, "endedReason": how.as_str() }))
    }

    /// Whether the library holds this grant as confirmed now.
    async fn held_confirmed(&self, id: &str) -> bool {
        let Some(vta) = self.meta_vta(id) else {
            return false;
        };
        let Ok(client) = self.client_for(&vta).await else {
            return false;
        };
        matches!(client.status(id).await, Some(GrantStatus::Granted(i)) if i.confirmed)
    }

    async fn describe(&self, id: &str) -> Result<Value, HcpError> {
        self.state_of(id).await.map(|(v, _)| v)
    }

    /// A connection that may be used: granted, and (for a write) confirmed. Returns its client and grant.
    async fn usable(&self, id: &str, write: bool) -> Result<(Arc<HcpClient>, GrantInfo), HcpError> {
        let (view, info) = self.state_of(id).await?;
        match view["state"].as_str() {
            Some("pending") => return Err(HcpError::not_connected(Reason::Pending)),
            Some("ended") => return Err(self.ended_error(&view)),
            _ => {}
        }
        if write && view["confirmed"] != json!(true) {
            return Err(HcpError::not_connected(Reason::Unconfirmed));
        }
        let info = info.ok_or_else(unavailable)?;
        let vta = self.meta_vta(id).ok_or_else(unavailable)?;
        Ok((self.client_for(&vta).await?, info))
    }

    fn ended_error(&self, view: &Value) -> HcpError {
        match view["endedReason"].as_str() {
            Some("declined") => Ended::Declined,
            Some("denied") => Ended::Denied,
            Some("expired") => Ended::Expired,
            Some("relinquished") => Ended::Relinquished,
            _ => Ended::Revoked,
        }
        .error()
    }

    /// An error from the library under a grant. The VTA's `invalidToken` ends the connection as revoked and is this
    /// one call's error; later calls say `revoked`. A refusal that ended the grant under this very call (a kept grant
    /// whose renewal is refused for good) says how it ended, as every later call does, not what the VTA's code was.
    async fn under_error(&self, id: &str, e: &LibError) -> HcpError {
        let err = lib_to_kit(e);
        if err.code == ErrorCode::InvalidToken {
            let confirmed = self.held_confirmed(id).await;
            self.set_ended(id, Ended::Revoked, confirmed);
            return err;
        }
        match self.describe(id).await {
            Ok(view) if view["state"] == json!("ended") => self.ended_error(&view),
            _ => err,
        }
    }

    /// The directives an answer carried that this connection has not been told of, each also an event.
    fn new_directives(&self, id: &str, payload: &Value) -> Vec<Value> {
        let mut out = Vec::new();
        for d in payload
            .get("directives")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let did = str_of(d, "directiveId").or_else(|| str_of(d, "id")).unwrap_or_default();
            if did.is_empty() {
                continue;
            }
            let fresh = self
                .metas
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_mut(id)
                .is_some_and(|m| m.seen_directives.insert(did.to_owned()));
            if fresh {
                let directive = json!({ "id": did, "text": str_of(d, "text").unwrap_or_default() });
                self.events
                    .push(json!({ "type": "directive", "connection": id, "directive": directive }));
                out.push(directive);
            }
        }
        out
    }

    // ── The operations ──────────────────────────────────────────────────────

    /// One operation of the interface by its name, on a JSON body. Returns the JSON result.
    pub async fn call(&self, op: &str, body: &Value) -> Result<Value, HcpError> {
        if !body.is_object() {
            return Err(malformed());
        }
        match op {
            "requestAccess" => self.request_access(body, false).await,
            "requestAccessPersistent" => self.request_access(body, true).await,
            "waitForGrant" => self.wait_for_grant(body).await,
            "query" => self.query(body).await,
            "getEntry" => self.get_entry(body).await,
            "createEntry" => self.create_entry(body).await,
            "reviseEntry" => self.revise_entry(body).await,
            "withdrawEntry" => self.withdraw_entry(body).await,
            "readGrant" => self.read_grant(body).await,
            "relinquish" => self.relinquish(body).await,
            "reportSharing" => self.report_sharing(body).await,
            "confirm" => self.confirm(body).await,
            "connections" => self.connections().await,
            _ => Err(HcpError::new(ErrorCode::NotSupported)),
        }
    }

    /// `requestAccess` stays temporary only, as the interface says; `requestAccessPersistent` is the way to ask for a
    /// grant to keep, as in the TypeScript client.
    async fn request_access(&self, body: &Value, persistent: bool) -> Result<Value, HcpError> {
        let request: AccessRequest = parse(body)?;
        if request.target.vta.is_empty()
            || request.label.trim().is_empty()
            || request.categories.is_empty()
            || request.purposes.is_empty()
            || request.actions.is_empty()
            || request.categories.iter().chain(&request.purposes).any(String::is_empty)
            // A description for a code that is not asked for is a mistake the person would never see.
            || request
                .purpose_descriptions
                .iter()
                .any(|(code, text)| !request.purposes.contains(code) || text.is_empty())
            || request
                .requesting_party
                .as_ref()
                .is_some_and(|p| p.id.is_empty() || p.name.as_deref() == Some(""))
        {
            return Err(malformed());
        }
        match (persistent, request.grant_type) {
            (false, Some(GrantType::Persistent)) => return Err(HcpError::new(ErrorCode::NotSupported)),
            // Asking to keep a grant and naming another kind contradicts the call.
            (true, Some(kind)) if kind != GrantType::Persistent => return Err(malformed()),
            _ => {}
        }
        let payload = grant_request(&request);
        let client = self.client_for(&request.target.vta).await?;
        let requested_ms = self.clock.now_ms();
        let status = if persistent {
            client.request_access_persistent(payload).await
        } else {
            client.request_access(payload).await
        }
        .map_err(|e| match &e {
            // The first answer is a refusal: the provider's policy said no, not the person, or it cannot take the request.
            LibError::Refused { code, .. } => request_refusal(code),
            _ => lib_to_kit(&e),
        })?;
        let id = status.handle().to_owned();
        self.metas.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            Meta {
                vta: request.target.vta.clone(),
                label: request.label.clone(),
                // What the person's wallet computes from the consent request: this request's thread and our DID.
                match_number: match &status {
                    GrantStatus::Pending { thread_id, .. } => Some(match_number(thread_id, client.did())),
                    _ => None,
                },
                end_ms: None,
                requested_ms,
                pending_ms: self.pending_ms(persistent),
                ended: None,
                seen_directives: HashSet::new(),
            },
        );
        // The first answer is a refusal: the provider's policy said no, not the person.
        if matches!(status, GrantStatus::Ended { .. }) {
            self.set_ended(&id, Ended::Denied, false);
        }
        self.describe(&id).await
    }

    async fn wait_for_grant(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let timeout = body
            .get("timeoutSeconds")
            .and_then(Value::as_u64)
            .unwrap_or(30)
            .min(120);
        let vta = self
            .meta_vta(id)
            .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))?;
        let client = self.client_for(&vta).await?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout);
        loop {
            let view = self.describe(id).await?;
            match view["state"].as_str() {
                Some("granted") => return Ok(view),
                Some("ended") => return Err(self.ended_error(&view)),
                _ => {}
            }
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            // The library resubmits no sooner than the provider's hint, and answers still pending when the next try
            // would pass the wait.
            if let Err(e) = client.wait_for_grant(id, left.min(Duration::from_secs(1))).await {
                // A refusal on a resubmission ends the request: say how it ended. A request the VTA cannot take says why
                // in the call that learns it; later calls say how it ended.
                let view = self.describe(id).await?;
                return Err(match &e {
                    LibError::Refused { code, .. } if !is_permission_denied(code) => request_refusal(code),
                    _ if view["state"] == json!("ended") => self.ended_error(&view),
                    _ => lib_to_kit(&e),
                });
            }
            let view = self.describe(id).await?;
            if view["state"] != json!("pending") || tokio::time::Instant::now() >= deadline {
                return match view["state"].as_str() {
                    Some("ended") => Err(self.ended_error(&view)),
                    _ => Ok(view),
                };
            }
        }
    }

    async fn query(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, _) = self.usable(id, false).await?;
        let purpose = need(body, "purpose")?;
        let category = body.get("category").and_then(Value::as_str);
        let mut args = QueryArgs::new(category.unwrap_or("all context"), purpose);
        args.categories = category.map(|c| vec![c.to_owned()]);
        let answer = match client.query(id, args).await {
            Ok(v) => v,
            Err(e) => return Err(self.under_error(id, &e).await),
        };
        let entries = answer
            .payload
            .get("entries")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(to_entry).collect::<Result<Vec<_>, _>>())
            .transpose()?
            .unwrap_or_default();
        let directives = self.new_directives(id, &answer.payload);
        Ok(json!({ "entries": entries, "directives": directives, "displayOnly": !self.confirmed(id).await }))
    }

    async fn confirmed(&self, id: &str) -> bool {
        self.describe(id).await.is_ok_and(|v| v["confirmed"] == json!(true))
    }

    async fn get_entry(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, _) = self.usable(id, false).await?;
        let (entry_ref, purpose) = (need(body, "ref")?, need(body, "purpose")?);
        let answer = match client
            .get_entry(id, json!({ "ref": entry_ref, "purpose": purpose }))
            .await
        {
            Ok(v) => v,
            Err(e) => return Err(self.under_error(id, &e).await),
        };
        let entry = to_entry(answer.payload.get("entry").ok_or_else(unavailable)?)?;
        let directives = self.new_directives(id, &answer.payload);
        Ok(json!({ "entry": entry, "directives": directives, "displayOnly": !self.confirmed(id).await }))
    }

    async fn create_entry(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, info) = self.usable(id, true).await?;
        let (category, value) = (need(body, "category")?, need(body, "value")?);
        let (purpose, key) = (need(body, "purpose")?, need(body, "idempotencyKey")?);
        let subject = info
            .grant
            .pointer("/subject/id")
            .and_then(Value::as_str)
            .ok_or_else(unavailable)?;
        let request = json!({
            "schema": ENTRY_SCHEMA,
            "subject": { "id": subject },
            "content": { "profile": GENERAL_CONTEXT_PROFILE, "value": value, "language": "en" },
            "classification": { "categories": [category] },
            "assertion": { "declarationType": "person-declared" },
            "record": { "provenance": { "source": format!("application:{}", self.app_name) } },
            "purpose": purpose,
        });
        let answer = match client.create_entry(id, request, key).await {
            Ok(v) => v,
            Err(e) => return Err(self.under_error(id, &e).await),
        };
        to_entry(answer.payload.get("entry").ok_or_else(unavailable)?)
    }

    async fn revise_entry(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, _) = self.usable(id, true).await?;
        let (entry_ref, value, purpose) = (need(body, "ref")?, need(body, "value")?, need(body, "purpose")?);
        let version = body
            .get("expectedVersion")
            .and_then(Value::as_u64)
            .ok_or_else(malformed)?;
        let answer = match client
            .revise_entry(
                id,
                json!({
                    "ref": entry_ref,
                    "expectedVersion": version,
                    "content": { "profile": GENERAL_CONTEXT_PROFILE, "value": value, "language": "en" },
                    "reason": "Revised by the application.",
                    "purpose": purpose,
                }),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => return Err(self.under_error(id, &e).await),
        };
        to_entry(answer.payload.get("entry").ok_or_else(unavailable)?)
    }

    async fn withdraw_entry(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, _) = self.usable(id, true).await?;
        let (entry_ref, purpose) = (need(body, "ref")?, need(body, "purpose")?);
        if let Err(e) = client
            .withdraw_entry(
                id,
                json!({ "ref": entry_ref, "reason": "Withdrawn by the application.", "purpose": purpose }),
            )
            .await
        {
            return Err(self.under_error(id, &e).await);
        }
        Ok(json!({}))
    }

    async fn report_sharing(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, _) = self.usable(id, true).await?;
        let (entry_ref, recipient, purpose) = (
            need(body, "entryRef")?,
            need(body, "recipient")?,
            need(body, "purpose")?,
        );
        // A recipient is a domain or a URL; the report names its host.
        let host = recipient
            .split_once("://")
            .map_or(recipient, |(_, rest)| rest)
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default();
        if host.is_empty() {
            return Err(malformed());
        }
        if let Err(e) = client
            .report_share(
                id,
                json!({
                    "recipient": { "domain": host, "name": host },
                    "refs": [entry_ref],
                    "purpose": purpose,
                    "sharedAt": crate::time::format_rfc3339(self.clock.now_ms() / 1000),
                }),
            )
            .await
        {
            return Err(self.under_error(id, &e).await);
        }
        Ok(json!({}))
    }

    async fn read_grant(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let (client, info) = self.usable(id, false).await?;
        let answer = match client.read_grant(id).await {
            Ok(v) => v,
            Err(e) => return Err(self.under_error(id, &e).await),
        };
        let grant = answer
            .payload
            .get("grant")
            .cloned()
            .unwrap_or_else(|| info.grant.clone());
        let view = self.describe(id).await?;
        let mut out = json!({
            "grantId": str_of(&grant, "grantId").or_else(|| info.grant_id()).unwrap_or_default(),
            "access": access_of(&grant).or_else(|| view.get("access").cloned()).ok_or_else(unavailable)?,
            "directives": self.new_directives(id, &answer.payload),
        });
        // A persistent grant may have no end, and then none is reported.
        match view.get("expiresAt") {
            Some(end) => out["expiresAt"] = end.clone(),
            None if info.persistent => {}
            None => return Err(unavailable()),
        }
        Ok(out)
    }

    async fn relinquish(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let view = self.describe(id).await?;
        match view["state"].as_str() {
            // Ending is always safe, and an ended connection is over.
            Some("ended") => return Ok(json!({})),
            Some("pending") => {
                self.set_ended(id, Ended::Relinquished, false);
                return Ok(json!({}));
            }
            _ => {}
        }
        let vta = self.meta_vta(id).ok_or_else(unavailable)?;
        let client = self.client_for(&vta).await?;
        match client.relinquish(id).await {
            Ok(_) => self.set_ended(id, Ended::Relinquished, false),
            Err(e) => {
                let err = self.under_error(id, &e).await;
                // The grant had ended already, or ended under this call: that is not a failure to give it up.
                let ended = self.describe(id).await.is_ok_and(|v| v["state"] == json!("ended"));
                if !ended && err.code != ErrorCode::InvalidToken {
                    return Err(err);
                }
            }
        }
        Ok(json!({}))
    }

    async fn confirm(&self, body: &Value) -> Result<Value, HcpError> {
        let id = need(body, "connection")?;
        let view = self.describe(id).await?;
        match view["state"].as_str() {
            Some("pending") => return Err(HcpError::not_connected(Reason::Pending)),
            Some("ended") => return Err(self.ended_error(&view)),
            _ => {}
        }
        let vta = self.meta_vta(id).ok_or_else(unavailable)?;
        self.client_for(&vta)
            .await?
            .confirm_grant(id)
            .await
            .map_err(|e| lib_to_kit(&e))?;
        self.describe(id).await
    }

    async fn connections(&self) -> Result<Value, HcpError> {
        let mut ids: Vec<(u64, String)> = self
            .metas
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(k, m)| (m.requested_ms, k.clone()))
            .collect();
        ids.sort();
        let mut out = Vec::new();
        for (_, id) in ids {
            if let Ok(v) = self.describe(&id).await {
                out.push(v);
            }
        }
        Ok(json!({ "connections": out }))
    }

    /// Stop every client: close the sessions and the listeners. A kept grant stays kept.
    pub async fn shutdown(&self) {
        for c in self.clients.lock().await.values() {
            c.shutdown().await;
        }
    }
}

/// The `hcp/grants/request` payload for what the application asks.
fn grant_request(request: &AccessRequest) -> Value {
    let mut payload = json!({
        "access": [{
            "type": AUTHORIZATION_TYPE,
            "actions": request.actions,
            "categories": request.categories,
            "purposes": request.purposes.iter().map(|code| {
                let description = request.purpose_descriptions.get(code).unwrap_or(code);
                json!({ "code": code, "description": description })
            }).collect::<Vec<_>>(),
        }],
    });
    if let Some(party) = &request.requesting_party {
        payload["requestingParty"] = json!(party);
    }
    payload
}

#[cfg(test)]
mod grant_request_tests {
    use super::*;

    #[test]
    fn the_description_and_the_requesting_party_are_sent_and_optional() {
        let mut body = json!({ "target": { "vta": "did:example:v" }, "label": "x", "categories": ["profile"],
            "purposes": ["https://p.example/a"], "actions": ["read"] });
        let plain = grant_request(&parse(&body).expect("parses"));
        assert_eq!(plain["access"][0]["purposes"][0]["description"], "https://p.example/a");
        assert!(plain.get("requestingParty").is_none());

        body["purposeDescriptions"] = json!({ "https://p.example/a": "Fill the enrolment form" });
        body["requestingParty"] = json!({ "type": "organization", "id": "urn:example:school", "name": "A School" });
        let full = grant_request(&parse(&body).expect("parses"));
        assert_eq!(
            full["access"][0]["purposes"][0]["description"],
            "Fill the enrolment form"
        );
        assert_eq!(full["requestingParty"], body["requestingParty"]);
    }
}

#[cfg(test)]
mod end_of_grant_tests {
    use super::*;

    #[test]
    fn a_kept_grant_with_an_unreadable_end_is_past_not_endless() {
        let end = |g: Value| end_of_grant(&g, "2030-01-01T00:00:00Z", true);
        assert_eq!(end(json!({})), None);
        assert_eq!(end(json!({ "expiresAt": null })), None);
        assert_eq!(end(json!({ "expiresAt": "soon" })), Some(0));
        assert_eq!(end(json!({ "expiresAt": 5 })), Some(0));
        assert_eq!(end(json!({ "expiresAt": "1970-01-01T00:00:01Z" })), Some(1000));
    }
}

#[cfg(test)]
mod error_tests {
    use super::*;

    #[test]
    fn a_reply_that_could_not_be_checked_reads_as_no_answer() {
        let e = LibError::NotChecked {
            thread_id: "urn:uuid:1".into(),
        };
        assert_eq!(lib_to_kit(&e).code, ErrorCode::Unreachable);
    }
}
