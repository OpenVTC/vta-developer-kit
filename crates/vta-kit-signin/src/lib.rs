//! Rust sign-in for a service (design note section 3.4, plan step 7).
//!
//! The service is an `auth/oob` host: a `did:webvh` whose document lists `TrustTaskHTTPS` and `SignInPortal`
//! ([`did_document`]). A person scans a code with their wallet and approves; the service receives the persona DID that
//! approved, once. There are two halves:
//!
//! - the **server half**: [`OobHost`] over `vti-oob-server`, with a pluggable [`SigninStore`], a [`Policy`] and the
//!   service's keys ([`Crypto`]), and [`door::router`], which serves the trust-task endpoint and the page;
//! - the **browser half**: `web/signin.js` and the page that loads it ([`page`]), a small script with no dependencies that
//!   makes the throwaway key, signs `request` and `redeem`, shows the code and the number, and asks the person to confirm
//!   who signed in.
//!
//! **Binding rule.** The page sets a `__Host-` binding cookie. The server binds each `request` to the browser that sent
//! it, and issues a session only to a `redeem` from the same browser, so a sign-in started in one browser cannot set a
//! session in another ([`binding`]). The session id is fresh at `redeem`; an id the browser brought is never reused.

pub mod binding;
pub mod cookie;
#[cfg(feature = "vta-crypto")]
pub mod crypto;
pub mod did_doc;
pub mod door;
pub mod host;
pub mod page;
pub mod store;

#[cfg(feature = "vta-crypto")]
pub use crypto::VtaCrypto;
pub use did_doc::did_document;
pub use host::{AllowAll, Crypto, NOT_ADMITTED, OnlyAudience, OobHost, Policy, Settings};
pub use store::{MemoryStore, SessionRecord, SigninStore};
