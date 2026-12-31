//! What the service is configured with, and the checks on it that refuse to start a service that is not safe.

use std::net::SocketAddr;
use std::path::PathBuf;

/// The secret must be at least this long, so a guessed one is not a way in.
pub const MIN_SECRET_LEN: usize = 24;

/// Why the service refuses to start.
#[derive(Debug, PartialEq, Eq)]
pub enum ConfigError {
    /// The address is not loopback. The service serves loopback only.
    NotLoopback(SocketAddr),
    /// No secret, or one that is too short to be one.
    WeakSecret,
    /// The application has no name.
    NoAppName,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotLoopback(a) => write!(
                f,
                "{a} is not a loopback address; the connect service serves loopback only"
            ),
            Self::WeakSecret => write!(
                f,
                "the caller secret is missing or shorter than {MIN_SECRET_LEN} characters"
            ),
            Self::NoAppName => write!(f, "the application name is empty"),
        }
    }
}

impl std::error::Error for ConfigError {}

/// Refuse a listen address that is not loopback (`127.0.0.0/8` or `::1`). The same rule `--listen` has in
/// `vti-mcp-common`: an unspecified address (`0.0.0.0`) is not loopback.
pub fn check_listen(addr: SocketAddr) -> Result<SocketAddr, ConfigError> {
    if addr.ip().is_loopback() {
        Ok(addr)
    } else {
        Err(ConfigError::NotLoopback(addr))
    }
}

/// The service's configuration.
#[derive(Clone)]
pub struct ServiceConfig {
    /// The application's name: what a connection's label shows, whatever a caller sends.
    pub app_name: String,
    /// Where it listens. Loopback only.
    pub listen: SocketAddr,
    /// The secret every caller presents as a bearer token.
    pub secret: String,
    /// Where the client identities and kept grants live (sealed on disk).
    pub state_dir: PathBuf,
    /// How long a request may wait undecided before it reads as expired.
    pub hold_seconds: u64,
    /// How much longer than that a request for a grant to keep may stay pending: the VTA holds an approved one until
    /// its election window closes. A VTA's window is 1 to 60 minutes; the default, the longest, lets its answer end it.
    pub election_window_seconds: u64,
}

impl std::fmt::Debug for ServiceConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServiceConfig")
            .field("app_name", &self.app_name)
            .field("listen", &self.listen)
            .field("secret", &"<redacted>")
            .field("state_dir", &self.state_dir)
            .field("hold_seconds", &self.hold_seconds)
            .field("election_window_seconds", &self.election_window_seconds)
            .finish()
    }
}

impl ServiceConfig {
    /// A configuration with the default hold (300 seconds).
    pub fn new(
        app_name: impl Into<String>,
        listen: SocketAddr,
        secret: impl Into<String>,
        state_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            app_name: app_name.into(),
            listen,
            secret: secret.into(),
            state_dir: state_dir.into(),
            hold_seconds: 300,
            election_window_seconds: 3600,
        }
    }

    /// Refuse a configuration the service must not run with.
    pub fn validate(&self) -> Result<(), ConfigError> {
        check_listen(self.listen)?;
        if self.secret.trim().len() < MIN_SECRET_LEN || self.secret.trim() != self.secret {
            return Err(ConfigError::WeakSecret);
        }
        if self.app_name.trim().is_empty() {
            return Err(ConfigError::NoAppName);
        }
        Ok(())
    }
}

/// The seal key for the state directory: read from `seal.key` there, or made (32 random bytes, hex, mode 0600) when
/// the directory has none. It seals the client identities and the kept grants on disk.
pub fn seal_key(state_dir: &std::path::Path) -> std::io::Result<[u8; 32]> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    std::fs::create_dir_all(state_dir)?;
    let path = state_dir.join("seal.key");
    let read = |text: &str| -> Option<[u8; 32]> { hex::decode(text.trim()).ok()?.try_into().ok() };
    if let Ok(text) = std::fs::read_to_string(&path) {
        return read(&text).ok_or_else(|| std::io::Error::other("seal.key is not 32 bytes of hex"));
    }
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|_| std::io::Error::other("no random bytes"))?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(hex::encode(key).as_bytes())?;
    Ok(key)
}
