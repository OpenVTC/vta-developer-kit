//! `vta-kit-connect`: run the connect service. See the README.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use vta_kit_connect_service::clock::SystemClock;
use vta_kit_connect_service::config::{ServiceConfig, seal_key};
use vta_kit_connect_service::{Connector, serve};

const USAGE: &str = "usage: vta-kit-connect --app-name NAME --state-dir DIR [--listen 127.0.0.1:7878] \
[--secret-file FILE | env VTA_KIT_CONNECT_SECRET] [--hold-seconds 300]";

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&args).await {
        eprintln!("vta-kit-connect: {e}\n{USAGE}");
        std::process::exit(2);
    }
}

/// Resolves on Ctrl-C (SIGINT) or, on Unix, SIGTERM: what `docker stop` and a service manager send. A process that is
/// PID 1 in a container ignores a SIGTERM it has no handler for, and is killed without closing its sessions.
#[cfg(unix)]
fn stop_requested() -> std::io::Result<impl std::future::Future<Output = std::io::Result<()>>> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
        Ok(())
    })
}

#[cfg(not(unix))]
fn stop_requested() -> std::io::Result<impl std::future::Future<Output = std::io::Result<()>>> {
    Ok(tokio::signal::ctrl_c())
}

async fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let secret = match arg(args, "--secret-file") {
        Some(path) => std::fs::read_to_string(path)?.trim().to_owned(),
        None => std::env::var("VTA_KIT_CONNECT_SECRET").unwrap_or_default(),
    };
    let listen: SocketAddr = arg(args, "--listen")
        .unwrap_or_else(|| "127.0.0.1:7878".into())
        .parse()?;
    let state_dir = PathBuf::from(arg(args, "--state-dir").ok_or("--state-dir is required")?);
    let mut config = ServiceConfig::new(
        arg(args, "--app-name").ok_or("--app-name is required")?,
        listen,
        secret,
        &state_dir,
    );
    if let Some(h) = arg(args, "--hold-seconds") {
        config.hold_seconds = h.parse()?;
    }
    if let Some(w) = arg(args, "--election-window-seconds") {
        config.election_window_seconds = w.parse()?;
    }
    config.validate()?;
    let records = Connector::records(state_dir.clone(), seal_key(&state_dir)?);

    #[cfg(feature = "fake-vta")]
    let (clock, wires): (Arc<dyn vta_kit_connect_service::clock::Clock>, _) = match arg(args, "--fake-vta") {
        Some(url) => {
            let clock = Arc::new(vta_kit_connect_service::fake::RemoteClock::new(&url));
            (clock, Some(vta_kit_connect_service::fake::http_wires(&url)))
        }
        None => (Arc::new(SystemClock), None),
    };
    #[cfg(not(feature = "fake-vta"))]
    let clock: Arc<dyn vta_kit_connect_service::clock::Clock> = Arc::new(SystemClock);

    let connector = Connector::new(
        config.app_name.clone(),
        config.hold_seconds,
        config.election_window_seconds,
        clock,
        records,
    );
    #[cfg(feature = "fake-vta")]
    let connector = match wires {
        Some(w) => connector.with_wires(w),
        None => connector,
    };
    connector.restore().await;
    let handle = serve(&config, connector).await?;
    // Installed before the service says it listens: from then on a stop request is never missed.
    let stop = stop_requested()?;
    println!("listening on {}", handle.addr);
    stop.await?;
    handle.stop().await;
    Ok(())
}
