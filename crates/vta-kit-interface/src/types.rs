use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

/// The opaque handle of a connection. It is not an access token and holds none.
#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ConnectionId(pub String);

impl fmt::Debug for ConnectionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ConnectionId({})", self.0)
    }
}

impl fmt::Display for ConnectionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum Action {
    Read,
    Write,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum State {
    Pending,
    Granted,
    Ended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum EndedReason {
    Declined,
    Denied,
    Expired,
    Revoked,
    Relinquished,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum GrantType {
    #[default]
    Temporary,
    /// `not-supported` until P2.
    Persistent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Access {
    pub categories: Vec<String>,
    pub purposes: Vec<String>,
    pub actions: Vec<Action>,
}

/// Whether a requesting party is a person or an organization (HCP `requestingParty.type`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartyType {
    Person,
    Organization,
}

/// The person or organization the application asks for (HCP `requestingParty`). Stated by the application: a provider
/// marks it as not verified.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestingParty {
    #[serde(rename = "type")]
    pub kind: PartyType,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Where to ask. Only a known VTA in 0.1; the connect scan and one scan add variants.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Target {
    pub vta: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AccessRequest {
    pub target: Target,
    pub label: String,
    pub categories: Vec<String>,
    pub purposes: Vec<String>,
    /// A sentence for the person about a purpose, by its code. A provider may show its own instead. Unset, the code
    /// is sent.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub purpose_descriptions: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requesting_party: Option<RequestingParty>,
    pub actions: Vec<Action>,
    #[serde(default)]
    pub grant_type: Option<GrantType>,
}

impl AccessRequest {
    pub fn new(
        vta: impl Into<String>,
        label: impl Into<String>,
        categories: Vec<String>,
        purposes: Vec<String>,
        actions: Vec<Action>,
    ) -> Self {
        Self {
            target: Target { vta: vta.into() },
            label: label.into(),
            categories,
            purposes,
            purpose_descriptions: BTreeMap::new(),
            requesting_party: None,
            actions,
            grant_type: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ConnectionInfo {
    pub id: ConnectionId,
    pub state: State,
    pub confirmed: bool,
    pub label: String,
    pub vta: String,
    /// Four digits, on a pending connection only. The application MUST show them to the person: some wallets ask for
    /// them before approving (`spec/interface.md`, "The match number").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_reason: Option<EndedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
    /// Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Entry {
    pub r#ref: String,
    pub category: String,
    pub value: String,
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Directive {
    pub id: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct QueryRequest {
    #[serde(default)]
    pub category: Option<String>,
    pub purpose: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GetEntryRequest {
    pub r#ref: String,
    pub purpose: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct CreateEntryRequest {
    pub category: String,
    pub value: String,
    pub purpose: String,
    pub idempotency_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ReviseEntryRequest {
    pub r#ref: String,
    pub value: String,
    pub purpose: String,
    pub expected_version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct WithdrawEntryRequest {
    pub r#ref: String,
    pub purpose: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ReportSharingRequest {
    pub entry_ref: String,
    pub recipient: String,
    pub purpose: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct QueryResult {
    pub entries: Vec<Entry>,
    pub directives: Vec<Directive>,
    /// True until the connection is confirmed.
    pub display_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct EntryResult {
    pub entry: Entry,
    pub directives: Vec<Directive>,
    pub display_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GrantInfo {
    pub grant_id: String,
    pub access: Access,
    pub expires_at: u64,
    pub directives: Vec<Directive>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum EventType {
    Revoked,
    Expired,
    Renewed,
    Directive,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct HcpEvent {
    pub r#type: EventType,
    pub connection: ConnectionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directive: Option<Directive>,
}

/// An id returned by `on_event`, for `off_event`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Subscription(pub u64);
