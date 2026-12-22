//! The sign-in page and the browser half's assets (design note section 3.4).
//!
//! The page has no inline script and no inline style, so its policy needs no `unsafe-inline`. The script is the browser
//! half: it makes the throwaway key, signs `request` and `redeem`, shows the code and the number, and asks the person to
//! confirm the identity that signed in.

use axum::http::{HeaderName, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use vti_oob_server::{MAX_LINK_BYTES_LEVEL_M, OobRequest, OobState, trigger_link};

use crate::host::OnlyAudience;

/// The script of the browser half.
pub const SCRIPT: &str = include_str!("../web/signin.js");
/// The page's stylesheet.
pub const STYLE: &str = include_str!("../web/signin.css");
/// The page template.
pub const TEMPLATE: &str = include_str!("../web/signin.html");

/// The policy every page and asset sends: nothing but the page's own origin, no framing, no `<base>`, forms only to
/// ourselves.
pub const PAGE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/// Where the page's pieces are served.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct Paths {
    /// Where the page itself is.
    pub page: String,
    /// The folder of the script and stylesheet.
    pub assets: String,
    /// The trust-task door.
    pub door: String,
    /// Who is signed in (`GET`).
    pub me: String,
    /// End the session (`POST`).
    pub logout: String,
    /// The QR image folder: `<qr><request id>`.
    pub qr: String,
    /// Where the browser goes once the person has confirmed.
    pub after: String,
}

impl Default for Paths {
    fn default() -> Self {
        Self {
            page: "/signin".into(),
            assets: "/signin".into(),
            door: "/v1/trust-tasks".into(),
            me: "/signin/me".into(),
            logout: "/signin/logout".into(),
            qr: "/signin/qr/".into(),
            after: "/".into(),
        }
    }
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// The page's HTML for a service named `service_name` with DID `service_did`, showing a trigger link on `link_host`.
pub fn page_html(service_name: &str, service_did: &str, link_host: &str, paths: &Paths) -> String {
    TEMPLATE
        .replace("{{service_name}}", &escape(service_name))
        .replace("{{service_did}}", &escape(service_did))
        .replace("{{link_host}}", &escape(link_host))
        .replace("{{assets}}", &escape(&paths.assets))
        .replace("{{door}}", &escape(&paths.door))
        .replace("{{me}}", &escape(&paths.me))
        .replace("{{logout}}", &escape(&paths.logout))
        .replace("{{qr}}", &escape(&paths.qr))
        .replace("{{after}}", &escape(&paths.after))
}

/// Add the headers every page and asset carries.
pub fn page_headers(response: &mut Response) {
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_CSP));
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
}

/// The page as a response, `Cache-Control: no-store`.
pub fn page_response(html: String) -> Response {
    let mut response = ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response();
    page_headers(&mut response);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// A script or stylesheet as a response.
pub fn asset_response(content_type: &'static str, body: &'static str) -> Response {
    let mut response = ([(header::CONTENT_TYPE, content_type)], body).into_response();
    page_headers(&mut response);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

/// A request id is 22 base64url characters; anything else is not one we hold.
pub fn is_request_id(id: &str) -> bool {
    id.len() == 22 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The trigger link for `request`, or `None` when the request is no longer waiting for a wallet.
pub fn link_for(link_host: &str, service_did: &str, request: &OobRequest<OnlyAudience>, now: u64) -> Option<String> {
    (request.effective_state(now) == OobState::Pending)
        .then(|| trigger_link(link_host, service_did, &request.request_id, request.claim_deadline))
}

/// Render `link` as a standalone SVG QR code.
///
/// # Errors
///
/// A link over [`MAX_LINK_BYTES_LEVEL_M`] bytes (VTI-LNK-081), or one the encoder refuses.
pub fn qr_svg(link: &str) -> Result<String, String> {
    use qrcode::render::svg;
    use qrcode::{EcLevel, QrCode};
    if link.len() > MAX_LINK_BYTES_LEVEL_M {
        return Err(format!(
            "the sign-in link is {} bytes, over the {MAX_LINK_BYTES_LEVEL_M} a QR code carries",
            link.len()
        ));
    }
    let code = QrCode::with_error_correction_level(link.as_bytes(), EcLevel::M)
        .map_err(|e| format!("the sign-in link does not fit a QR code: {e}"))?;
    Ok(code
        .render::<svg::Color>()
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .quiet_zone(true)
        .build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_fills_every_placeholder_and_escapes_the_name() {
        let html = page_html("A <b>&", "did:web:x", "link.example", &Paths::default());
        assert!(!html.contains("{{"), "{html}");
        assert!(html.contains("A &lt;b&gt;&amp;"));
        assert!(html.contains("data-door=\"/v1/trust-tasks\""));
    }

    #[test]
    fn a_link_renders_as_a_standalone_svg_and_an_oversized_one_is_refused() {
        let link = trigger_link(
            "link.trustoverip.org",
            "did:webvh:QmSCID:signin.example.org",
            "AAAAAAAAAAAAAAAAAAAAAA",
            1_760_000_000,
        );
        assert!(qr_svg(&link).unwrap().contains("</svg>"));
        assert!(qr_svg(&"x".repeat(MAX_LINK_BYTES_LEVEL_M + 1)).is_err());
    }

    #[test]
    fn the_page_has_no_inline_script_or_style() {
        let html = page_html("n", "d", "l", &Paths::default());
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<style"));
        assert!(!html.contains(" style="));
    }
}
