//! The SDK interface for native HCP (`spec/interface.md`), the Rust binding.
//!
//! Named after HCP's operations, not after REST. A connection is an opaque [`ConnectionId`]; no operation returns,
//! logs, or puts in an error or event an access token. A new connection is unconfirmed: until
//! [`HcpClient::confirm`], reads are for display only and writes fail with [`ErrorCode::NotConnected`].
//!
//! With the `fake` feature (on by default) the crate also holds [`fake::FakeHcp`], an in-memory client and provider,
//! and [`contract`], the runner for the language-neutral cases in `spec/contract/cases.json`.

pub mod client;
pub mod error;
pub mod links;
pub mod types;

#[cfg(feature = "fake")]
pub mod contract;
#[cfg(feature = "fake")]
pub mod fake;

pub use client::{HcpClient, ProviderControl};
pub use error::{ErrorCode, HcpError, Reason};
pub use types::*;
