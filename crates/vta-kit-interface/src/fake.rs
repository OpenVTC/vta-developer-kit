//! An in-memory client and provider. Deterministic: its clock moves only when told to. The behaviour is the one
//! `spec/interface.md` describes and `spec/contract/cases.json` holds; the TypeScript fake is its twin.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::client::{Decision, HcpClient, ProviderControl};
use crate::error::{ErrorCode, HcpError, Reason};
use crate::types::*;

pub const HOLD_LIFETIME_SECONDS: u64 = 300;
pub const GRANT_LIFETIME_SECONDS: u64 = 4 * 3600;
/// 2026-11-25T10:00:00Z, the start of the `hcp-demo-ts` clock.
pub const START_UNIX: u64 = 1_795_600_800;
const RATE_LIMIT_RETRY_AFTER: u64 = 30;

#[derive(Clone)]
struct Stored {
    entry: Entry,
    withdrawn: bool,
}

struct Rec {
    id: ConnectionId,
    label: String,
    vta: String,
    access: Access,
    issued_at: u64,
    state: State,
    ended: Option<EndedReason>,
    confirmed: bool,
    /// Held as a real client would hold it; never returned, logged or put in an error or event.
    #[allow(dead_code)]
    token: Option<String>,
    grant_id: Option<String>,
    expires_at: Option<u64>,
    directives: Vec<Directive>,
    idempotency: HashMap<String, (String, Entry)>,
}

struct Inner {
    now: u64,
    seq: u64,
    reachable: bool,
    fail_next: Option<ErrorCode>,
    writes: usize,
    recs: Vec<Rec>,
    entries: Vec<Stored>,
    tokens: Vec<String>,
    next_entry: u64,
}

type Handler = Arc<dyn Fn(HcpEvent) + Send + Sync>;

/// The fake: one value is both the client and the provider control. Clone it to hold both.
#[derive(Clone)]
pub struct FakeHcp {
    inner: Arc<Mutex<Inner>>,
    handlers: Arc<Mutex<Vec<(u64, Handler)>>>,
    next_sub: Arc<Mutex<u64>>,
}

impl Default for FakeHcp {
    fn default() -> Self {
        Self::new()
    }
}

fn seed() -> Vec<Stored> {
    let e = |r: &str, c: &str, v: &str| Stored {
        entry: Entry {
            r#ref: r.into(),
            category: c.into(),
            value: v.into(),
            version: 1,
        },
        withdrawn: false,
    };
    vec![
        e(
            "hcp-ref-0001",
            "travel_preferences",
            "Prefers aisle seats and early-morning flights.",
        ),
        e("hcp-ref-0002", "travel_preferences", "Avoids overnight layovers."),
        e("hcp-ref-0003", "health_context", "Severe peanut allergy."),
    ]
}

fn ev(kind: EventType, connection: &ConnectionId) -> HcpEvent {
    HcpEvent {
        r#type: kind,
        connection: connection.clone(),
        directive: None,
    }
}

impl Inner {
    fn info(r: &Rec) -> ConnectionInfo {
        ConnectionInfo {
            id: r.id.clone(),
            state: r.state,
            confirmed: r.confirmed,
            label: r.label.clone(),
            vta: r.vta.clone(),
            // Made up: the fake has no thread or client identity to compute a number from.
            match_number: (r.state == State::Pending).then(|| {
                let seq: u64 = r.id.0.trim_start_matches("conn-").parse().unwrap_or_default();
                format!("{:04}", (r.issued_at + seq * 4271) % 10_000)
            }),
            ended_reason: r.ended,
            access: (r.state == State::Granted).then(|| r.access.clone()),
            expires_at: if r.state == State::Granted { r.expires_at } else { None },
        }
    }

    fn end(r: &mut Rec, reason: EndedReason, event: Option<EventType>, out: &mut Vec<HcpEvent>) {
        r.state = State::Ended;
        r.ended = Some(reason);
        r.token = None;
        if let Some(kind) = event {
            out.push(ev(kind, &r.id));
        }
    }

    fn sweep(&mut self, out: &mut Vec<HcpEvent>) {
        let now = self.now;
        for r in &mut self.recs {
            if r.state == State::Pending && now - r.issued_at >= HOLD_LIFETIME_SECONDS
                || r.state == State::Granted && now >= r.expires_at.unwrap_or(u64::MAX)
            {
                Self::end(r, EndedReason::Expired, Some(EventType::Expired), out);
            }
        }
    }

    fn ended_error(r: &Rec) -> HcpError {
        match r.ended {
            Some(EndedReason::Declined) => HcpError::new(ErrorCode::Declined),
            Some(EndedReason::Expired) => HcpError::new(ErrorCode::Expired),
            Some(EndedReason::Revoked) => HcpError::new(ErrorCode::Revoked),
            Some(EndedReason::Denied) => HcpError::not_connected(Reason::Denied),
            _ => HcpError::not_connected(Reason::Relinquished),
        }
    }

    fn index(&self, id: &ConnectionId) -> Result<usize, HcpError> {
        self.recs
            .iter()
            .position(|r| &r.id == id)
            .ok_or_else(|| HcpError::not_connected(Reason::UnknownConnection))
    }

    /// A connection that can carry a request to the provider.
    fn usable(&mut self, id: &ConnectionId, out: &mut Vec<HcpEvent>) -> Result<usize, HcpError> {
        self.sweep(out);
        let i = self.index(id)?;
        let r = &self.recs[i];
        match r.state {
            State::Ended => Err(Self::ended_error(r)),
            State::Pending => Err(HcpError::not_connected(Reason::Pending)),
            _ => Ok(i),
        }
    }

    fn need_reachable(&self) -> Result<(), HcpError> {
        if self.reachable {
            Ok(())
        } else {
            Err(HcpError::new(ErrorCode::Unreachable))
        }
    }

    /// The provider's answer to a request that got past the local checks: an injected failure, once.
    fn injected(&mut self, i: usize, out: &mut Vec<HcpEvent>) -> Result<(), HcpError> {
        let Some(code) = self.fail_next.take() else {
            return Ok(());
        };
        match code {
            ErrorCode::InvalidToken => {
                Self::end(&mut self.recs[i], EndedReason::Revoked, Some(EventType::Revoked), out);
                Err(HcpError::new(code))
            }
            ErrorCode::RateLimited => Err(HcpError::rate_limited(RATE_LIMIT_RETRY_AFTER)),
            other => Err(HcpError::new(other)),
        }
    }

    fn require_confirmed(&self, i: usize) -> Result<(), HcpError> {
        if self.recs[i].confirmed {
            Ok(())
        } else {
            Err(HcpError::not_connected(Reason::Unconfirmed))
        }
    }

    fn in_grant(&self, i: usize, category: &str, purpose: &str) -> bool {
        let a = &self.recs[i].access;
        a.categories.iter().any(|c| c == category) && a.purposes.iter().any(|p| p == purpose)
    }

    fn visible(&self, i: usize, reference: &str, purpose: &str) -> Result<usize, HcpError> {
        let k = self
            .entries
            .iter()
            .position(|s| s.entry.r#ref == reference && !s.withdrawn)
            .ok_or_else(|| HcpError::new(ErrorCode::ScopeDenied))?;
        if self.in_grant(i, &self.entries[k].entry.category, purpose) {
            Ok(k)
        } else {
            Err(HcpError::new(ErrorCode::ScopeDenied))
        }
    }

    fn has_write(&self, i: usize) -> bool {
        self.recs[i].access.actions.contains(&Action::Write)
    }
}

fn nonempty(xs: &[String]) -> bool {
    !xs.is_empty() && xs.iter().all(|x| !x.is_empty())
}

impl FakeHcp {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                now: START_UNIX,
                seq: 0,
                reachable: true,
                fail_next: None,
                writes: 0,
                recs: Vec::new(),
                entries: seed(),
                tokens: Vec::new(),
                next_entry: 3,
            })),
            handlers: Arc::new(Mutex::new(Vec::new())),
            next_sub: Arc::new(Mutex::new(0)),
        }
    }

    /// Run `f` under the lock, then deliver the events it produced with the lock released.
    fn with<T>(&self, f: impl FnOnce(&mut Inner, &mut Vec<HcpEvent>) -> T) -> T {
        let mut out = Vec::new();
        let result = f(&mut self.inner.lock().expect("fake state"), &mut out);
        self.deliver(out);
        result
    }

    fn deliver(&self, events: Vec<HcpEvent>) {
        let hs: Vec<Handler> = self
            .handlers
            .lock()
            .expect("handlers")
            .iter()
            .map(|(_, h)| h.clone())
            .collect();
        for e in events {
            for h in &hs {
                h(e.clone());
            }
        }
    }
}

impl HcpClient for FakeHcp {
    async fn request_access(&self, req: AccessRequest) -> Result<ConnectionInfo, HcpError> {
        self.with(|s, out| {
            s.sweep(out);
            if req.target.vta.is_empty()
                || req.label.is_empty()
                || !nonempty(&req.categories)
                || !nonempty(&req.purposes)
                || req.actions.is_empty()
            {
                return Err(HcpError::new(ErrorCode::MalformedRequest));
            }
            if matches!(req.grant_type, Some(g) if g != GrantType::Temporary) {
                return Err(HcpError::new(ErrorCode::NotSupported));
            }
            s.need_reachable()?;
            s.seq += 1;
            let id = ConnectionId(format!("conn-{}", s.seq));
            let rec = Rec {
                id,
                label: req.label,
                vta: req.target.vta,
                access: Access {
                    categories: req.categories,
                    purposes: req.purposes,
                    actions: req.actions,
                },
                issued_at: s.now,
                state: State::Pending,
                ended: None,
                confirmed: false,
                token: None,
                grant_id: None,
                expires_at: None,
                directives: Vec::new(),
                idempotency: HashMap::new(),
            };
            let info = Inner::info(&rec);
            s.recs.push(rec);
            Ok(info)
        })
    }

    async fn wait_for_grant(
        &self,
        id: &ConnectionId,
        _timeout_seconds: Option<u64>,
    ) -> Result<ConnectionInfo, HcpError> {
        self.with(|s, out| {
            s.sweep(out);
            let i = s.index(id)?;
            s.need_reachable()?;
            let r = &s.recs[i];
            if r.state == State::Ended {
                return Err(Inner::ended_error(r));
            }
            Ok(Inner::info(r))
        })
    }

    async fn query(&self, id: &ConnectionId, req: QueryRequest) -> Result<QueryResult, HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.need_reachable()?;
            if req.purpose.is_empty() {
                return Err(HcpError::new(ErrorCode::MalformedRequest));
            }
            s.injected(i, out)?;
            let a = &s.recs[i].access;
            if !a.purposes.contains(&req.purpose) {
                return Err(HcpError::new(ErrorCode::ScopeDenied));
            }
            if matches!(&req.category, Some(c) if !a.categories.contains(c)) {
                return Err(HcpError::new(ErrorCode::ScopeDenied));
            }
            let entries = s
                .entries
                .iter()
                .filter(|e| !e.withdrawn && a.categories.contains(&e.entry.category))
                .filter(|e| req.category.as_ref().is_none_or(|c| &e.entry.category == c))
                .map(|e| e.entry.clone())
                .collect();
            let r = &mut s.recs[i];
            Ok(QueryResult {
                entries,
                directives: std::mem::take(&mut r.directives),
                display_only: !r.confirmed,
            })
        })
    }

    async fn get_entry(&self, id: &ConnectionId, req: GetEntryRequest) -> Result<EntryResult, HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.need_reachable()?;
            s.injected(i, out)?;
            let k = s.visible(i, &req.r#ref, &req.purpose)?;
            let entry = s.entries[k].entry.clone();
            let r = &mut s.recs[i];
            Ok(EntryResult {
                entry,
                directives: std::mem::take(&mut r.directives),
                display_only: !r.confirmed,
            })
        })
    }

    async fn create_entry(&self, id: &ConnectionId, req: CreateEntryRequest) -> Result<Entry, HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.require_confirmed(i)?;
            s.need_reachable()?;
            if req.value.is_empty() || req.idempotency_key.is_empty() || req.category.is_empty() {
                return Err(HcpError::new(ErrorCode::MalformedRequest));
            }
            s.injected(i, out)?;
            s.writes += 1;
            if !s.has_write(i) || !s.in_grant(i, &req.category, &req.purpose) {
                return Err(HcpError::new(ErrorCode::ScopeDenied));
            }
            let sig = serde_json::to_string(&[&req.category, &req.value, &req.purpose]).expect("json");
            if let Some((seen, entry)) = s.recs[i].idempotency.get(&req.idempotency_key) {
                return if *seen == sig {
                    Ok(entry.clone())
                } else {
                    Err(HcpError::new(ErrorCode::IdempotencyConflict))
                };
            }
            s.next_entry += 1;
            let entry = Entry {
                r#ref: format!("hcp-ref-{:04}", s.next_entry),
                category: req.category,
                value: req.value,
                version: 1,
            };
            s.entries.push(Stored {
                entry: entry.clone(),
                withdrawn: false,
            });
            s.recs[i].idempotency.insert(req.idempotency_key, (sig, entry.clone()));
            Ok(entry)
        })
    }

    async fn revise_entry(&self, id: &ConnectionId, req: ReviseEntryRequest) -> Result<Entry, HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.require_confirmed(i)?;
            s.need_reachable()?;
            if req.value.is_empty() {
                return Err(HcpError::new(ErrorCode::MalformedRequest));
            }
            s.injected(i, out)?;
            s.writes += 1;
            if !s.has_write(i) {
                return Err(HcpError::new(ErrorCode::ScopeDenied));
            }
            let k = s.visible(i, &req.r#ref, &req.purpose)?;
            let e = &mut s.entries[k].entry;
            if e.version != req.expected_version {
                return Err(HcpError::new(ErrorCode::VersionConflict));
            }
            e.value = req.value;
            e.version += 1;
            Ok(e.clone())
        })
    }

    async fn withdraw_entry(&self, id: &ConnectionId, req: WithdrawEntryRequest) -> Result<(), HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.require_confirmed(i)?;
            s.need_reachable()?;
            s.injected(i, out)?;
            s.writes += 1;
            if !s.has_write(i) {
                return Err(HcpError::new(ErrorCode::ScopeDenied));
            }
            let k = s.visible(i, &req.r#ref, &req.purpose)?;
            s.entries[k].withdrawn = true;
            Ok(())
        })
    }

    async fn read_grant(&self, id: &ConnectionId) -> Result<GrantInfo, HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.need_reachable()?;
            s.injected(i, out)?;
            let r = &mut s.recs[i];
            Ok(GrantInfo {
                grant_id: r.grant_id.clone().unwrap_or_default(),
                access: r.access.clone(),
                expires_at: r.expires_at.unwrap_or_default(),
                directives: std::mem::take(&mut r.directives),
            })
        })
    }

    async fn relinquish(&self, id: &ConnectionId) -> Result<(), HcpError> {
        self.with(|s, out| {
            s.sweep(out);
            let i = s.index(id)?;
            if s.recs[i].state == State::Ended {
                return if s.recs[i].ended == Some(EndedReason::Relinquished) {
                    Ok(())
                } else {
                    Err(Inner::ended_error(&s.recs[i]))
                };
            }
            s.need_reachable()?;
            Inner::end(&mut s.recs[i], EndedReason::Relinquished, None, out);
            Ok(())
        })
    }

    async fn report_sharing(&self, id: &ConnectionId, req: ReportSharingRequest) -> Result<(), HcpError> {
        self.with(|s, out| {
            let i = s.usable(id, out)?;
            s.require_confirmed(i)?;
            s.need_reachable()?;
            if req.recipient.is_empty() {
                return Err(HcpError::new(ErrorCode::MalformedRequest));
            }
            s.injected(i, out)?;
            s.writes += 1;
            s.visible(i, &req.entry_ref, &req.purpose)?;
            Ok(())
        })
    }

    fn on_event(&self, handler: Box<dyn Fn(HcpEvent) + Send + Sync>) -> Subscription {
        let mut n = self.next_sub.lock().expect("sub");
        *n += 1;
        self.handlers.lock().expect("handlers").push((*n, Arc::from(handler)));
        Subscription(*n)
    }

    fn off_event(&self, subscription: Subscription) {
        self.handlers
            .lock()
            .expect("handlers")
            .retain(|(n, _)| *n != subscription.0);
    }

    fn connections(&self) -> Vec<ConnectionInfo> {
        self.with(|s, out| {
            s.sweep(out);
            s.recs.iter().map(Inner::info).collect()
        })
    }

    fn confirm(&self, id: &ConnectionId) -> Result<ConnectionInfo, HcpError> {
        self.with(|s, out| {
            s.sweep(out);
            let i = s.index(id)?;
            match s.recs[i].state {
                State::Ended => return Err(Inner::ended_error(&s.recs[i])),
                State::Pending => return Err(HcpError::not_connected(Reason::Pending)),
                _ => {}
            }
            s.recs[i].confirmed = true;
            Ok(Inner::info(&s.recs[i]))
        })
    }
}

impl ProviderControl for FakeHcp {
    fn decide(&self, id: &ConnectionId, decision: Decision) {
        self.with(|s, out| {
            let i = s.index(id).expect("a known connection");
            assert_eq!(s.recs[i].state, State::Pending, "not pending: {id}");
            match decision {
                Decision::Approve => {
                    s.seq += 1;
                    let seq = s.seq;
                    let token = format!(
                        "tok-{seq}-{}",
                        (0..24)
                            .map(|k| char::from(b'a' + ((seq * 31 + k * 17) % 26) as u8))
                            .collect::<String>()
                    );
                    s.tokens.push(token.clone());
                    let now = s.now;
                    let r = &mut s.recs[i];
                    r.state = State::Granted;
                    r.grant_id = Some(format!("grant-{seq}"));
                    r.token = Some(token);
                    r.expires_at = Some(now + GRANT_LIFETIME_SECONDS);
                }
                Decision::Decline => Inner::end(&mut s.recs[i], EndedReason::Declined, None, out),
                Decision::Deny => Inner::end(&mut s.recs[i], EndedReason::Denied, None, out),
            }
        });
    }

    fn revoke(&self, id: &ConnectionId) {
        self.with(|s, out| {
            let i = s.index(id).expect("a known connection");
            match s.recs[i].state {
                State::Granted => Inner::end(&mut s.recs[i], EndedReason::Revoked, Some(EventType::Revoked), out),
                State::Pending => Inner::end(&mut s.recs[i], EndedReason::Denied, None, out),
                _ => {}
            }
        });
    }

    fn advance(&self, seconds: u64) {
        self.with(|s, out| {
            s.now += seconds;
            s.sweep(out);
        });
    }

    fn fail_next(&self, code: ErrorCode) {
        self.with(|s, _| s.fail_next = Some(code));
    }

    fn set_reachable(&self, reachable: bool) {
        self.with(|s, _| s.reachable = reachable);
    }

    fn add_directive(&self, id: &ConnectionId, text: &str) {
        self.with(|s, out| {
            let i = s.index(id).expect("a known connection");
            s.seq += 1;
            let d = Directive {
                id: format!("dir-{}", s.seq),
                text: text.to_owned(),
            };
            s.recs[i].directives.push(d.clone());
            out.push(HcpEvent {
                r#type: EventType::Directive,
                connection: id.clone(),
                directive: Some(d),
            });
        });
    }

    fn issued_tokens(&self) -> Vec<String> {
        self.with(|s, _| s.tokens.clone())
    }

    fn writes_received(&self) -> usize {
        self.with(|s, _| s.writes)
    }
}
