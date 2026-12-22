//! The service's end of the fake VTA: a wire over HTTP, and a clock the fake keeps.

use std::sync::Arc;

use serde_json::Value;
use vta_hcp_client::HcpWire;
use vta_hcp_client::vta_sdk::error::VtaError;

use super::http::{get_json, send_async};
use crate::clock::Clock;
use crate::connector::WireFactory;

/// The documents of one client, exchanged with the fake VTA at `base` (`http://127.0.0.1:port`).
pub struct HttpWire {
    base: String,
}

impl HttpWire {
    /// A wire to the fake VTA at `base`.
    pub fn new(base: &str) -> Self {
        Self {
            base: base.trim_end_matches('/').to_owned(),
        }
    }
}

fn down(why: impl std::fmt::Display) -> VtaError {
    VtaError::DidcommTransport(format!("the fake VTA is not reachable: {why}"))
}

#[async_trait::async_trait]
impl HcpWire for HttpWire {
    async fn exchange(&self, document: Value) -> Result<Value, VtaError> {
        let (status, body) = send_async("POST", &format!("{}/wire/exchange", self.base), Some(&document))
            .await
            .map_err(down)?;
        if status == 200 {
            Ok(body)
        } else {
            Err(down(format!("status {status}")))
        }
    }

    async fn send(&self, document: Value) -> Result<(), VtaError> {
        let (status, _) = send_async("POST", &format!("{}/wire/send", self.base), Some(&document))
            .await
            .map_err(down)?;
        if status == 200 {
            Ok(())
        } else {
            Err(down(format!("status {status}")))
        }
    }

    async fn next_inbound(&self, timeout_secs: u64) -> Result<Option<Value>, VtaError> {
        // A short wait, so a stopped client is not held up by a long poll.
        let secs = timeout_secs.clamp(1, 2);
        let (status, body) = send_async("GET", &format!("{}/wire/inbound?wait={secs}", self.base), None)
            .await
            .map_err(down)?;
        match status {
            200 => Ok(body.get("document").filter(|d| !d.is_null()).cloned()),
            _ => {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                Ok(None)
            }
        }
    }

    fn transport(&self) -> &'static str {
        "fake"
    }
}

/// A factory of wires to the fake VTA at `base`, for every VTA the service is asked about.
pub fn http_wires(base: &str) -> WireFactory {
    let base = base.to_owned();
    Arc::new(move |_vta| Some(Arc::new(HttpWire::new(&base)) as Arc<dyn HcpWire>))
}

/// The fake VTA's clock: real time and what a test has advanced it by.
pub struct RemoteClock {
    base: String,
}

impl RemoteClock {
    /// A clock read from the fake VTA at `base`.
    pub fn new(base: &str) -> Self {
        Self {
            base: base.trim_end_matches('/').to_owned(),
        }
    }
}

impl Clock for RemoteClock {
    fn now_ms(&self) -> u64 {
        // A blocking read of a loopback answer, only in the test build.
        match get_json(&format!("{}/clock", self.base)) {
            Ok((200, v)) => v["nowMs"].as_u64().unwrap_or_default(),
            _ => crate::clock::SystemClock.now_ms(),
        }
    }
}
