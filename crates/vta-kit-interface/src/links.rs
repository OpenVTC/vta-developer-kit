//! Link and number helpers, compatible with Keyring's conventions (`spec/vectors/`). They are not part of the
//! interface: the match number in particular is Keyring's convention, computed from what the code carries, and is not
//! to be made a requirement (design note §3.3).

use sha2::{Digest, Sha256};

const PREFIX: &str = "https://link.trustoverip.org/t#";
/// The longest link read, in UTF-8 bytes (VTI-LNK-081), inclusive.
pub const HCP_LINK_MAX_BYTES: usize = 251;
const CONNECT_TYPES: [&str; 2] = [
    "/vti/flow/hcp-connect/0.1",
    "https://link.trustoverip.org/vti/flow/hcp-connect/0.1",
];
const ASK_TYPES: [&str; 2] = [
    "/vti/flow/vta-ask/0.1",
    "https://link.trustoverip.org/vti/flow/vta-ask/0.1",
];
/// Keyring's "which VTA?" code limits.
pub const VTA_ASK_MAX_LIFETIME_SECONDS: u64 = 600;
pub const VTA_ASK_MAX_LINK_CHARS: usize = 1000;
const SKEW_SECONDS: u64 = 60;
const B64URL: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE58: &str = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// The four-digit match number: the first 4 bytes of `SHA-256(UTF-8(thread_id) || 0x00 || UTF-8(client_vid))` as an
/// unsigned big-endian integer, modulo 10000, with leading zeros. `thread_id` is the full `urn:uuid:...`.
pub fn match_number(thread_id: &str, client_vid: &str) -> String {
    let mut h = Sha256::new();
    h.update(thread_id.as_bytes());
    h.update([0u8]);
    h.update(client_vid.as_bytes());
    let d = h.finalize();
    format!("{:04}", u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 10000)
}

/// Whether `typed` is exactly four ASCII digits and the match number.
pub fn number_matches(typed: &str, thread_id: &str, client_vid: &str) -> bool {
    typed.len() == 4 && typed.bytes().all(|b| b.is_ascii_digit()) && typed == match_number(thread_id, client_vid)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectLink {
    pub client_vid: String,
    pub uuid: String,
    pub thread_id: String,
}

/// JavaScript's `decodeURIComponent`: `%XX` sequences must be valid UTF-8, anything else passes through.
fn decode_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(
                u8::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|c| c.is_ascii_hexdigit()))?,
            );
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Split a fragment into (name, value) pairs; `None` when a part has no `=` or a value that does not decode.
fn pairs(fragment: &str) -> Option<Vec<(String, String)>> {
    fragment
        .split('&')
        .map(|part| {
            let (name, value) = part.split_once('=')?;
            Some((name.to_owned(), decode_component(value)?))
        })
        .collect()
}

fn is_ed25519_did_key(s: &str) -> bool {
    s.strip_prefix("did:key:z6Mk")
        .is_some_and(|rest| rest.len() == 44 && rest.chars().all(|c| BASE58.contains(c)))
}

fn is_uuid_v4(s: &str) -> bool {
    let p: Vec<&str> = s.split('-').collect();
    let lens = [8, 4, 4, 4, 12];
    p.len() == 5
        && p.iter()
            .zip(lens)
            .all(|(x, n)| x.len() == n && x.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
        && p[2].starts_with('4')
        && p[3].starts_with(['8', '9', 'a', 'b'])
}

/// Read an HCP connect link (`_from`, `_id`, `_type`, each once, in the fragment; other `_...` parts skipped, their
/// bytes counted; at most 251 bytes). `None` when it is not one.
pub fn read_connect_link(text: &str) -> Option<ConnectLink> {
    if text.len() > HCP_LINK_MAX_BYTES {
        return None;
    }
    let all = pairs(text.strip_prefix(PREFIX)?)?;
    let (mut from, mut id, mut ty) = (None, None, None);
    for (name, value) in all {
        let slot = match name.as_str() {
            "_from" => &mut from,
            "_id" => &mut id,
            "_type" => &mut ty,
            n if n.starts_with('_') => continue,
            _ => return None,
        };
        if slot.replace(value).is_some() {
            return None;
        }
    }
    let (client_vid, uuid, ty) = (from?, id?, ty?);
    if !is_ed25519_did_key(&client_vid) || !is_uuid_v4(&uuid) || !CONNECT_TYPES.contains(&ty.as_str()) {
        return None;
    }
    let thread_id = format!("urn:uuid:{uuid}");
    Some(ConnectLink {
        client_vid,
        uuid,
        thread_id,
    })
}

/// The link in the relative `_type` form. `None` for a value the reader would refuse.
pub fn write_connect_link(client_vid: &str, uuid: &str) -> Option<String> {
    (is_ed25519_did_key(client_vid) && is_uuid_v4(uuid))
        .then(|| format!("{PREFIX}_from={client_vid}&_id={uuid}&_type={}", CONNECT_TYPES[0]))
}

/// What a connect link says of whoever shows it: `_c=site` once, and `_label` once and not empty.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConnectClaims {
    pub site: bool,
    pub label: Option<String>,
}

pub fn read_connect_link_claims(text: &str) -> Option<ConnectClaims> {
    read_connect_link(text)?;
    let all = pairs(text.strip_prefix(PREFIX)?)?;
    let of = |n: &str| {
        all.iter()
            .filter(|(k, _)| k == n)
            .map(|(_, v)| v.clone())
            .collect::<Vec<_>>()
    };
    let (c, label) = (of("_c"), of("_label"));
    Some(ConnectClaims {
        site: c.len() == 1 && c[0] == "site",
        label: (label.len() == 1 && !label[0].is_empty()).then(|| label[0].clone()),
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct VtaAskLink {
    /// The site's `did:peer`.
    pub from: String,
    pub id: String,
    /// Unix seconds.
    pub exp: u64,
    pub label: Option<String>,
    pub site: bool,
    /// The grant client's `did:key` when the code also names the agent to connect.
    pub agent: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum VtaAskRefusal {
    NotACode,
    Expired,
    TooFar,
    Invalid,
}

impl VtaAskRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            VtaAskRefusal::NotACode => "not-a-code",
            VtaAskRefusal::Expired => "expired",
            VtaAskRefusal::TooFar => "too-far",
            VtaAskRefusal::Invalid => "invalid",
        }
    }
}

/// A handle is 16 to 32 bytes as canonical unpadded base64url: one spelling per handle.
fn id_is_valid(id: &str) -> bool {
    if !(22..=43).contains(&id.len()) || !id.chars().all(|c| B64URL.contains(c)) {
        return false;
    }
    let last = B64URL.find(id.chars().last().unwrap_or('A')).unwrap_or(0);
    match id.len() % 4 {
        1 => false,
        2 => last & 0b1111 == 0,
        3 => last & 0b11 == 0,
        _ => true,
    }
}

fn is_did_peer(s: &str) -> bool {
    s.strip_prefix("did:peer:").is_some_and(|r| {
        r.starts_with(|c: char| c.is_ascii_digit())
            && r.chars().all(|c| c.is_ascii_alphanumeric() || "._:%=-".contains(c))
    })
}

/// Read a "which VTA?" code at `now` (Unix seconds): a `did:peer` sender, a one-time id, an expiry of at most 10
/// minutes ahead (60 seconds of clock skew allowed), the site's name, and optionally `_c=site` and `_agent`.
pub fn read_vta_ask_link(text: &str, now: u64) -> Result<VtaAskLink, VtaAskRefusal> {
    use VtaAskRefusal::*;
    if text.chars().count() > VTA_ASK_MAX_LINK_CHARS {
        return Err(NotACode);
    }
    let fragment = text.strip_prefix(PREFIX).ok_or(NotACode)?;
    let all = pairs(fragment).ok_or(Invalid)?;
    // `Ok(None)`: absent; `Err`: named twice.
    let once = |n: &str| -> Result<Option<String>, VtaAskRefusal> {
        let hits: Vec<&String> = all.iter().filter(|(k, _)| k == n).map(|(_, v)| v).collect();
        match hits.len() {
            0 => Ok(None),
            1 => Ok(Some(hits[0].clone())),
            _ => Err(Invalid),
        }
    };
    let ty = once("_type").ok().flatten();
    if !ty.is_some_and(|t| ASK_TYPES.contains(&t.as_str())) {
        return Err(NotACode);
    }
    let from = once("_from")?.filter(|f| is_did_peer(f)).ok_or(Invalid)?;
    let id = once("_id")?.filter(|i| id_is_valid(i)).ok_or(Invalid)?;
    let exp_text = once("_exp")?.ok_or(Invalid)?;
    let valid_exp = exp_text == "0"
        || (!exp_text.starts_with('0') && exp_text.len() <= 16 && exp_text.bytes().all(|b| b.is_ascii_digit()));
    if !valid_exp {
        return Err(Invalid);
    }
    let label = once("_label")?;
    let c = once("_c")?;
    let agent = once("_agent")?;
    let exp: u64 = exp_text.parse().map_err(|_| Invalid)?;
    if exp + SKEW_SECONDS <= now {
        return Err(Expired);
    }
    if exp.saturating_sub(SKEW_SECONDS) > now + VTA_ASK_MAX_LIFETIME_SECONDS {
        return Err(TooFar);
    }
    Ok(VtaAskLink {
        from,
        id,
        exp,
        label: label.filter(|l| !l.is_empty()),
        site: c.as_deref() == Some("site"),
        agent: agent.filter(|a| is_ed25519_did_key(a)),
    })
}
