//! The service's DID document: what a wallet reads to find the sign-in (design note section 3.4, VTI-LNK-102).
//!
//! A service is a `did:webvh` whose document lists a `TrustTaskHTTPS` base and a `SignInPortal`. [`did_document`] builds the
//! document body for the service's own key; publishing it (and the `did:webvh` log around it) is the caller's.

use serde_json::{Value, json};
use url::Url;

/// The path of the trust-task base, off the service's origin. The wallet posts to `<base>/trust-tasks`.
pub const TRUST_TASK_BASE_PATH: &str = "/v1";
/// The path of the sign-in page, off the service's origin.
pub const PORTAL_PATH: &str = "/signin";

/// The service document for `did`, served at `public_url`, with its key `public_key_multibase` (a `z6Mk...` Ed25519
/// multikey) as `<did>#key-0`, listed for `authentication` and `assertionMethod`.
///
/// # Errors
///
/// A description when `public_url` is not an `https` origin (the portal must be `https`; the wallet will not use a
/// `SignInPortal` that is not), or `did` is not a DID.
pub fn did_document(did: &str, public_url: &str, public_key_multibase: &str) -> Result<Value, String> {
    if !did.starts_with("did:") {
        return Err(format!("not a DID: {did}"));
    }
    let url = Url::parse(public_url).map_err(|e| format!("bad public URL: {e}"))?;
    if url.scheme() != "https" {
        return Err("the sign-in portal must be an https URL".into());
    }
    let origin = url.origin().ascii_serialization();
    let key = format!("{did}#key-0");
    Ok(json!({
        "@context": [
            "https://www.w3.org/ns/did/v1",
            "https://w3id.org/security/multikey/v1"
        ],
        "id": did,
        "verificationMethod": [{
            "id": key,
            "type": "Multikey",
            "controller": did,
            "publicKeyMultibase": public_key_multibase,
        }],
        "authentication": [key],
        "assertionMethod": [key],
        "service": [
            {
                "id": format!("{did}#trust-tasks"),
                "type": "TrustTaskHTTPS",
                "serviceEndpoint": format!("{origin}{TRUST_TASK_BASE_PATH}"),
            },
            {
                "id": format!("{did}#sign-in-portal"),
                "type": "SignInPortal",
                "serviceEndpoint": format!("{origin}{PORTAL_PATH}"),
            }
        ],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DID: &str = "did:webvh:QmSCID:signin.example.org";

    #[test]
    fn the_document_lists_the_two_services_on_one_origin() {
        let doc = did_document(DID, "https://signin.example.org/ignored/path", "z6MkKey").unwrap();
        let services = doc["service"].as_array().unwrap();
        let by = |t: &str| services.iter().find(|s| s["type"] == t).unwrap();
        assert_eq!(by("TrustTaskHTTPS")["serviceEndpoint"], "https://signin.example.org/v1");
        assert_eq!(
            by("SignInPortal")["serviceEndpoint"],
            "https://signin.example.org/signin"
        );
        assert_eq!(by("SignInPortal")["id"], format!("{DID}#sign-in-portal"));
        assert_eq!(doc["authentication"][0], format!("{DID}#key-0"));
        assert_eq!(doc["assertionMethod"][0], format!("{DID}#key-0"));
    }

    #[test]
    fn a_portal_that_is_not_https_is_refused() {
        assert!(did_document(DID, "http://signin.example.org", "z6MkKey").is_err());
        assert!(did_document("nope", "https://signin.example.org", "z6MkKey").is_err());
    }
}
