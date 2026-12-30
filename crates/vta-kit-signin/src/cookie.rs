//! The two cookies the sign-in sets (design note section 3.4): a binding cookie, set when the sign-in page is served,
//! and the session cookie, set at `redeem`.
//!
//! Both are `__Host-`, `Secure`, `HttpOnly` and `SameSite=Lax`, with `Path=/` and no `Domain`: the `__Host-` prefix makes a
//! browser refuse the cookie unless it is `Secure`, has `Path=/` and no `Domain`, so a sibling subdomain cannot set or
//! shadow it. Built with `format!`, no cookie crate.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;

/// The binding cookie: the browser's secret, set with the sign-in page. A `request` must carry it, and the `redeem` that
/// gets a session must carry the same value.
pub const BIND_COOKIE: &str = "__Host-vta_signin";
/// The session cookie, set at `redeem`.
pub const SESSION_COOKIE: &str = "__Host-vta_session";

/// A `Set-Cookie` value: `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`, ending after `max_age_secs` (at least one second).
pub fn set_cookie(name: &str, value: &str, max_age_secs: u64) -> String {
    format!(
        "{name}={value}; Max-Age={}; Path=/; Secure; HttpOnly; SameSite=Lax",
        max_age_secs.max(1)
    )
}

/// A `Set-Cookie` value that removes the cookie.
pub fn clear_cookie(name: &str) -> String {
    format!("{name}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax")
}

/// A fresh binding secret: 128 random bits, unpadded base64url (22 characters).
pub fn new_bind_secret() -> String {
    B64.encode(rand::random::<[u8; 16]>())
}

/// A fresh session id: 256 random bits, unpadded base64url (43 characters).
pub fn new_session_id() -> String {
    B64.encode(rand::random::<[u8; 32]>())
}

/// Whether `value` has the shape of a binding secret. A cookie that does not is treated as absent.
pub fn is_bind_secret(value: &str) -> bool {
    value.len() == 22 && is_b64url(value)
}

/// Whether `value` has the shape of a session id.
pub fn is_session_id(value: &str) -> bool {
    value.len() == 43 && is_b64url(value)
}

fn is_b64url(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cookie_is_host_prefixed_secure_httponly_and_lax() {
        let c = set_cookie(SESSION_COOKIE, "v", 90);
        assert!(c.starts_with("__Host-vta_session=v;"), "{c}");
        for part in ["Max-Age=90", "Path=/", "Secure", "HttpOnly", "SameSite=Lax"] {
            assert!(c.contains(part), "{c}");
        }
        assert!(!c.contains("Domain"), "{c}");
        assert!(set_cookie("n", "v", 0).contains("Max-Age=1"));
    }

    #[test]
    fn ids_have_the_expected_shape_and_differ() {
        let (a, b) = (new_bind_secret(), new_bind_secret());
        assert!(is_bind_secret(&a), "{a}");
        assert_ne!(a, b);
        let s = new_session_id();
        assert!(is_session_id(&s), "{s}");
        assert!(!is_bind_secret(&s));
    }
}
