use futures_util::StreamExt;
use regex::Regex;
use reqwest::{redirect, Client};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{ipc::Response, AppHandle};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_MEDIA_BYTES: usize = 50 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;

const ARCA_PAGE_MIN_INTERVAL_MS: u64 = 800;
const ARCA_RATE_LIMIT_COOLDOWN_MS: u64 = 30_000;
const LOCAL_HTTP_MAX_BODY_BYTES: usize = 512 * 1024;
const LOCAL_HTTP_MAX_CONNECTIONS: usize = 32;
const ARCA_RATE_LIMIT_MESSAGE: &str =
    "아카라이브 요청이 일시적으로 제한되었습니다. 잠시 후 다시 시도해주세요.";
const ARCA_LOGIN_REQUIRED_MESSAGE: &str =
    "아카라이브 로그인이 필요합니다. 설정에서 다시 로그인해주세요.";
pub(crate) const ARCA_PACK_CALLBACK_PATH: &str = "/__dc_pack__";
pub(crate) const MAX_SCRAPE_ITEMS: usize = 1000;
const MAX_TITLE_CHARS: usize = 200;
const MAX_PAGE_HTML_BYTES: usize = 5 * 1024 * 1024;
const MAX_API_JSON_BYTES: usize = 1024 * 1024;
const ARCA_API_SKIP_MS: u64 = 10 * 60 * 1000;
const ARCA_API_ERROR_SKIP_MS: u64 = 60 * 1000;
const ARCA_PACK_EMPTY_MESSAGE: &str = "아카라이브에서 콘 목록을 불러오지 못했습니다.";
const ARCA_PAGE_TOO_LARGE_MESSAGE: &str = "아카라이브 페이지가 너무 큽니다.";
const ARCA_LOGIN_HINT_MESSAGE: &str =
    "아카라이브 로그인이 필요할 수 있습니다. 설정에서 다시 로그인해주세요.";
const ARCA_BUSY_MESSAGE: &str =
    "아카라이브 요청이 대기 중입니다. 잠시 후 다시 시도해주세요.";
const ARCA_PAGE_REQUEST_FAILED_MESSAGE: &str = "아카라이브 페이지 요청에 실패했습니다.";
const ARCA_PAGE_READ_FAILED_MESSAGE: &str = "아카라이브 페이지를 읽지 못했습니다.";
const LOCAL_HTTP_MAX_HEAD_BYTES: usize = 64 * 1024;

static HTTP_CLIENT: OnceLock<Client> = OnceLock::new();
static ARCA_PACK_FETCH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static ARCA_API_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static ARCA_PAGE_THROTTLE: OnceLock<tokio::sync::Mutex<Option<std::time::Instant>>> = OnceLock::new();
static ARCA_RATE_LIMITED_UNTIL: OnceLock<std::sync::Mutex<Option<std::time::Instant>>> =
    OnceLock::new();
static ARCA_API_SKIP_UNTIL_MS: AtomicU64 = AtomicU64::new(0);

fn current_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn arca_api_skip_active(has_cookie: bool) -> bool {
    has_cookie && current_ms() < ARCA_API_SKIP_UNTIL_MS.load(Ordering::SeqCst)
}

/// Called when the Arca session changes (login/logout) so the JSON API is probed again.
pub(crate) fn reset_arca_api_skip() {
    ARCA_API_SKIP_UNTIL_MS.store(0, Ordering::SeqCst);
}

fn set_arca_api_skip(ms: u64) {
    ARCA_API_SKIP_UNTIL_MS.store(
        current_ms().saturating_add(ms),
        Ordering::SeqCst,
    );
}

fn arca_login_required(app: &AppHandle, epoch: Option<u64>) -> String {
    reset_arca_api_skip();
    if let Some(epoch) = epoch {
        super::arca_auth::clear_arca_session_if_invalid(app, epoch);
    }
    ARCA_LOGIN_REQUIRED_MESSAGE.to_string()
}

/// Shared host check for arca.live and its subdomains.
pub(crate) fn is_arca_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "arca.live" || lower.ends_with(".arca.live")
}

fn arca_rate_limited() -> bool {
    ARCA_RATE_LIMITED_UNTIL
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| *g))
        .map(|until| std::time::Instant::now() < until)
        .unwrap_or(false)
}

fn mark_arca_rate_limited() {
    let until =
        std::time::Instant::now() + std::time::Duration::from_millis(ARCA_RATE_LIMIT_COOLDOWN_MS);
    let m = ARCA_RATE_LIMITED_UNTIL.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(mut guard) = m.lock() {
        *guard = Some(until);
    }
}

async fn wait_arca_page_slot() {
    let throttle = ARCA_PAGE_THROTTLE.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut last = throttle.lock().await;
    if let Some(prev) = *last {
        let min_interval = std::time::Duration::from_millis(ARCA_PAGE_MIN_INTERVAL_MS);
        let elapsed = prev.elapsed();
        if elapsed < min_interval {
            tokio::time::sleep(min_interval - elapsed).await;
        }
    }
    *last = Some(std::time::Instant::now());
}

pub fn assert_numeric_id(pack_id: &str) -> Result<String, String> {
    let trimmed = pack_id.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid pack ID: {}", pack_id));
    }
    Ok(trimmed.to_string())
}

pub fn assert_allowed_url(raw_url: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw_url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!("Disallowed protocol: {}", parsed.scheme()));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Missing host in URL".to_string())?
        .to_ascii_lowercase();

    let allowed = is_arca_host(&host)
        || host == "dcinside.com"
        || host.ends_with(".dcinside.com");

    if !allowed {
        return Err(format!("Disallowed host: {}", host));
    }

    Ok(parsed)
}

pub(crate) fn get_http_client() -> Result<&'static Client, String> {
    if let Some(client) = HTTP_CLIENT.get() {
        return Ok(client);
    }

    let policy = redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects");
        }
        if let Err(err) = assert_allowed_url(attempt.url().as_str()) {
            return attempt.error(err);
        }
        attempt.follow()
    });

    let client = Client::builder()
        .redirect(policy)
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let _ = HTTP_CLIENT.set(client);
    Ok(HTTP_CLIENT.get().expect("HTTP_CLIENT initialized"))
}

pub fn encode_media_frame(status: u16, content_type: &str, payload: &[u8]) -> Vec<u8> {
    let mime_bytes = content_type.as_bytes();
    let mime_len = mime_bytes.len().min(u16::MAX as usize);
    let mut framed = Vec::with_capacity(4 + mime_len + payload.len());
    framed.extend_from_slice(&status.to_le_bytes());
    framed.extend_from_slice(&(mime_len as u16).to_le_bytes());
    framed.extend_from_slice(&mime_bytes[..mime_len]);
    framed.extend_from_slice(payload);
    framed
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ");

    if let Some(dec_re) = cached_regex(r"&#(\d+);") {
        out = dec_re
            .replace_all(&out, |caps: &regex::Captures| {
                caps.get(1)
                    .and_then(|m| m.as_str().parse::<u32>().ok())
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| caps[0].to_string())
            })
            .into_owned();
    }

    if let Some(hex_re) = cached_regex(r"(?i)&#x([0-9a-f]+);") {
        out = hex_re
            .replace_all(&out, |caps: &regex::Captures| {
                caps.get(1)
                    .and_then(|m| u32::from_str_radix(m.as_str(), 16).ok())
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| caps[0].to_string())
            })
            .into_owned();
    }

    out
}

/// Precompile frequently used regexes once instead of per call / per HTML tag.
fn cached_regex(pattern: &str) -> Option<&'static Regex> {
    static CACHE: OnceLock<std::sync::Mutex<std::collections::HashMap<String, &'static Regex>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(re) = guard.get(pattern) {
            return Some(*re);
        }
    }
    let compiled: &'static Regex = Box::leak(Box::new(Regex::new(pattern).ok()?));
    if let Ok(mut guard) = cache.lock() {
        guard.insert(pattern.to_string(), compiled);
    }
    Some(compiled)
}

pub fn clean_arca_title(raw: &str) -> Option<String> {
    let decoded = decode_html_entities(raw);
    let trimmed = decoded.trim();
    let cleaned = trimmed
        .strip_suffix(" - 아카라이브")
        .unwrap_or(trimmed)
        .trim();
    if cleaned.is_empty()
        || cleaned == "아카라이브"
        || cleaned == "로그인"
        || cleaned == "오류"
        || cleaned == "로그인 - 아카라이브"
        || cleaned == "__DC_ARCA_AUTH_OK__"
        || cleaned.eq_ignore_ascii_case("Just a moment...")
        || cleaned == "잠시만 기다리십시오..."
        || cleaned == "arca.live"
    {
        return None;
    }
    Some(cleaned.chars().take(MAX_TITLE_CHARS).collect())
}

pub fn extract_arca_pack_title(html: &str) -> Option<String> {
    let patterns = [
        r#"(?is)<meta\s+[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']"#,
        r#"(?is)<meta\s+[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']"#,
        r#"(?is)<title>(.*?)</title>"#,
    ];

    for pattern in patterns {
        let Some(re) = cached_regex(pattern) else {
            continue;
        };
        if let Some(caps) = re.captures(html) {
            if let Some(raw) = caps.get(1) {
                if let Some(cleaned) = clean_arca_title(raw.as_str()) {
                    return Some(cleaned);
                }
            }
        }
    }

    None
}

fn normalize_arca_url(raw: &str) -> String {
    let decoded = decode_html_entities(raw.trim());
    if let Some(rest) = decoded.strip_prefix("//") {
        format!("https://{}", rest)
    } else if let Some(rest) = decoded.strip_prefix("http://") {
        format!("https://{}", rest)
    } else {
        decoded
    }
}

fn html_attr(tag: &str, name: &str) -> Option<String> {
    // Require a real attribute boundary so "src" never matches inside "data-src".
    let pattern = format!(
        r#"(?is)(?:^|[\s<]){}\s*=\s*(?:"([^"]*)"|'([^']*)')"#,
        regex::escape(name)
    );
    let re = cached_regex(&pattern)?;
    let caps = re.captures(tag)?;
    caps.get(1)
        .or_else(|| caps.get(2))
        .map(|m| m.as_str().to_string())
}

fn tag_has_class(tag: &str, class_name: &str) -> bool {
    html_attr(tag, "class")
        .map(|c| c.split_whitespace().any(|part| part == class_name))
        .unwrap_or(false)
}

/// Find the end of the `<div class="emoticons-wrapper">` element by tracking
/// nested `<div>` depth, so later page sections cannot leak extra items in.
/// Scans raw bytes because indices may land inside multi-byte UTF-8 characters.
fn find_div_end(html: &str, open_tag_start: usize) -> usize {
    let mut depth = 0i32;
    let mut idx = open_tag_start;
    let bytes = html.as_bytes();
    while idx < bytes.len() {
        if bytes[idx..].starts_with(b"<div") {
            depth += 1;
            idx += 4;
        } else if bytes[idx..].starts_with(b"</div>") {
            depth -= 1;
            idx += 6;
            if depth <= 0 {
                return idx;
            }
        } else {
            idx += 1;
        }
    }
    html.len()
}

/// Parse the emoticon list out of an arca.live `/e/{id}` pack page.
/// The JSON API (`/api/emoticon2/{id}`) started returning `[]` even when
/// logged in, but the server-rendered pack page still contains every item.
/// Assumed markup: `<div class="emoticons-wrapper">` wraps the
/// `.emoticon[data-id]` tags.
fn parse_arca_pack_html(html: &str) -> Vec<Value> {
    let Some(wrapper_idx) = html
        .find(r#"class="emoticons-wrapper""#)
        .or_else(|| html.find("emoticons-wrapper"))
    else {
        return Vec::new();
    };
    let start = html[..wrapper_idx].rfind('<').unwrap_or(wrapper_idx);
    let end = find_div_end(html, start);
    let segment = &html[start..end];

    let Some(tag_re) = cached_regex(r"(?is)<(img|video)\b[^>]*>") else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut items = Vec::new();
    for caps in tag_re.captures_iter(segment) {
        if items.len() >= MAX_SCRAPE_ITEMS {
            break;
        }
        let tag = &caps[0];
        if !tag_has_class(tag, "emoticon") {
            continue;
        }
        let Some(id) = html_attr(tag, "data-id")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let is_video = caps[1].eq_ignore_ascii_case("video");
        // Same precedence for images and videos: lazy `data-src` before non-empty `src`.
        let media_raw = html_attr(tag, "data-src")
            .filter(|v| !v.trim().is_empty())
            .or_else(|| html_attr(tag, "src").filter(|v| !v.trim().is_empty()));
        let (kind, poster_raw) = if is_video {
            ("video", html_attr(tag, "poster").filter(|v| !v.trim().is_empty()))
        } else {
            let poster = html_attr(tag, "poster")
                .filter(|v| !v.trim().is_empty())
                .or_else(|| media_raw.clone());
            ("image", poster)
        };
        let Some(media_raw) = media_raw else {
            continue;
        };
        if let Some(item) = arca_item_value(id, kind, &media_raw, poster_raw.as_deref()) {
            items.push(item);
        }
    }
    items
}

/// Scraped media/poster URLs must be https on arca.live itself (not the shared
/// dcinside allow-list used for user-supplied DC links).
fn is_arca_media_url(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed
            .host_str()
            .map(is_arca_host)
            .unwrap_or(false)
}

/// Mirrors `normalizeUrl` in `packages/core/src/api.ts` (plus HTML entity decoding).
fn arca_item_value(
    id: String,
    kind: &str,
    media_raw: &str,
    poster_raw: Option<&str>,
) -> Option<Value> {
    // IDs from the scrape are untrusted page data; keep them numeric like the API ids.
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let media = normalize_arca_url(media_raw);
    // Drop anything that is not an https arca.live URL (data:, relative placeholders, other hosts).
    if media.is_empty() || !is_arca_media_url(&media) {
        return None;
    }
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), json!(id));
    obj.insert("imageUrl".to_string(), json!(media));
    obj.insert("type".to_string(), json!(kind));
    if let Some(poster) = poster_raw
        .map(normalize_arca_url)
        .filter(|p| !p.is_empty() && is_arca_media_url(p))
    {
        obj.insert("poster".to_string(), json!(poster));
    }
    Some(Value::Object(obj))
}

/// Convert the compact payload scraped inside the hidden Arca WebView
/// (`{ t: title, i: [[id, "v"|"i", mediaUrl, posterUrl], ...], l: 1 if login page }`)
/// into item objects.
fn arca_items_from_webview(value: &Value) -> Vec<Value> {
    let Some(arr) = value.get("i").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut items = Vec::new();
    for entry in arr.iter().take(MAX_SCRAPE_ITEMS) {
        let Some(parts) = entry.as_array() else {
            continue;
        };
        if parts.len() < 3 {
            continue;
        }
        let Some(id) = parts[0]
            .as_str()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let kind = if parts[1].as_str() == Some("v") {
            "video"
        } else {
            "image"
        };
        let Some(media_raw) = parts[2].as_str() else {
            continue;
        };
        let poster_raw = parts
            .get(3)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        if let Some(item) = arca_item_value(id, kind, media_raw, poster_raw) {
            items.push(item);
        }
    }
    items
}

/// Shared decoder for the WebView scrape payload schema (`{ t, i, l }`).
/// Producer: the scrape script in `arca_auth.rs`.
pub(crate) enum PackPayloadOutcome {
    Data { title: Option<String>, items: Vec<Value> },
    AuthExpired,
    Failed,
}

pub(crate) fn parse_pack_payload(value: &Value) -> PackPayloadOutcome {
    let login_flag = value.get("l").and_then(Value::as_u64) == Some(1);
    if login_flag {
        return PackPayloadOutcome::AuthExpired;
    }
    let title = value
        .get("t")
        .and_then(|v| v.as_str())
        .and_then(clean_arca_title);
    let items = arca_items_from_webview(value);
    if title.is_none() && items.is_empty() {
        PackPayloadOutcome::Failed
    } else {
        PackPayloadOutcome::Data { title, items }
    }
}

struct LocalHttpHead {
    method: String,
    target: String,
    origin: Option<String>,
    content_length: usize,
    initial_body: Vec<u8>,
}

async fn read_local_http_head(stream: &mut TcpStream) -> Option<LocalHttpHead> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = tokio::time::timeout(std::time::Duration::from_secs(2), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > LOCAL_HTTP_MAX_HEAD_BYTES {
            return None;
        }
    }

    let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_text.split("\r\n");
    let mut request_line = lines.next()?.split_whitespace();
    let method = request_line.next()?.to_string();
    let target = request_line.next().unwrap_or("").to_string();
    let mut content_length = 0usize;
    let mut origin: Option<String> = None;
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            } else if key.eq_ignore_ascii_case("origin") {
                origin = Some(value.trim().to_string());
            }
        }
    }
    if content_length > LOCAL_HTTP_MAX_BODY_BYTES {
        return None;
    }
    Some(LocalHttpHead {
        method,
        target,
        origin,
        content_length,
        initial_body: buf[header_end..].to_vec(),
    })
}

async fn read_local_http_body(
    stream: &mut TcpStream,
    mut body: Vec<u8>,
    content_length: usize,
) -> Option<Vec<u8>> {
    let mut chunk = [0u8; 4096];
    while body.len() < content_length {
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut chunk))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);
    Some(body)
}

async fn write_local_http_response(stream: &mut TcpStream, status: u16, allow_arca_origin: bool) {
    let reason = match status {
        204 => "No Content",
        403 => "Forbidden",
        _ => "OK",
    };
    let cors = if allow_arca_origin {
        "Access-Control-Allow-Origin: https://arca.live\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nAccess-Control-Allow-Private-Network: true\r\n"
    } else {
        ""
    };
    let response = format!(
        "HTTP/1.1 {} {}\r\n{}Content-Length: 0\r\nConnection: close\r\n\r\n",
        status, reason, cors
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

enum WebviewPackResult {
    Data {
        title: Option<String>,
        items: Vec<Value>,
    },
    AuthExpired,
    Unavailable,
    /// The serialized page-load queue wait timed out; callers should not fall back to HTTP.
    Busy,
}

async fn fetch_arca_pack_page_via_webview(
    app: &AppHandle,
    id: &str,
    epoch: u64,
) -> WebviewPackResult {
    let Ok(page_url) = format!("https://arca.live/e/{}", id).parse::<Url>() else {
        return WebviewPackResult::Unavailable;
    };
    if assert_allowed_url(page_url.as_str()).is_err() {
        return WebviewPackResult::Unavailable;
    }
    let lock = ARCA_PACK_FETCH_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = match tokio::time::timeout(std::time::Duration::from_secs(60), lock.lock()).await {
        Ok(guard) => guard,
        Err(_) => return WebviewPackResult::Busy,
    };
    if arca_rate_limited() {
        return WebviewPackResult::Unavailable;
    }

    let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
        Ok(listener) => listener,
        Err(_) => return WebviewPackResult::Unavailable,
    };
    let callback_port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return WebviewPackResult::Unavailable,
    };
    let nonce = format!("{:016x}{:016x}", rand::random::<u64>(), rand::random::<u64>());

    let (tx, mut rx) = tokio::sync::oneshot::channel::<super::arca_auth::PackPageOutcome>();
    if super::arca_auth::begin_pack_page_fetch(
        app,
        epoch,
        id.to_string(),
        callback_port,
        nonce.clone(),
        tx,
    )
    .is_none()
    {
        return WebviewPackResult::Unavailable;
    }

    // Space out pack page loads so refreshing many expired packs does not trip Arca's rate limit.
    wait_arca_page_slot().await;
    if arca_rate_limited() {
        super::arca_auth::clear_pack_page_fetch_sender(app);
        return WebviewPackResult::Unavailable;
    }

    let Some((win, newly_created)) =
        super::arca_auth::get_or_spawn_hidden_arca_webview(app, page_url.clone())
    else {
        super::arca_auth::clear_pack_page_fetch_sender(app);
        return WebviewPackResult::Unavailable;
    };

    if !newly_created && (win.is_visible().unwrap_or(false) || win.navigate(page_url).is_err()) {
        super::arca_auth::clear_pack_page_fetch_sender(app);
        return WebviewPackResult::Unavailable;
    }

    // The scraped payload can be tens of KB (too large for document.title), so the
    // WebView posts it to this one-shot localhost listener. Requests must carry the
    // per-fetch nonce path and the arca.live Origin header.
    let expected_target = format!("{}/{}", ARCA_PACK_CALLBACK_PATH, nonce);
    let callback_fut = async {
        for _ in 0..LOCAL_HTTP_MAX_CONNECTIONS {
            let Ok((mut stream, _)) = listener.accept().await else {
                return None;
            };
            let Some(head) = read_local_http_head(&mut stream).await else {
                continue;
            };
            let origin_ok = head.origin.as_deref() == Some("https://arca.live");
            let target_ok = head.target == expected_target;
            if head.method.eq_ignore_ascii_case("OPTIONS") {
                let allowed = origin_ok && target_ok;
                write_local_http_response(&mut stream, if allowed { 204 } else { 403 }, allowed)
                    .await;
                continue;
            }
            if !(head.method.eq_ignore_ascii_case("POST") && origin_ok && target_ok) {
                write_local_http_response(&mut stream, 403, false).await;
                continue;
            }
            let Some(body) =
                read_local_http_body(&mut stream, head.initial_body, head.content_length).await
            else {
                continue;
            };
            let Ok(value) = serde_json::from_slice::<Value>(&body) else {
                write_local_http_response(&mut stream, 400, true).await;
                continue;
            };
            write_local_http_response(&mut stream, 200, true).await;
            match parse_pack_payload(&value) {
                PackPayloadOutcome::Failed => continue,
                other => return Some(other),
            }
        }
        None
    };

    let result = tokio::select! {
        _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => WebviewPackResult::Unavailable,
        outcome = &mut rx => match outcome {
            Ok(super::arca_auth::PackPageOutcome::Found { title, items }) => {
                WebviewPackResult::Data { title, items }
            }
            Ok(super::arca_auth::PackPageOutcome::AuthExpired) => WebviewPackResult::AuthExpired,
            Ok(super::arca_auth::PackPageOutcome::Failed) | Err(_) => WebviewPackResult::Unavailable,
        },
        callback = callback_fut => match callback {
            Some(PackPayloadOutcome::Data { title, items })
                if !items.is_empty() || title.is_some() =>
            {
                WebviewPackResult::Data { title, items }
            }
            Some(PackPayloadOutcome::AuthExpired) => WebviewPackResult::AuthExpired,
            _ => WebviewPackResult::Unavailable,
        },
    };
    super::arca_auth::clear_pack_page_fetch_sender(app);
    result
}

async fn request_arca_pack_page(
    client: &Client,
    page_url: &str,
    cookie: Option<&str>,
) -> Result<reqwest::Response, String> {
    wait_arca_page_slot().await;
    let mut page_req = client
        .get(page_url)
        .timeout(std::time::Duration::from_secs(8))
        .header("User-Agent", USER_AGENT)
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        )
        .header("Accept-Language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7")
        .header(
            "sec-ch-ua",
            // Bump CHROME_MAJOR together with USER_AGENT above.
            "\"Chromium\";v=\"131\", \"Not_A Brand\";v=\"24\"",
        )
        .header("sec-ch-ua-mobile", "?0")
        .header("sec-ch-ua-platform", "\"Windows\"")
        .header("Sec-Fetch-Dest", "document")
        .header("Sec-Fetch-Mode", "navigate")
        .header("Sec-Fetch-Site", "none")
        .header("Sec-Fetch-User", "?1")
        .header("Upgrade-Insecure-Requests", "1")
        .header("Referer", "https://arca.live/");
    if let Some(cookie) = cookie {
        page_req = page_req.header("Cookie", cookie);
    }
    page_req
        .send()
        .await
        .map_err(|_| ARCA_PAGE_REQUEST_FAILED_MESSAGE.to_string())
}

async fn read_capped_body(res: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    let mut stream = res.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ARCA_PAGE_READ_FAILED_MESSAGE.to_string())?;
        if body.len() + chunk.len() > max {
            return Err(ARCA_PAGE_TOO_LARGE_MESSAGE.to_string());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[tauri::command]
pub async fn fetch_arca_pack(app: AppHandle, pack_id: String) -> Result<Value, String> {
    let id = assert_numeric_id(&pack_id)?;
    if arca_rate_limited() {
        return Err(ARCA_RATE_LIMIT_MESSAGE.to_string());
    }
    let cookie_entry = super::arca_auth::get_arca_cookie_with_epoch(&app);
    let cookie_epoch = cookie_entry.as_ref().map(|(_, e)| *e);
    let cookie = cookie_entry.as_ref().map(|(c, _)| c.as_str());
    let client = get_http_client()?;

    let mut items: Vec<Value> = Vec::new();
    let mut page_title: Option<String> = None;

    // The JSON API has been returning `[]` even for logged-in sessions. Once that is
    // observed, skip it for a while (re-probed after a timeout or a session change).
    if !arca_api_skip_active(cookie.is_some()) {
        let api_lock = ARCA_API_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
        if let Ok(_api_guard) =
            tokio::time::timeout(std::time::Duration::from_secs(10), api_lock.lock()).await
        {
            // Another waiting fetch may have already observed the empty API.
            if !arca_api_skip_active(cookie.is_some()) {
                let api_url = format!("https://arca.live/api/emoticon2/{}", id);
                assert_allowed_url(&api_url)?;
                let mut req = client
                    .get(&api_url)
                    .timeout(std::time::Duration::from_secs(8))
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "application/json, text/plain, */*")
                    .header("X-Requested-With", "XMLHttpRequest")
                    .header("Referer", format!("https://arca.live/e/{}", id));
                if let Some(cookie) = cookie {
                    req = req.header("Cookie", cookie);
                }
                let send_result = req.send().await;
                match send_result {
                    Ok(res) => {
                        if res.status() == reqwest::StatusCode::UNAUTHORIZED
                            || res.url().path().starts_with("/u/login")
                        {
                            return Err(arca_login_required(&app, cookie_epoch));
                        }
                        if res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                            mark_arca_rate_limited();
                            return Err(ARCA_RATE_LIMIT_MESSAGE.to_string());
                        }
                        if res.status().is_success() {
                            match read_capped_body(res, MAX_API_JSON_BYTES).await {
                                Ok(body) => match serde_json::from_slice::<Value>(&body) {
                                    Ok(Value::Array(arr)) if !arr.is_empty() => items = arr,
                                    Ok(Value::Array(_)) => {
                                        if cookie.is_some() {
                                            set_arca_api_skip(ARCA_API_SKIP_MS);
                                        }
                                    }
                                    _ => {}
                                },
                                Err(_) => {
                                    if cookie.is_some() {
                                        set_arca_api_skip(ARCA_API_ERROR_SKIP_MS);
                                    }
                                }
                            }
                        } else if cookie.is_some() {
                            set_arca_api_skip(ARCA_API_ERROR_SKIP_MS);
                        }
                    }
                    // API transport failure: back off the API and let the page scrape run.
                    Err(_) => {
                        if cookie.is_some() {
                            set_arca_api_skip(ARCA_API_ERROR_SKIP_MS);
                        }
                    }
                }
            }
        }
    }

    // The JSON API is empty, so scrape the server-rendered pack page inside the hidden
    // Arca WebView (real browser session).
    let mut webview_loaded = false;
    if items.is_empty() {
        if let Some(epoch) = cookie_epoch {
            match fetch_arca_pack_page_via_webview(&app, &id, epoch).await {
                WebviewPackResult::Data {
                    title,
                    items: page_items,
                } => {
                    webview_loaded = true;
                    page_title = title;
                    items = page_items;
                }
                WebviewPackResult::AuthExpired => {
                    // Page-derived login signal: hint at re-login, but do not delete the
                    // stored session from untrusted page content (only 401 / /u/login do).
                    return Err(ARCA_LOGIN_HINT_MESSAGE.to_string());
                }
                WebviewPackResult::Busy => {
                    return Err(ARCA_BUSY_MESSAGE.to_string());
                }
                WebviewPackResult::Unavailable => {}
            }
        }
    }

    // A loaded pack page with a title but zero items means the pack is genuinely empty
    // or removed; skip the HTTP fallback so we don't request the same page twice.
    if items.is_empty() && webview_loaded {
        return Err(ARCA_PACK_EMPTY_MESSAGE.to_string());
    }

    // Fallback: plain HTTP scrape of the server-rendered pack page.
    if items.is_empty() {
        if arca_rate_limited() {
            return Err(ARCA_RATE_LIMIT_MESSAGE.to_string());
        }
        let page_url = format!("https://arca.live/e/{}", id);
        assert_allowed_url(&page_url)?;

        let page_res = request_arca_pack_page(client, &page_url, cookie).await?;
        match page_res.status() {
            reqwest::StatusCode::UNAUTHORIZED => {
                reset_arca_api_skip();
                return Err(arca_login_required(&app, cookie_epoch));
            }
            reqwest::StatusCode::TOO_MANY_REQUESTS => {
                mark_arca_rate_limited();
                return Err(ARCA_RATE_LIMIT_MESSAGE.to_string());
            }
            status if !status.is_success() => {
                return Err(format!("아카라이브 페이지 요청 실패 ({})", status));
            }
            _ => {}
        }
        if page_res.url().path().starts_with("/u/login") {
            reset_arca_api_skip();
            return Err(arca_login_required(&app, cookie_epoch));
        }
        let body = read_capped_body(page_res, MAX_PAGE_HTML_BYTES).await?;
        let html = String::from_utf8_lossy(&body).into_owned();
        // Anonymous /e/{id} requests return 200 with the login page markup, not a redirect.
        // Hint at re-login without clearing the stored session (page content is untrusted).
        if html.contains("page-login") || html.contains("id=\"loginForm\"") {
            return Err(ARCA_LOGIN_HINT_MESSAGE.to_string());
        }
        if page_title.is_none() {
            page_title = extract_arca_pack_title(&html);
        }
        items = parse_arca_pack_html(&html);
        if items.is_empty() {
            return Err(ARCA_PACK_EMPTY_MESSAGE.to_string());
        }
    }

    // The API can return items without a title; keep the derived title fallback instead
    // of holding the fetch lock for a second page load just to resolve the name.
    Ok(json!({
        "title": page_title,
        "items": items,
    }))
}

#[tauri::command]
pub async fn fetch_dc_pack(pack_id: String) -> Result<Value, String> {
    let id = assert_numeric_id(&pack_id)?;
    let url = "https://dccon.dcinside.com/index/package_detail";
    assert_allowed_url(url)?;

    let client = get_http_client()?;
    let res = client
        .post(url)
        .header("User-Agent", USER_AGENT)
        .header(
            "Content-Type",
            "application/x-www-form-urlencoded; charset=UTF-8",
        )
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Referer", "https://dccon.dcinside.com/")
        .header("Origin", "https://dccon.dcinside.com")
        .header("Accept", "application/json, text/javascript, */*; q=0.01")
        .body(format!("package_idx={}", id))
        .send()
        .await
        .map_err(|e| format!("DCInside request failed: {}", e))?;

    if !res.status().is_success() {
        return Err(format!("DCInside API failed ({})", res.status()));
    }

    let data: Value = res
        .json()
        .await
        .map_err(|e| format!("DCInside API JSON parse failed: {}", e))?;

    if !data.get("detail").map(|d| d.is_array()).unwrap_or(false) {
        return Err("DCInside API returned empty or invalid package".to_string());
    }

    Ok(data)
}

#[tauri::command]
pub async fn fetch_media(url: String, source: String) -> Result<Response, String> {
    let parsed = assert_allowed_url(&url)?;
    let referer = match source.as_str() {
        "dc" => "https://dccon.dcinside.com/",
        "arca" => "https://arca.live/",
        _ => return Err(format!("Invalid source: {}", source)),
    };

    let client = get_http_client()?;
    let res = client
        .get(parsed.as_str())
        .header("User-Agent", USER_AGENT)
        .header("Referer", referer)
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("Media request failed: {}", e))?;

    let status = res.status().as_u16();
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if !res.status().is_success() {
        return Ok(Response::new(encode_media_frame(status, &content_type, &[])));
    }

    if let Some(len) = res.content_length() {
        if len as usize > MAX_MEDIA_BYTES {
            return Err(format!("Media exceeds 50MB limit ({} bytes)", len));
        }
    }

    let mut stream = res.bytes_stream();
    let mut payload = Vec::new();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("Stream read error: {}", e))?;
        if payload.len() + chunk.len() > MAX_MEDIA_BYTES {
            return Err("Media stream exceeded 50MB limit".to_string());
        }
        payload.extend_from_slice(&chunk);
    }

    let final_mime = if content_type.is_empty() {
        "application/octet-stream"
    } else {
        content_type.as_str()
    };

    Ok(Response::new(encode_media_frame(status, final_mime, &payload)))
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Only http/https URLs are supported".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide_op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let wide_url: Vec<u16> = OsStr::new(parsed.as_str()).encode_wide().chain(Some(0)).collect();
        let hinst = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(wide_op.as_ptr()),
                PCWSTR(wide_url.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (hinst.0 as isize) <= 32 {
            return Err(format!("Failed to open URL (code {})", hinst.0 as isize));
        }
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("Opening external URLs is only supported on Windows".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_assert_numeric_id() {
        assert_eq!(assert_numeric_id("53122").unwrap(), "53122");
        assert_eq!(assert_numeric_id(" 123 ").unwrap(), "123");
        assert!(assert_numeric_id("").is_err());
        assert!(assert_numeric_id("53122/../../etc").is_err());
        assert!(assert_numeric_id("abc").is_err());
    }

    #[test]
    fn test_assert_allowed_url() {
        assert!(assert_allowed_url("https://arca.live/api/emoticon2/53122").is_ok());
        assert!(assert_allowed_url("https://ac-p2.namu.la/foo").is_err());
        assert!(assert_allowed_url("https://cdn.arca.live/test.mp4").is_ok());
        assert!(assert_allowed_url("https://dcimg5.dcinside.com/dccon.php?no=123").is_ok());
        assert!(assert_allowed_url("http://arca.live/e/53122").is_err());
        assert!(assert_allowed_url("https://127.0.0.1/secret").is_err());
        assert!(assert_allowed_url("https://169.254.169.254/latest/meta-data").is_err());
        assert!(assert_allowed_url("https://arca.live.evil.com/x").is_err());
    }

    #[test]
    fn test_encode_media_frame() {
        let frame = encode_media_frame(200, "image/gif", b"GIF89a");
        assert_eq!(u16::from_le_bytes([frame[0], frame[1]]), 200);
        let mime_len = u16::from_le_bytes([frame[2], frame[3]]) as usize;
        assert_eq!(mime_len, 9);
        assert_eq!(&frame[4..4 + mime_len], b"image/gif");
        assert_eq!(&frame[4 + mime_len..], b"GIF89a");
    }

    #[test]
    fn test_parse_arca_pack_html() {
        let html = r#"<div class="emoticons-wrapper">
            <img loading="lazy" class="emoticon" src="//ac.arca.live/a.png?expires=1801443600&amp;key=abc" data-id="111">
            <img loading="lazy" class="emoticon" src="data:image/gif;base64,AAAA" data-src="//ac.arca.live/c.png?expires=1801443600&amp;key=ccc" data-id="333">
            <video loading="lazy" class="emoticon" data-src="//ac.arca.live/b.mp4?expires=1801443600&amp;key=def" poster="//ac.arca.live/b.thumbnail.webp?expires=1801443600&amp;key=ghi" data-id="222"></video>
            <div class="ad"><img src="//ac.arca.live/ad.png"></div>
        </div>
        <div class="emoticon-tags"><img class="emoticon" src="//ac.arca.live/x.png" data-id="999"></div>"#;
        let items = parse_arca_pack_html(html);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], "111");
        assert_eq!(
            items[0]["imageUrl"],
            "https://ac.arca.live/a.png?expires=1801443600&key=abc"
        );
        assert_eq!(items[0]["type"], "image");
        assert_eq!(items[0]["poster"], "https://ac.arca.live/a.png?expires=1801443600&key=abc");
        // Lazy placeholder src must lose to data-src, and nothing outside the wrapper leaks in.
        assert_eq!(items[1]["id"], "333");
        assert_eq!(
            items[1]["imageUrl"],
            "https://ac.arca.live/c.png?expires=1801443600&key=ccc"
        );
        assert_eq!(items[2]["id"], "222");
        assert_eq!(items[2]["type"], "video");
        assert_eq!(
            items[2]["imageUrl"],
            "https://ac.arca.live/b.mp4?expires=1801443600&key=def"
        );
        assert_eq!(
            items[2]["poster"],
            "https://ac.arca.live/b.thumbnail.webp?expires=1801443600&key=ghi"
        );
        assert!(parse_arca_pack_html("<html><body>no wrapper</body></html>").is_empty());
    }

    #[test]
    fn test_parse_pack_payload_states() {
        let login: Value = serde_json::from_str(r#"{"t":"로그인","i":[],"l":1}"#).unwrap();
        assert!(matches!(
            parse_pack_payload(&login),
            PackPayloadOutcome::AuthExpired
        ));
        let empty: Value = serde_json::from_str(r#"{"t":"","i":[],"l":0}"#).unwrap();
        assert!(matches!(parse_pack_payload(&empty), PackPayloadOutcome::Failed));
        let data: Value =
            serde_json::from_str(r#"{"t":"팩","i":[["1","i","//ac.arca.live/a.png",""]],"l":0}"#)
                .unwrap();
        assert!(matches!(parse_pack_payload(&data), PackPayloadOutcome::Data { .. }));
        // TS matchers rely on these Korean fragments; keep them pinned.
        assert!(ARCA_RATE_LIMIT_MESSAGE.contains("일시적으로 제한"));
        assert!(ARCA_BUSY_MESSAGE.contains("대기 중"));
        assert!(ARCA_LOGIN_REQUIRED_MESSAGE.contains("로그인이 필요"));
        assert!(ARCA_LOGIN_HINT_MESSAGE.contains("로그인이 필요"));
    }

    #[test]
    fn test_parse_arca_pack_html_utf8_and_unclosed() {
        // Multi-byte text inside the wrapper must not panic the byte scan.
        let html = r#"<div class="emoticons-wrapper">
            <img class="emoticon" alt="귀여운 콘" src="//ac.arca.live/a.png?key=1" data-id="111">
            <div class="note">한글 설명</div>
        </div>
        <div class="emoticon-tags"><img class="emoticon" src="//ac.arca.live/x.png" data-id="999"></div>"#;
        let items = parse_arca_pack_html(html);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "111");

        // Unclosed wrapper falls back to EOF without panicking on Korean text.
        let unclosed = r#"<div class="emoticons-wrapper"><img class="emoticon" src="//ac.arca.live/a.png" data-id="222">한글"#;
        let items = parse_arca_pack_html(unclosed);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "222");
    }

    #[test]
    fn test_arca_items_from_webview() {
        let value: Value = serde_json::from_str(
            r#"{"t":"테스트 콘","i":[["111","i","//ac.arca.live/a.png?expires=1&amp;key=x",""],["222","v","//ac.arca.live/b.mp4?expires=2&amp;key=y","//ac.arca.live/b.webp?expires=2&amp;key=z"]]}"#,
        )
        .unwrap();
        let items = arca_items_from_webview(&value);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "111");
        assert_eq!(items[0]["type"], "image");
        assert_eq!(
            items[0]["imageUrl"],
            "https://ac.arca.live/a.png?expires=1&key=x"
        );
        assert_eq!(items[1]["id"], "222");
        assert_eq!(items[1]["type"], "video");
        assert_eq!(
            items[1]["poster"],
            "https://ac.arca.live/b.webp?expires=2&key=z"
        );

        // Untrusted payload entries: non-numeric ids and non-arca URLs are dropped.
        let bad: Value = serde_json::from_str(
            r#"{"t":"x","i":[["abc","i","//ac.arca.live/x.png",""],["333","i","javascript:alert(1)",""],["444","i","https://evil.com/x.png",""]]}"#,
        )
        .unwrap();
        assert!(arca_items_from_webview(&bad).is_empty());
    }

    #[test]
    fn test_extract_arca_pack_title() {
        let html_og = r#"<html><head><meta property="og:title" content="귀여운 &amp; 고양이콘 - 아카라이브"><title>Fallback</title></head></html>"#;
        assert_eq!(
            extract_arca_pack_title(html_og).as_deref(),
            Some("귀여운 & 고양이콘")
        );

        let html_title_only = r#"<html><head><title>테스트 아카콘&#39;s - 아카라이브</title></head></html>"#;
        assert_eq!(
            extract_arca_pack_title(html_title_only).as_deref(),
            Some("테스트 아카콘's")
        );

        let html_generic = r#"<html><head><meta property="og:title" content="아카라이브"><title>아카라이브</title></head></html>"#;
        assert_eq!(extract_arca_pack_title(html_generic), None);
    }
}
