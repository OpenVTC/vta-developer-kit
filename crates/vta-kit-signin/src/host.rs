//! [`OobHost`]: the service as an `auth/oob` host (design note section 3.4).
//!
//! `vti-oob-server` owns the check order, the request row and every refusal the family defines. This supplies what a
//! generic service needs:
//!
//! | `vti_oob_server::OobHost` item | Here |
//! |---|---|
//! | audience | one, the default: responses carry no `ext` |
//! | request rows | the [`KeyspaceHandle`] the caller gives |
//! | identity | [`Settings`] |
//! | step signer, carried proofs | a [`Crypto`] (`VtaCrypto` with the `vta-crypto` feature) |
//! | replay of carried documents | an [`AcceptedIdStore`] the caller gives |
//! | `gate` | a [`Policy`], default [`AllowAll`] |
//! | `audit` | a log line; at `requested`, the binding of [`crate::binding`] |
//! | `complete` | the session and its cookie, only to the browser the request was bound to |
//!
//! Bindings and sessions go through a pluggable [`SigninStore`].

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use vti_common::auth::session::now_epoch;
use vti_common::error::AppError;
use vti_common::store::KeyspaceHandle;
use vti_oob_server::types::StepProof;
use vti_oob_server::{
    Approved, Audience, Completion, DECISION_WINDOW_SECS, Eligibility, Gate, HttpContext, SESSION_EXT, SignInEvent,
};
use vti_trust_task_server::AcceptedIdStore;

use crate::binding;
use crate::cookie::{self, SESSION_COOKIE};
use crate::store::{SessionRecord, SigninStore, digest};

/// The `details.reason` of a refusal told to a proven DID.
pub const NOT_ADMITTED: &str = "notAdmitted";
const NOT_ADMITTED_MESSAGE: &str = "This account is not allowed to sign in here.";

/// The one audience: a sign-in for this service. A request that names another through `ext` is refused.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum OnlyAudience {
    /// The only one.
    #[default]
    Service,
}

impl Audience for OnlyAudience {
    fn from_ext(ext: Option<&Value>) -> Result<Self, String> {
        match ext.and_then(|e| e.get(SESSION_EXT)) {
            None => Ok(Self::Service),
            Some(_) => Err("this service has one audience".into()),
        }
    }

    fn to_ext(self) -> Option<Value> {
        None
    }
}

/// What the host needs to know about the service.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct Settings {
    /// The service's DID: the `recipient` of every document sent to it.
    pub service_did: String,
    /// The name a wallet shows.
    pub service_name: String,
    /// The public URL, whose origin is the only one `request` is taken from.
    pub public_url: String,
    /// The longest a session lasts, in seconds. `0` issues no session: the sign-in still returns the persona DID, once, in
    /// `redeem`'s answer, and the application makes its own.
    pub session_max_secs: u64,
}

impl Settings {
    /// Settings with an eight-hour session.
    pub fn new(service_did: &str, service_name: &str, public_url: &str) -> Self {
        Self {
            service_did: service_did.into(),
            service_name: service_name.into(),
            public_url: public_url.into(),
            session_max_secs: 8 * 3600,
        }
    }
}

/// What the host needs of the service's keys.
#[async_trait::async_trait]
pub trait Crypto: Send + Sync {
    /// Sign a step or answer in place (steps 1 and 2, `respond`, `cancel`): for `assertionMethod` when `proof` is
    /// [`StepProof::Attestation`], for `authentication` when it is [`StepProof::Authentication`].
    async fn sign_step(&self, response: &mut Value, proof: StepProof) -> Result<(), String>;
    /// Sign a response document for `authentication`, in place, after sealing its envelope (the door's responses).
    async fn sign_response(&self, response: &mut Value) -> Result<(), AppError>;
    /// Verify a document's proof as received, made for `authentication`, and that its signer is the document's `issuer`.
    /// Returns the proven signer DID; a document that names another issuer, or none, is refused.
    async fn verify_authentication(&self, received: &Value) -> Result<String, AppError>;
    /// Verify the `grant` carried inside `respond` as received, under the relationship its version names
    /// (`assertionMethod` for `grant/0.3` and `0.4`, `authentication` for `grant/0.5`; VTI-KEY-089) and, for an approver
    /// that separates its keys by role, only under its `operational` method (VTI-KEY-234). Returns the proven signer DID.
    async fn verify_grant(&self, received: &Value, type_uri: &str) -> Result<String, AppError>;
}

/// Who may sign in. Asked at the three points `vti_oob_server::Gate` names, and again at `redeem`.
#[async_trait::async_trait]
pub trait Policy: Send + Sync {
    /// Whether `did` may sign in. An `Err` refuses (fail closed). At the first gate the DID is not yet resolved, so answer
    /// from local records.
    async fn admits(&self, did: &str) -> Result<bool, AppError>;
}

/// The default policy: any DID that proves itself and is approved by its wallet may sign in. The wallet makes a new
/// identity for each service (note section 3.7), so a service sees a persona it has not met.
#[derive(Debug, Clone, Copy, Default)]
pub struct AllowAll;

#[async_trait::async_trait]
impl Policy for AllowAll {
    async fn admits(&self, _did: &str) -> Result<bool, AppError> {
        Ok(true)
    }
}

struct Inner {
    settings: Settings,
    records: KeyspaceHandle,
    accepted: Arc<dyn AcceptedIdStore>,
    store: Arc<dyn SigninStore>,
    crypto: Arc<dyn Crypto>,
    policy: Arc<dyn Policy>,
}

/// The service as an `auth/oob` host. Cheap to clone.
#[derive(Clone)]
pub struct OobHost {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for OobHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OobHost")
            .field("service_did", &self.inner.settings.service_did)
            .finish_non_exhaustive()
    }
}

impl OobHost {
    /// A host keeping its request rows in `records`, claimed document ids in `accepted`, and bindings and sessions in
    /// `store`; signing and verifying with `crypto`. Anyone may sign in until [`OobHost::with_policy`].
    pub fn new(
        settings: Settings,
        records: KeyspaceHandle,
        accepted: Arc<dyn AcceptedIdStore>,
        store: Arc<dyn SigninStore>,
        crypto: Arc<dyn Crypto>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                settings,
                records,
                accepted,
                store,
                crypto,
                policy: Arc::new(AllowAll),
            }),
        }
    }

    /// Admit only who `policy` admits.
    pub fn with_policy(self, policy: Arc<dyn Policy>) -> Self {
        let i = &self.inner;
        Self {
            inner: Arc::new(Inner {
                settings: i.settings.clone(),
                records: i.records.clone(),
                accepted: i.accepted.clone(),
                store: i.store.clone(),
                crypto: i.crypto.clone(),
                policy,
            }),
        }
    }

    /// The settings.
    pub fn settings(&self) -> &Settings {
        &self.inner.settings
    }

    /// The binding and session store.
    pub fn store(&self) -> &Arc<dyn SigninStore> {
        &self.inner.store
    }

    /// The keys.
    pub fn crypto(&self) -> &Arc<dyn Crypto> {
        &self.inner.crypto
    }

    /// The accepted-id record the receive pipeline needs.
    pub fn accepted_ids_store(&self) -> &dyn AcceptedIdStore {
        &*self.inner.accepted
    }

    /// The session a `__Host-vta_session` cookie value names, if it is live. This is how the application learns who is
    /// signed in.
    pub async fn session(&self, cookie_value: &str) -> Result<Option<SessionRecord>, AppError> {
        if !cookie::is_session_id(cookie_value) {
            return Ok(None);
        }
        self.inner.store.session(&digest(cookie_value), now_epoch()).await
    }
}

#[async_trait::async_trait]
impl vti_oob_server::OobHost for OobHost {
    type Audience = OnlyAudience;

    fn records(&self) -> &KeyspaceHandle {
        &self.inner.records
    }

    async fn service_did(&self) -> Option<String> {
        Some(self.inner.settings.service_did.clone())
    }

    async fn public_url(&self) -> Option<String> {
        Some(self.inner.settings.public_url.clone())
    }

    async fn service_name(&self) -> Option<String> {
        Some(self.inner.settings.service_name.clone()).filter(|n| !n.is_empty())
    }

    /// The service's one key is listed under both `authentication` and `assertionMethod`, so it can serve the attested
    /// exchange as well as the operational one.
    async fn serves_attested_steps(&self) -> Result<bool, String> {
        Ok(true)
    }

    async fn sign_step(&self, response: &mut Value, proof: StepProof) -> Result<(), String> {
        self.inner.crypto.sign_step(response, proof).await
    }

    async fn verify_authentication(&self, received: &Value) -> Result<String, AppError> {
        self.inner.crypto.verify_authentication(received).await
    }

    async fn verify_grant(&self, received: &Value, type_uri: &str) -> Result<String, AppError> {
        self.inner.crypto.verify_grant(received, type_uri).await
    }

    /// The service arms no sign-in starter, console or session key as an approver's delegate, so no signer acts for an
    /// approver (VTI-KEY-235).
    async fn acts_for_approver(&self, _signer: &str) -> Result<bool, AppError> {
        Ok(false)
    }

    fn accepted_ids(&self) -> &dyn AcceptedIdStore {
        &*self.inner.accepted
    }

    async fn gate(&self, gate: Gate, _audience: OnlyAudience, did: &str) -> Result<Eligibility, AppError> {
        Ok(match self.inner.policy.admits(did).await {
            Ok(true) => Eligibility::Eligible,
            Ok(false) => match gate {
                // Before the DID has proved anything, say nothing of why.
                Gate::Known => Eligibility::Refused {
                    reason: "not admitted".into(),
                },
                _ => Eligibility::RefusedTelling {
                    reason: "not admitted".into(),
                    told: NOT_ADMITTED.into(),
                },
            },
            // Fail closed, and say nothing of why.
            Err(e) => Eligibility::Refused { reason: e.to_string() },
        })
    }

    fn told_message(&self, told: &str) -> Option<String> {
        (told == NOT_ADMITTED).then(|| NOT_ADMITTED_MESSAGE.to_string())
    }

    fn signing_scope(&self, _audience: OnlyAudience) -> Option<Vec<String>> {
        // Nothing is signed for the service through the wallet.
        None
    }

    async fn audit(&self, event: SignInEvent<'_, OnlyAudience>) {
        tracing::info!(
            target: "vta_kit_signin::audit",
            stage = event.stage,
            request_id = %event.record.request_id,
            "auth/oob sign-in step"
        );
        if event.stage == "requested" {
            let http = HttpContext::current();
            let now = now_epoch();
            // The binding outlives the request's own clocks by a minute, so a late `redeem` still finds it.
            let expires = event.record.claim_deadline.saturating_add(DECISION_WINDOW_SECS + 60);
            match binding::bind(
                &*self.inner.store,
                http.as_deref(),
                &event.record.request_id,
                expires,
                now,
            )
            .await
            {
                Ok(true) => {}
                // Fail closed: the request stands but can never get a session, because `complete` finds no binding.
                Ok(false) => tracing::warn!(
                    request_id = %event.record.request_id,
                    "auth/oob request not bound to a browser; it cannot complete"
                ),
                Err(e) => tracing::warn!(
                    request_id = %event.record.request_id,
                    error = %e,
                    "could not bind an auth/oob request; it cannot complete"
                ),
            }
        }
    }

    async fn complete(&self, approved: Approved<'_, OnlyAudience>) -> Result<Completion, AppError> {
        let inner = &self.inner;
        let now = now_epoch();
        // The cookie on the `redeem` connection must be the one the request was bound to. A missing or different cookie,
        // or a missing binding, is refused, and the request is spent.
        if !binding::bound_to_this_browser(&*inner.store, approved.http, &approved.record.request_id, now).await? {
            return Ok(Completion::NotAuthorized);
        }
        // The policy again, now (T18).
        match inner.policy.admits(approved.subject).await {
            Ok(true) => {}
            Ok(false) => {
                return Ok(Completion::Declined {
                    told: NOT_ADMITTED.into(),
                });
            }
            Err(_) => return Ok(Completion::NotAuthorized),
        }
        let mut ends_at = approved.not_after;
        if inner.settings.session_max_secs > 0 {
            ends_at = ends_at.min(now.saturating_add(inner.settings.session_max_secs));
            // Any session the browser's cookie named before is deleted, never reused.
            if let Some(old) = approved
                .http
                .cookie(SESSION_COOKIE)
                .filter(|v| cookie::is_session_id(v))
            {
                inner.store.delete_session(&digest(old)).await?;
            }
            let session_id = cookie::new_session_id();
            inner
                .store
                .put_session(
                    &digest(&session_id),
                    &SessionRecord::new(approved.subject.to_string(), now, ends_at),
                )
                .await?;
            approved.http.set_cookies([cookie::set_cookie(
                SESSION_COOKIE,
                &session_id,
                ends_at.saturating_sub(now),
            )]);
        }
        Ok(Completion::Issued {
            display_name: inner.settings.service_name.clone(),
            ends_at,
        })
    }
}
