//! `fake-vta`: a fake VTA for tests and the Python example. Prints its address and DID as one JSON line, then serves
//! until it is stopped. Loopback only.

use std::sync::Arc;

use vta_kit_connect_service::fake::server::start;
use vta_kit_connect_service::fake::vta::FakeVta;

#[tokio::main]
async fn main() {
    let listen = std::env::args().nth(1).unwrap_or_else(|| "127.0.0.1:0".into());
    let vta = Arc::new(FakeVta::new());
    let (addr, task) = start(vta.clone(), listen.parse().expect("a socket address"))
        .await
        .expect("the fake VTA starts");
    println!(
        "{}",
        serde_json::json!({ "url": format!("http://{addr}"), "did": vta.did })
    );
    let _ = task.await;
}
