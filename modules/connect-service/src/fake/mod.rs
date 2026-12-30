//! A local fake VTA for tests and the Python example (feature `fake-vta`). It plays the provider side of the HCP Trust
//! Tasks the client sends: a hold, a grant with a token it keeps only a digest of, scope checks, idempotent create,
//! versions, withdrawal, directives and signed revocation notices. It is not a reference provider, and it checks no
//! proof on what it is sent.
//!
//! It runs as its own process (`fake-vta`) so that the service can be restarted while the VTA stays: [`server`] is its
//! HTTP face (the wire the service reads, and a control the test drives), [`HttpWire`] is the service's end of that
//! wire, and [`RemoteClock`] reads the VTA's clock, which a test moves.

pub mod http;
pub mod server;
pub mod vta;
mod wire;

pub use http::{get_json, post_json, send_blocking};
pub use wire::{HttpWire, RemoteClock, http_wires};
