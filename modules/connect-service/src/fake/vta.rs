//! The fake VTA's state: what the person decided, what the grants hold, what the entries are.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use vta_hcp_client::uris::{
    ENTRIES_CREATE, ENTRIES_GET, ENTRIES_REVISE, ENTRIES_WITHDRAW, GRANTS_READ_OWN, GRANTS_RELINQUISH, QUERY, RENEW,
    REQUEST, REVOKED, SHARES_REPORT,
};
use vta_hcp_client::vta_sdk::trust_task_sign::{HolderKey, sign_in_place_with};

use crate::clock::{Clock, SystemClock};
use crate::time::format_rfc3339;

const NEUTRAL: &str = "The request is not authorized.";
const ERROR_TYPE: &str = "https://trusttasks.org/spec/trust-task-error/0.1";
const NEXT_STEP_TYPE: &str = "https://trusttasks.org/spec/trust-task-next-step/0.1";

/// How long a request waits for the person's decision (the VTA's default).
const HOLD_MS: u64 = 300_000;
/// How long after that an election is still accepted (the VTA's default).
const ELECTION_WINDOW_MS: u64 = 300_000;

/// How long an access token lasts here (a temporary grant ends with it).
const TOKEN_MS: u64 = 4 * 3600 * 1000;

fn new_token() -> String {
    let mut bytes = [0u8; 18];
    getrandom::fill(&mut bytes).expect("random bytes");
    format!("hcp_at_{}", hex::encode(bytes))
}

fn seed_entries() -> Vec<Entry> {
    [
        (
            "hcp-ref-0001",
            "travel_preferences",
            "Prefers aisle seats and early-morning flights.",
        ),
        ("hcp-ref-0002", "travel_preferences", "Avoids overnight layovers."),
        ("hcp-ref-0003", "health_context", "Severe peanut allergy."),
    ]
    .into_iter()
    .map(|(r, c, v)| Entry {
        r#ref: r.into(),
        category: c.into(),
        value: v.into(),
        version: 1,
        withdrawn: false,
    })
    .collect()
}

struct Entry {
    r#ref: String,
    category: String,
    value: String,
    version: u64,
    withdrawn: bool,
}

#[derive(PartialEq, Clone, Copy, Debug)]
enum HoldState {
    Pending,
    Approved,
    Declined,
    Denied,
    Granted,
}

struct Hold {
    issuer: String,
    canonical: String,
    held_ms: u64,
    state: HoldState,
    payload: Value,
    grant: Option<usize>,
    /// The person chose to keep it (`approve-persistent`, or `elect` after `approve`), for a request that asked.
    keep: bool,
    /// The end the person gave the kept grant, in seconds from its issue. None: it has none.
    keep_seconds: Option<u64>,
}

impl Hold {
    /// Whether an approved request for a grant to keep still waits for the person to elect it.
    fn awaits_election(&self, now_ms: u64) -> bool {
        self.state == HoldState::Approved
            && !self.keep
            && self.payload["grantType"] == "persistent"
            && now_ms.saturating_sub(self.held_ms) < HOLD_MS + ELECTION_WINDOW_MS
    }
}

struct Grant {
    id: String,
    client: String,
    digests: HashMap<String, u64>,
    access: Value,
    categories: Vec<String>,
    purposes: Vec<String>,
    actions: Vec<String>,
    issued_ms: u64,
    expires_ms: u64,
    status: &'static str,
    directives: Vec<(String, String)>,
    /// Kept: its token renewed with `hcp/grants/renew`.
    persistent: bool,
    /// A kept grant's own end, when the person gave it one.
    ends_ms: Option<u64>,
}

impl Grant {
    /// The end a disclosure is capped by: the grant's, or for a kept grant with none, a token's life.
    fn use_end(&self, now_ms: u64) -> u64 {
        if self.persistent {
            self.ends_ms.unwrap_or(now_ms + TOKEN_MS)
        } else {
            self.expires_ms
        }
    }
}

struct Inner {
    reachable: bool,
    fail: Option<String>,
    fail_request: Option<String>,
    holds: Vec<(String, Hold)>,
    grants: Vec<Grant>,
    entries: Vec<Entry>,
    creates: HashMap<String, (String, String)>,
    tokens: Vec<String>,
    writes: usize,
    next_ref: u32,
    acked: HashSet<String>,
}

/// The fake VTA.
pub struct FakeVta {
    /// Its DID (a `did:key`, so the client can verify what it signs without a resolver).
    pub did: String,
    key: HolderKey,
    /// What a test has advanced the clock by. Not in `inner`: the time is read while `inner` is held.
    offset_ms: AtomicU64,
    inner: Mutex<Inner>,
    inbound: Mutex<VecDeque<Value>>,
    pub(crate) pushed: Notify,
    pub(crate) acked: Notify,
}

impl FakeVta {
    /// A new fake VTA with a fresh identity.
    pub fn new() -> Self {
        let (did, secret, _) = vta_hcp_client::vta_sdk::did_key::generate_did_key().expect("a did:key");
        Self {
            key: HolderKey::from_did_key(&did, secret).expect("a holder key"),
            did,
            offset_ms: AtomicU64::new(0),
            inner: Mutex::new(Inner {
                reachable: true,
                fail: None,
                fail_request: None,
                holds: Vec::new(),
                grants: Vec::new(),
                entries: seed_entries(),
                creates: HashMap::new(),
                tokens: Vec::new(),
                writes: 0,
                next_ref: 4,
                acked: HashSet::new(),
            }),
            inbound: Mutex::default(),
            pushed: Notify::new(),
            acked: Notify::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The VTA's time: the real one and what has been advanced.
    pub fn now_ms(&self) -> u64 {
        SystemClock.now_ms() + self.offset_ms.load(Ordering::SeqCst)
    }

    fn at(&self) -> String {
        format_rfc3339(self.now_ms() / 1000)
    }

    // ── What the test drives ────────────────────────────────────────────────

    /// Let the VTA's clock pass.
    pub fn advance(&self, seconds: u64) {
        self.offset_ms.fetch_add(seconds * 1000, Ordering::SeqCst);
    }

    /// Whether the VTA answers at all.
    pub fn set_reachable(&self, reachable: bool) {
        self.lock().reachable = reachable;
    }

    /// Whether the VTA answers.
    pub fn reachable(&self) -> bool {
        self.lock().reachable
    }

    /// The next request under a grant, a renewal among them, is refused with HCP's `code`, once.
    pub fn fail_next(&self, code: &str) {
        self.lock().fail = Some(code.to_owned());
    }

    /// The next request for a grant, a held one asked again among them, is refused with `code`, once.
    pub fn fail_next_request(&self, code: &str) {
        self.lock().fail_request = Some(code.to_owned());
    }

    /// The person's decision on the `index`th request (in the order they arrived).
    ///
    /// A request for a grant to keep that is only approved (`approve`) stays held for the election: `elect` keeps it,
    /// and at its `electBy` (the hold and the election window after the request) it is issued temporary.
    pub fn decide(&self, index: usize, decision: &str) -> Result<(), String> {
        let now = self.now_ms();
        let mut s = self.lock();
        let (_, hold) = s.holds.get_mut(index).ok_or("no such request")?;
        if decision == "elect" {
            if !hold.awaits_election(now) {
                return Err("no election is awaited".into());
            }
            hold.keep = true;
        } else if hold.state == HoldState::Pending && now.saturating_sub(hold.held_ms) <= HOLD_MS {
            hold.state = match decision {
                "approve" => HoldState::Approved,
                // Approve and keep. A request that did not ask cannot be kept.
                "approve-persistent" if hold.payload["grantType"] == "persistent" => {
                    hold.keep = true;
                    HoldState::Approved
                }
                "decline" => HoldState::Declined,
                "deny" => HoldState::Denied,
                _ => return Err("an unknown decision".into()),
            };
        }
        Ok(())
    }

    /// Give the grant the person keeps for the `index`th request an end, `seconds` after its issue. Before the decision.
    pub fn keep_for(&self, index: usize, seconds: u64) -> Result<(), String> {
        self.lock()
            .holds
            .get_mut(index)
            .ok_or("no such request")?
            .1
            .keep_seconds = Some(seconds);
        Ok(())
    }

    /// A directive for the grant of the `index`th request, delivered with the next query, get or read-own.
    pub fn add_directive(&self, index: usize, text: &str) -> Result<(), String> {
        let mut s = self.lock();
        let g = s
            .holds
            .get(index)
            .and_then(|(_, h)| h.grant)
            .ok_or("no grant for that request")?;
        s.grants[g]
            .directives
            .push((format!("urn:uuid:{}", uuid::Uuid::new_v4()), text.to_owned()));
        Ok(())
    }

    /// Revoke the grant of the `index`th request: queue a signed notice for the client. Answers the notice's id.
    pub async fn revoke(&self, index: usize) -> Result<String, String> {
        let (client, grant_id) = {
            let mut s = self.lock();
            let g = s
                .holds
                .get(index)
                .and_then(|(_, h)| h.grant)
                .ok_or("no grant for that request")?;
            s.grants[g].status = "revoked";
            (s.grants[g].client.clone(), s.grants[g].id.clone())
        };
        let notice_id = format!("urn:uuid:{}", uuid::Uuid::new_v4());
        let at = self.at();
        let mut doc: trust_tasks_rs::TrustTask<Value> = serde_json::from_value(json!({
            "id": format!("urn:uuid:{}", uuid::Uuid::new_v4()),
            "type": REVOKED,
            "issuer": self.did,
            "recipient": client,
            "threadId": notice_id,
            "issuedAt": at,
            "payload": { "noticeId": notice_id, "grantId": grant_id, "revokedAt": at },
        }))
        .map_err(|e| e.to_string())?;
        sign_in_place_with(&mut doc, &self.key)
            .await
            .map_err(|e| e.to_string())?;
        self.inbound
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(serde_json::to_value(&doc).map_err(|e| e.to_string())?);
        self.pushed.notify_waiters();
        Ok(notice_id)
    }

    /// Whether the client has acknowledged the notice `notice_id`.
    pub fn acknowledged(&self, notice_id: &str) -> bool {
        self.lock().acked.contains(notice_id)
    }

    /// The next document pushed to the client.
    pub fn take_inbound(&self) -> Option<Value> {
        self.inbound.lock().unwrap_or_else(|e| e.into_inner()).pop_front()
    }

    /// A one-way document from the client: an acknowledgement.
    pub fn receive_ack(&self, doc: &Value) {
        if let Some(id) = doc.pointer("/payload/noticeId").and_then(Value::as_str) {
            self.lock().acked.insert(id.to_owned());
        }
        if let Some(id) = doc.get("threadId").and_then(Value::as_str) {
            self.lock().acked.insert(id.to_owned());
        }
        self.acked.notify_waiters();
    }

    /// The tokens it has issued. For a test's search for one in an output; a caller never sees them.
    pub fn issued_tokens(&self) -> Vec<String> {
        self.lock().tokens.clone()
    }

    /// How many requests for a grant it has seen (each on its own thread).
    pub fn requests(&self) -> usize {
        self.lock().holds.len()
    }

    /// The thread and issuer of each request it holds: what a wallet would compute the match number from.
    pub fn held(&self) -> Vec<(String, String)> {
        self.lock()
            .holds
            .iter()
            .map(|(thread, hold)| (thread.clone(), hold.issuer.clone()))
            .collect()
    }

    /// How many writes (create, revise, withdraw, report) reached it.
    pub fn writes(&self) -> usize {
        self.lock().writes
    }

    // ── What the client sends ───────────────────────────────────────────────

    fn reply_of(&self, request: &Value, payload: Value, typ: String) -> Value {
        json!({
            "id": format!("urn:uuid:{}", uuid::Uuid::new_v4()),
            "type": typ,
            "issuer": self.did,
            "recipient": request["issuer"],
            "issuedAt": self.at(),
            "threadId": request.get("threadId").or_else(|| request.get("id")).cloned().unwrap_or(Value::Null),
            "payload": payload,
        })
    }

    fn reply(&self, request: &Value, payload: Value) -> Value {
        let typ = format!("{}#response", request["type"].as_str().unwrap_or_default());
        self.reply_of(request, payload, typ)
    }

    fn refuse(&self, request: &Value, code: &str, details: Option<Value>) -> Value {
        let mut p = json!({
            "code": code,
            "message": NEUTRAL,
            "retryable": false,
            "inResponseTo": { "typeUri": request["type"], "id": request["id"] },
        });
        if let Some(d) = details {
            p["details"] = d;
        }
        self.reply_of(request, p, ERROR_TYPE.into())
    }

    fn next_step(&self, request: &Value) -> Value {
        self.reply_of(
            request,
            json!({
                "expects": [{ "typeUri": format!("{REQUEST}#request"),
                              "reason": "The request is with the person, who has not decided yet.",
                              "hint": { "retryAfter": 1 } }],
                "continuation": "resubmit",
                "inResponseTo": { "typeUri": request["type"], "id": request["id"] },
            }),
            NEXT_STEP_TYPE.into(),
        )
    }

    /// The signed answer to one document from the client: the client uses a reply only when the VTA signed it. `None` when
    /// the VTA is not reachable.
    pub async fn answer(&self, doc: &Value) -> Result<Option<Value>, String> {
        let Some(reply) = self.handle(doc) else {
            return Ok(None);
        };
        let mut reply: trust_tasks_rs::TrustTask<Value> = serde_json::from_value(reply).map_err(|e| e.to_string())?;
        sign_in_place_with(&mut reply, &self.key)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_value(&reply).map(Some).map_err(|e| e.to_string())
    }

    /// Handle one document from the client. `None` when the VTA is not reachable.
    fn handle(&self, doc: &Value) -> Option<Value> {
        if !self.reachable() {
            return None;
        }
        let typ = doc["type"].as_str().unwrap_or_default();
        if typ == REQUEST {
            let fail = self.lock().fail_request.take();
            if let Some(code) = fail {
                return Some(self.refuse(doc, &code, None));
            }
            return Some(self.request(doc));
        }
        let fail = self.lock().fail.take();
        if let Some(code) = fail {
            return Some(self.refuse(doc, &code, None));
        }
        // A renewal presents no token: the client's key, which signs the request, is what is checked.
        if typ == RENEW {
            return Some(self.renew(doc));
        }
        let token = doc
            .pointer("/payload/accessToken")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let now = self.now_ms();
        let mut s = self.lock();
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        let Some(gi) = s.grants.iter().position(|g| g.digests.contains_key(&digest)) else {
            drop(s);
            return Some(self.refuse(doc, "hcp:invalidToken", None));
        };
        {
            let g = &s.grants[gi];
            if g.status != "active" || (!g.persistent && now >= g.expires_ms) || now >= g.digests[&digest] {
                drop(s);
                return Some(self.refuse(doc, "hcp:invalidToken", None));
            }
            if g.client != doc["issuer"].as_str().unwrap_or_default() {
                drop(s);
                return Some(self.refuse(doc, "permissionDenied", None));
            }
        }
        let p = &doc["payload"];
        let grant_cats = s.grants[gi].categories.clone();
        let purpose_ok = s.grants[gi]
            .purposes
            .iter()
            .any(|x| Some(x.as_str()) == p["purpose"].as_str());
        let can_write = s.grants[gi].actions.iter().any(|a| a == "write");
        let visible = |e: &Entry| !e.withdrawn && grant_cats.contains(&e.category);
        let find = |s: &Inner, r: &Value| s.entries.iter().position(|e| Some(e.r#ref.as_str()) == r.as_str());
        let out = match typ {
            t if t == QUERY => {
                let asked: Vec<String> = p["categories"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|c| c.as_str().map(str::to_owned)).collect())
                    .unwrap_or_else(|| grant_cats.clone());
                if !purpose_ok || asked.iter().any(|c| !grant_cats.contains(c)) {
                    None
                } else {
                    let list: Vec<Value> = s
                        .entries
                        .iter()
                        .filter(|e| visible(e) && asked.contains(&e.category))
                        .map(|e| self.disclosure(e, s.grants[gi].use_end(now)))
                        .collect();
                    let directives = self.take_directives(&mut s.grants[gi]);
                    Some(
                        json!({ "entries": list, "retrievalId": format!("urn:uuid:{}", uuid::Uuid::new_v4()),
                        "minimization": { "method": "lexical" }, "categoriesSearched": asked,
                        "directives": directives, "respondedAt": self.at() }),
                    )
                }
            }
            t if t == ENTRIES_GET => match find(&s, &p["ref"]) {
                Some(i) if purpose_ok && visible(&s.entries[i]) => {
                    let entry = self.disclosure(&s.entries[i], s.grants[gi].use_end(now));
                    let directives = self.take_directives(&mut s.grants[gi]);
                    Some(
                        json!({ "entry": entry, "retrievalId": format!("urn:uuid:{}", uuid::Uuid::new_v4()),
                        "minimization": { "method": "lexical" }, "directives": directives, "respondedAt": self.at() }),
                    )
                }
                _ => None,
            },
            t if t == ENTRIES_CREATE => {
                s.writes += 1;
                let category = p
                    .pointer("/classification/categories/0")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if !can_write || !purpose_ok || !grant_cats.contains(&category) {
                    None
                } else {
                    let mut rest = p.clone();
                    rest.as_object_mut().map(|o| o.remove("accessToken"));
                    let canonical = rest.to_string();
                    let key = doc["idempotencyKey"].as_str().unwrap_or_default().to_owned();
                    if let Some((known, r)) = s.creates.get(&key).cloned() {
                        if known != canonical {
                            drop(s);
                            return Some(self.refuse(doc, "idConflict", None));
                        }
                        let i = s.entries.iter().position(|e| e.r#ref == r).unwrap_or_default();
                        let entry = self.disclosure(&s.entries[i], s.grants[gi].use_end(now));
                        drop(s);
                        return Some(self.reply(doc, json!({ "entry": entry })));
                    }
                    let r = format!("hcp-ref-{:04}", s.next_ref);
                    s.next_ref += 1;
                    s.entries.push(Entry {
                        r#ref: r.clone(),
                        category,
                        value: p
                            .pointer("/content/value")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        version: 1,
                        withdrawn: false,
                    });
                    s.creates.insert(key, (canonical, r));
                    let entry = self.disclosure(s.entries.last().expect("pushed"), s.grants[gi].use_end(now));
                    Some(json!({ "entry": entry }))
                }
            }
            t if t == ENTRIES_REVISE => {
                s.writes += 1;
                match find(&s, &p["ref"]) {
                    Some(i) if can_write && purpose_ok && visible(&s.entries[i]) => {
                        if Some(s.entries[i].version) != p["expectedVersion"].as_u64() {
                            drop(s);
                            return Some(self.refuse(doc, "hcp:versionConflict", None));
                        }
                        s.entries[i].value = p
                            .pointer("/content/value")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        s.entries[i].version += 1;
                        Some(json!({ "entry": self.disclosure(&s.entries[i], s.grants[gi].use_end(now)) }))
                    }
                    _ => None,
                }
            }
            t if t == ENTRIES_WITHDRAW => {
                s.writes += 1;
                match find(&s, &p["ref"]) {
                    Some(i) if can_write && purpose_ok && visible(&s.entries[i]) => {
                        s.entries[i].withdrawn = true;
                        Some(
                            json!({ "status": "deleted", "ref": s.entries[i].r#ref, "hardDeleted": false, "respondedAt": self.at() }),
                        )
                    }
                    _ => None,
                }
            }
            t if t == SHARES_REPORT => {
                s.writes += 1;
                let refs_ok = p["refs"]
                    .as_array()
                    .is_some_and(|rs| rs.iter().all(|r| find(&s, r).is_some_and(|i| visible(&s.entries[i]))));
                if purpose_ok && refs_ok { Some(json!({})) } else { None }
            }
            t if t == GRANTS_READ_OWN => {
                let grant = self.grant_object(&s.grants[gi]);
                let directives = self.take_directives(&mut s.grants[gi]);
                Some(json!({ "grant": grant, "directives": directives }))
            }
            t if t == GRANTS_RELINQUISH => {
                if p["grantId"].as_str() == Some(s.grants[gi].id.as_str()) {
                    s.grants[gi].status = "relinquished";
                    Some(json!({}))
                } else {
                    None
                }
            }
            _ => {
                drop(s);
                return Some(self.refuse(doc, "unsupportedType", None));
            }
        };
        drop(s);
        Some(match out {
            Some(payload) => self.reply(doc, payload),
            None => self.refuse(doc, "permissionDenied", None),
        })
    }

    fn take_directives(&self, g: &mut Grant) -> Vec<Value> {
        g.directives
            .drain(..)
            .map(|(id, text)| {
                json!({ "directiveId": id, "action": "share", "effect": "deny", "text": text,
                        "setBy": "context-subject", "createdAt": self.at() })
            })
            .collect()
    }

    fn disclosure(&self, e: &Entry, grant_end_ms: u64) -> Value {
        json!({
            "ref": e.r#ref,
            "version": e.version,
            "content": { "profile": "https://hcp.example/spec/profiles/general-context/2.0", "value": e.value, "language": "en" },
            "assertion": { "declarationType": "person-declared" },
            "classification": { "categories": [e.category] },
            "standing": { "assurance": "authenticated", "confirmed": false },
            "useUntil": format_rfc3339(((self.now_ms() + 3_600_000).min(grant_end_ms)) / 1000),
        })
    }

    fn renew(&self, doc: &Value) -> Value {
        let now = self.now_ms();
        let token = new_token();
        let expires = now + TOKEN_MS;
        let mut s = self.lock();
        let Some(g) = s
            .grants
            .iter_mut()
            .find(|g| doc["payload"]["grantId"].as_str() == Some(g.id.as_str()))
        else {
            drop(s);
            return self.refuse(doc, "permissionDenied", None);
        };
        if !g.persistent || g.client != doc["issuer"].as_str().unwrap_or_default() {
            drop(s);
            return self.refuse(doc, "permissionDenied", None);
        }
        if g.status != "active" {
            drop(s);
            return self.refuse(doc, "hcp:grantRevoked", None);
        }
        g.digests.insert(hex::encode(Sha256::digest(token.as_bytes())), expires);
        s.tokens.push(token.clone());
        drop(s);
        self.reply(
            doc,
            json!({ "accessToken": token, "tokenExpiresAt": format_rfc3339(expires / 1000) }),
        )
    }

    fn grant_object(&self, g: &Grant) -> Value {
        let mut object = json!({
            "grantId": g.id,
            "subject": { "id": "hcp-sub-demo-alex" },
            "authorizingPrincipal": { "id": "hcp-sub-demo-alex" },
            "client": { "id": g.client, "name": "Test application", "operator": { "id": "app.example.com", "name": "Test operator" } },
            "access": g.access,
            "grantType": "temporary",
            "issuedAt": format_rfc3339(g.issued_ms / 1000),
            "expiresAt": format_rfc3339(g.expires_ms / 1000),
            "status": g.status,
        });
        if g.persistent {
            object["grantType"] = json!("persistent");
            object["expiresAt"] = g.ends_ms.map_or(Value::Null, |end| json!(format_rfc3339(end / 1000)));
        }
        object
    }

    fn request(&self, doc: &Value) -> Value {
        let now = self.now_ms();
        let issuer = doc["issuer"].as_str().unwrap_or_default().to_owned();
        let thread = doc["threadId"].as_str().unwrap_or_default().to_owned();
        let canonical = doc["payload"].to_string();
        let mut s = self.lock();
        let idx = match s.holds.iter().position(|(t, _)| *t == thread) {
            Some(i) => i,
            None => {
                s.holds.push((
                    thread,
                    Hold {
                        issuer,
                        canonical,
                        held_ms: now,
                        state: HoldState::Pending,
                        payload: doc["payload"].clone(),
                        grant: None,
                        keep: false,
                        keep_seconds: None,
                    },
                ));
                drop(s);
                return self.next_step(doc);
            }
        };
        if s.holds[idx].1.issuer != issuer {
            drop(s);
            return self.refuse(doc, "permissionDenied", None);
        }
        if s.holds[idx].1.canonical != canonical {
            drop(s);
            return self.refuse(doc, "malformedRequest", None);
        }
        // A hold that is not decided in 300 seconds ends as a "no".
        if s.holds[idx].1.state == HoldState::Pending && now.saturating_sub(s.holds[idx].1.held_ms) > HOLD_MS {
            s.holds[idx].1.state = HoldState::Declined;
        }
        // Approved and not yet elected: nothing is issued until the election or `electBy`.
        if s.holds[idx].1.awaits_election(now) {
            drop(s);
            return self.next_step(doc);
        }
        match s.holds[idx].1.state {
            HoldState::Pending => {
                drop(s);
                self.next_step(doc)
            }
            HoldState::Declined | HoldState::Granted => {
                drop(s);
                self.refuse(doc, "permissionDenied", None)
            }
            HoldState::Denied => {
                drop(s);
                self.refuse(doc, "permissionDenied", Some(json!({ "reason": "denied" })))
            }
            HoldState::Approved => {
                let asked = s.holds[idx].1.payload["access"].as_array().cloned().unwrap_or_default();
                let flat = |key: &str| -> Vec<String> {
                    asked
                        .iter()
                        .flat_map(|a| a[key].as_array().cloned().unwrap_or_default())
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                };
                let purposes: Vec<String> = asked
                    .iter()
                    .flat_map(|a| a["purposes"].as_array().cloned().unwrap_or_default())
                    .filter_map(|x| x["code"].as_str().map(str::to_owned))
                    .collect();
                let token = new_token();
                let expires = now + TOKEN_MS;
                let persistent = s.holds[idx].1.keep;
                let ends_ms = s.holds[idx]
                    .1
                    .keep_seconds
                    .filter(|_| persistent)
                    .map(|k| now + k * 1000);
                let grant = Grant {
                    id: format!("urn:uuid:{}", uuid::Uuid::new_v4()),
                    client: s.holds[idx].1.issuer.clone(),
                    digests: HashMap::from([(hex::encode(Sha256::digest(token.as_bytes())), expires)]),
                    access: Value::Array(
                        asked
                            .iter()
                            .map(|a| json!({ "type": a["type"], "actions": a["actions"], "categories": a["categories"], "purposes": a["purposes"] }))
                            .collect(),
                    ),
                    categories: flat("categories"),
                    purposes,
                    actions: flat("actions"),
                    issued_ms: now,
                    expires_ms: expires,
                    status: "active",
                    directives: Vec::new(),
                    persistent,
                    ends_ms,
                };
                let object = self.grant_object(&grant);
                s.tokens.push(token.clone());
                s.grants.push(grant);
                let gi = s.grants.len() - 1;
                s.holds[idx].1.state = HoldState::Granted;
                s.holds[idx].1.grant = Some(gi);
                drop(s);
                self.reply(
                    doc,
                    json!({ "accessToken": token, "tokenExpiresAt": format_rfc3339(expires / 1000), "grant": object }),
                )
            }
        }
    }
}

impl Default for FakeVta {
    fn default() -> Self {
        Self::new()
    }
}
