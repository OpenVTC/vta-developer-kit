//! The least HTTP/1.1 client the fake needs, over loopback: one request, `Connection: close`.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn request_text(method: &str, host: &str, path: &str, body: Option<&Value>, extra: &[(&str, &str)]) -> String {
    let body = body.map(Value::to_string).unwrap_or_default();
    let mut text = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if !body.is_empty() {
        text.push_str("Content-Type: application/json\r\n");
    }
    for (k, v) in extra {
        text.push_str(&format!("{k}: {v}\r\n"));
    }
    text.push_str("\r\n");
    text.push_str(&body);
    text
}

fn split(url: &str) -> (String, String) {
    let rest = url.strip_prefix("http://").unwrap_or(url);
    match rest.split_once('/') {
        Some((h, p)) => (h.to_owned(), format!("/{p}")),
        None => (rest.to_owned(), "/".to_owned()),
    }
}

fn parse(raw: &[u8]) -> Result<(u16, Value), String> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("no response")?;
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or("no status")?;
    let value = if body.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(body).map_err(|e| e.to_string())?
    };
    Ok((status, value))
}

/// POST `body` to `url` (blocking) and answer the status and the JSON body.
pub fn post_json(url: &str, body: &Value) -> Result<(u16, Value), String> {
    send_blocking("POST", url, Some(body), &[], 60)
}

/// GET `url` (blocking).
pub fn get_json(url: &str) -> Result<(u16, Value), String> {
    send_blocking("GET", url, None, &[], 60)
}

/// A blocking call with extra headers and a read timeout in seconds. For tests.
pub fn send_blocking(
    method: &str,
    url: &str,
    body: Option<&Value>,
    extra: &[(&str, &str)],
    read_secs: u64,
) -> Result<(u16, Value), String> {
    let (host, path) = split(url);
    let mut stream = TcpStream::connect(&host).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(read_secs)))
        .map_err(|e| e.to_string())?;
    stream
        .write_all(request_text(method, &host, &path, body, extra).as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    parse(&raw)
}

/// The same, on tokio.
pub async fn send_async(method: &str, url: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    let (host, path) = split(url);
    let mut stream = tokio::net::TcpStream::connect(&host).await.map_err(|e| e.to_string())?;
    stream
        .write_all(request_text(method, &host, &path, body, &[]).as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.map_err(|e| e.to_string())?;
    parse(&raw)
}
