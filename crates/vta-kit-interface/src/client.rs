use std::future::Future;

use crate::error::{ErrorCode, HcpError};
use crate::types::*;

/// The SDK interface (`spec/interface.md`). Every operation may fail with an [`HcpError`]. No operation returns, logs,
/// or puts in an error or event an access token.
pub trait HcpClient: Send + Sync {
    fn request_access(&self, request: AccessRequest) -> impl Future<Output = Result<ConnectionInfo, HcpError>> + Send;
    /// Waits at most `timeout_seconds`; returns the connection, still pending if the person has not decided.
    fn wait_for_grant(
        &self,
        connection: &ConnectionId,
        timeout_seconds: Option<u64>,
    ) -> impl Future<Output = Result<ConnectionInfo, HcpError>> + Send;
    fn query(
        &self,
        connection: &ConnectionId,
        request: QueryRequest,
    ) -> impl Future<Output = Result<QueryResult, HcpError>> + Send;
    fn get_entry(
        &self,
        connection: &ConnectionId,
        request: GetEntryRequest,
    ) -> impl Future<Output = Result<EntryResult, HcpError>> + Send;
    fn create_entry(
        &self,
        connection: &ConnectionId,
        request: CreateEntryRequest,
    ) -> impl Future<Output = Result<Entry, HcpError>> + Send;
    fn revise_entry(
        &self,
        connection: &ConnectionId,
        request: ReviseEntryRequest,
    ) -> impl Future<Output = Result<Entry, HcpError>> + Send;
    fn withdraw_entry(
        &self,
        connection: &ConnectionId,
        request: WithdrawEntryRequest,
    ) -> impl Future<Output = Result<(), HcpError>> + Send;
    fn read_grant(&self, connection: &ConnectionId) -> impl Future<Output = Result<GrantInfo, HcpError>> + Send;
    fn relinquish(&self, connection: &ConnectionId) -> impl Future<Output = Result<(), HcpError>> + Send;
    fn report_sharing(
        &self,
        connection: &ConnectionId,
        request: ReportSharingRequest,
    ) -> impl Future<Output = Result<(), HcpError>> + Send;
    /// Subscribe to events. Local.
    fn on_event(&self, handler: Box<dyn Fn(HcpEvent) + Send + Sync>) -> Subscription;
    fn off_event(&self, subscription: Subscription);
    /// Every connection this client holds. Local.
    fn connections(&self) -> Vec<ConnectionInfo>;
    /// The visitor confirms what arrived. Local; sends nothing. Idempotent.
    fn confirm(&self, connection: &ConnectionId) -> Result<ConnectionInfo, HcpError>;
}

/// The person's decision, as the provider side plays it in tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Approve,
    /// A no.
    Decline,
    /// A wrong number or a policy refusal.
    Deny,
}

/// What a contract run needs besides the client: a way to play the provider (the person's VTA and phone).
pub trait ProviderControl {
    fn decide(&self, connection: &ConnectionId, decision: Decision);
    fn revoke(&self, connection: &ConnectionId);
    /// Let the provider's clock pass; expiries fire.
    fn advance(&self, seconds: u64);
    /// The next remote operation fails with this HCP code (consumed once).
    fn fail_next(&self, code: ErrorCode);
    fn set_reachable(&self, reachable: bool);
    /// Queue a directive to arrive with the next query, get or read-own.
    fn add_directive(&self, connection: &ConnectionId, text: &str);
    /// Access tokens the provider has issued. For tests only: a caller never sees them.
    fn issued_tokens(&self) -> Vec<String>;
    /// How many write operations (create, revise, withdraw, report) reached the provider.
    fn writes_received(&self) -> usize;
}
