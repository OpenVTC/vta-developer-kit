//! The connect service (design note section 3.6): the kit's HCP interface as JSON on loopback, one
//! `POST /v1/<operation>` each, for a language with no native library.
//!
//! The service holds what the interface says a handle stands for: the client identities, the grant handles and the
//! access tokens. A caller gets a handle, never a token. A person's keys stay in their VTA. **Proof stops at the
//! service**: the application trusts what the service says (see the README).
//!
//! Nothing in the kit's native code depends on this crate; it depends on the Rust library `vta-hcp-client` and on the
//! kit's Rust interface crate.

pub mod api;
pub mod clock;
pub mod config;
pub mod connector;
#[cfg(feature = "fake-vta")]
pub mod fake;
pub mod time;

pub use api::{ServerHandle, serve};
pub use config::{ConfigError, ServiceConfig, check_listen};
pub use connector::{Connector, WireFactory};
