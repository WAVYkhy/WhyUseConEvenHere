use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{webview::PageLoadEvent, AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const ARCA_LOGIN_LABEL: &str = "arca-login";
const ARCA_LOGIN_URL: &str = "https://arca.live/u/login?goto=%2F";
const ARCA_BASE_URL: &str = "https://arca.live/";
const SESSION_FILE_NAME: &str = "arca_session.json";
const ARCA_WEBVIEW_DIR_NAME: &str = "arca-webview";
const ARCA_AUTH_OK_TITLE: &str = "__DC_ARCA_AUTH_OK__";
const ARCA_PACK_PREFIX: &str = "__DC_PACK__";

pub(crate) enum PackPageOutcome {
    Found {
        title: Option<String>,
        items: Vec<serde_json::Value>,
    },
    AuthExpired,
    Failed,
}

pub(crate) struct ActivePackFetch {
    pub seq: u64,
    pub epoch: u64,
    pub pack_id: String,
    pub callback_port: u16,
    pub nonce: String,
    pub tx: tokio::sync::oneshot::Sender<PackPageOutcome>,
}

#[derive(Default)]
pub struct ArcaSessionState {
    pub cookie_header: Mutex<Option<String>>,
    pub auth_epoch: AtomicU64,
    pub fetch_seq: AtomicU64,
    pub login_completed: AtomicBool,
    pub logging_out: AtomicBool,
    pub pack_fetch: Mutex<Option<ActivePackFetch>>,
}

#[derive(Serialize, Deserialize)]
struct StoredArcaSession {
    cookie_header: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArcaLoginStatus {
    pub logged_in: bool,
}

fn session_file_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(SESSION_FILE_NAME))
}

pub(crate) fn arca_webview_data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(ARCA_WEBVIEW_DIR_NAME))
}

pub fn load_arca_session(app: &AppHandle) {
    let Some(path) = session_file_path(app) else {
        return;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<StoredArcaSession>(&raw) else {
        return;
    };
    let trimmed = parsed.cookie_header.trim().to_string();
    if trimmed.is_empty() {
        return;
    }
    let state = app.state::<ArcaSessionState>();
    if let Ok(mut guard) = state.cookie_header.lock() {
        *guard = Some(trimmed);
        state.login_completed.store(true, Ordering::SeqCst);
    };
}

pub fn get_arca_cookie_header(app: &AppHandle) -> Option<String> {
    let state = app.state::<ArcaSessionState>();
    let guard = state.cookie_header.lock().ok()?;
    guard.clone().filter(|s| !s.trim().is_empty())
}

pub(crate) fn get_arca_cookie_with_epoch(app: &AppHandle) -> Option<(String, u64)> {
    let state = app.state::<ArcaSessionState>();
    let guard = state.cookie_header.lock().ok()?;
    let cookie = guard.clone().filter(|s| !s.trim().is_empty())?;
    let epoch = state.auth_epoch.load(Ordering::SeqCst);
    Some((cookie, epoch))
}

fn write_or_remove_session_file(app: &AppHandle, clean: Option<&String>) -> Result<(), String> {
    if let Some(path) = session_file_path(app) {
        if let Some(cookie) = clean {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let data = StoredArcaSession {
                cookie_header: cookie.clone(),
            };
            let json = serde_json::to_string(&data)
                .map_err(|e| format!("Failed to serialize Arca session: {}", e))?;
            let tmp_path = path.with_extension("json.tmp");
            fs::write(&tmp_path, &json)
                .map_err(|e| format!("Failed to write Arca session: {}", e))?;
            fs::rename(&tmp_path, &path)
                .map_err(|e| format!("Failed to save Arca session: {}", e))?;
        } else if path.exists() {
            fs::remove_file(&path)
                .map_err(|e| format!("Failed to remove Arca session: {}", e))?;
        }
    }
    Ok(())
}

pub(crate) fn save_arca_cookie_header(
    app: &AppHandle,
    cookie_header: Option<String>,
    expected_epoch: Option<u64>,
    bump_epoch: bool,
) -> Result<bool, String> {
    let clean = cookie_header
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let state = app.state::<ArcaSessionState>();
    let mut guard = state
        .cookie_header
        .lock()
        .map_err(|_| "Failed to lock Arca session state".to_string())?;
    if let Some(expected) = expected_epoch {
        if state.auth_epoch.load(Ordering::SeqCst) != expected {
            return Ok(false);
        }
        if clean.is_some() && state.logging_out.load(Ordering::SeqCst) {
            return Ok(false);
        }
    }
    if bump_epoch {
        state.auth_epoch.fetch_add(1, Ordering::SeqCst);
    }

    write_or_remove_session_file(app, clean.as_ref())?;
    *guard = clean;
    Ok(true)
}

pub(crate) fn clear_arca_session_if_invalid(app: &AppHandle, expected_epoch: u64) {
    if let Ok(true) = save_arca_cookie_header(app, None, Some(expected_epoch), true) {
        let _ = app.emit("arca-login-changed", false);
    }
}

fn is_arca_authenticated_page(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    if !super::network::is_arca_host(&host) {
        return false;
    }
    let path = url.path();
    !path.starts_with("/u/login")
        && !path.starts_with("/u/logout")
        && !path.starts_with("/u/signup")
        && !path.starts_with("/u/captcha")
        && !path.starts_with("/u/otp")
        && !path.starts_with("/u/2fa")
        && !path.starts_with("/u/twofactor")
        && !path.starts_with("/u/find")
        && !path.starts_with("/u/error")
        && !path.starts_with("/error")
        && !path.starts_with("/cdn-cgi/")
}

fn has_non_bot_session_cookie(cookies: &[tauri::webview::Cookie<'_>]) -> bool {
    const NON_SESSION_COOKIES: &[&str] = &["__cf_bm", "cf_clearance", "_ga", "_gid", "_gat"];
    cookies.iter().any(|c| {
        let name = c.name();
        !name.is_empty()
            && !c.value().is_empty()
            && !NON_SESSION_COOKIES.contains(&name)
            && !name.starts_with("_ga_")
    })
}

fn extract_cookies_from_window(window: &tauri::WebviewWindow) -> Option<String> {
    let base_url: Url = ARCA_BASE_URL.parse().ok()?;
    let cookies = window.cookies_for_url(base_url).ok()?;
    if cookies.is_empty() || !has_non_bot_session_cookie(&cookies) {
        return None;
    }
    let header = cookies
        .iter()
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect::<Vec<_>>()
        .join("; ");
    if header.trim().is_empty() {
        None
    } else {
        Some(header)
    }
}

pub(crate) fn begin_pack_page_fetch(
    app: &AppHandle,
    epoch: u64,
    pack_id: String,
    callback_port: u16,
    nonce: String,
    tx: tokio::sync::oneshot::Sender<PackPageOutcome>,
) -> Option<u64> {
    if get_arca_cookie_header(app).is_none() {
        return None;
    }
    if let Some(win) = app.get_webview_window(ARCA_LOGIN_LABEL) {
        if win.is_visible().unwrap_or(false) {
            return None;
        }
    }
    let state = app.state::<ArcaSessionState>();
    if state.auth_epoch.load(Ordering::SeqCst) != epoch {
        return None;
    }
    let seq = state.fetch_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let Ok(mut guard) = state.pack_fetch.lock() else {
        return None;
    };
    *guard = Some(ActivePackFetch {
        seq,
        epoch,
        pack_id,
        callback_port,
        nonce,
        tx,
    });
    Some(seq)
}

pub(crate) fn clear_pack_page_fetch_sender(app: &AppHandle) {
    let state = app.state::<ArcaSessionState>();
    if let Ok(mut guard) = state.pack_fetch.lock() {
        *guard = None;
    };
}

fn take_pack_fetch_if_epoch(
    app: &AppHandle,
    check_seq: Option<u64>,
    check_nonce: Option<&str>,
) -> Option<ActivePackFetch> {
    let state = app.state::<ArcaSessionState>();
    let cur_epoch = state.auth_epoch.load(Ordering::SeqCst);
    let mut guard = state.pack_fetch.lock().ok()?;
    let active = guard.as_ref()?;
    if active.epoch != cur_epoch {
        guard.take();
        return None;
    }
    if let Some(seq) = check_seq {
        if active.seq != seq {
            return None;
        }
    }
    if let Some(nonce) = check_nonce {
        if active.nonce != nonce {
            return None;
        }
    }
    guard.take()
}

#[tauri::command]
pub fn get_arca_login_status(app: AppHandle) -> ArcaLoginStatus {
    ArcaLoginStatus {
        logged_in: get_arca_cookie_header(&app).is_some(),
    }
}

#[tauri::command]
pub async fn logout_arca(app: AppHandle) -> Result<(), String> {
    clear_pack_page_fetch_sender(&app);
    super::network::reset_arca_api_skip();
    {
        let state = app.state::<ArcaSessionState>();
        state.logging_out.store(true, Ordering::SeqCst);
        state.login_completed.store(false, Ordering::SeqCst);
    }
    if let Err(err) = save_arca_cookie_header(&app, None, None, true) {
        app.state::<ArcaSessionState>()
            .logging_out
            .store(false, Ordering::SeqCst);
        return Err(err);
    }
    if let Some(win) = app.get_webview_window(ARCA_LOGIN_LABEL) {
        let _ = win.clear_all_browsing_data();
        if win.destroy().is_err() {
            app.state::<ArcaSessionState>()
                .logging_out
                .store(false, Ordering::SeqCst);
        }
    } else {
        if let Some(dir) = arca_webview_data_dir(&app) {
            if dir.exists() {
                let _ = fs::remove_dir_all(&dir);
            }
        }
        app.state::<ArcaSessionState>()
            .logging_out
            .store(false, Ordering::SeqCst);
    }
    let _ = app.emit("arca-login-changed", false);
    Ok(())
}

fn build_arca_webview(
    app: &AppHandle,
    initial_url: Url,
    visible: bool,
) -> Result<tauri::WebviewWindow, String> {
    let app_for_load = app.clone();
    let app_for_title = app.clone();
    let app_for_event = app.clone();

    let mut builder = WebviewWindowBuilder::new(app, ARCA_LOGIN_LABEL, WebviewUrl::External(initial_url))
        .title("아카라이브 로그인")
        .inner_size(480.0, 680.0)
        .center()
        .resizable(true)
        .visible(visible)
        .skip_taskbar(!visible)
        .always_on_top(visible);

    if let Some(data_dir) = arca_webview_data_dir(app) {
        if get_arca_cookie_header(app).is_none() && data_dir.exists() {
            let _ = fs::remove_dir_all(&data_dir);
        }
        let _ = fs::create_dir_all(&data_dir);
        builder = builder.data_directory(data_dir);
    }

    let login_window = builder
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if payload.url().scheme() == "https"
                && payload
                    .url()
                    .host_str()
                    .map(super::network::is_arca_host)
                    .unwrap_or(false)
                && payload.url().path().starts_with("/u/login")
            {
                if let Some(active) = take_pack_fetch_if_epoch(&app_for_load, None, None) {
                    let epoch = active.epoch;
                    let _ = active.tx.send(PackPageOutcome::AuthExpired);
                    clear_arca_session_if_invalid(&app_for_load, epoch);
                }
                return;
            }
            if !is_arca_authenticated_page(payload.url()) {
                return;
            }
            let state = app_for_load.state::<ArcaSessionState>();
            if window.is_visible().unwrap_or(false) && !state.login_completed.load(Ordering::SeqCst) {
                // Verify actual logged-in DOM state inside the visible login WebView2,
                // retrying briefly via MutationObserver + bounded polling for client-hydrated nav.
                let _ = window.eval(&format!(
                    "(() => {{ if (window.__dcAuthProbeActive) return; window.__dcAuthProbeActive = true; const check = () => {{ if (document.querySelector('a[href*=\"/u/logout\"]')) {{ document.title = '{0}'; return true; }} return false; }}; if (check()) return; let ticks = 0; const obs = new MutationObserver(() => {{ if (check()) {{ obs.disconnect(); clearInterval(timer); }} }}); if (document.documentElement) obs.observe(document.documentElement, {{ childList: true, subtree: true }}); const timer = setInterval(() => {{ ticks++; if (check() || ticks >= 25) {{ obs.disconnect(); clearInterval(timer); window.__dcAuthProbeActive = false; }} }}, 200); }})();",
                    ARCA_AUTH_OK_TITLE
                ));
                return;
            }

            // Active pack fetch: scrape og:title + emoticon list from the loaded pack page.
            // Small payloads also travel via document.title; large ones use the localhost POST.
            let active_meta = state.pack_fetch.lock().ok().and_then(|g| {
                g.as_ref()
                    .map(|a| (a.seq, a.pack_id.clone(), a.callback_port, a.nonce.clone()))
            });
            if let Some((seq, pack_id, callback_port, nonce)) = active_meta {
                let expected_path = format!("/e/{}", pack_id);
                let host_ok = payload
                    .url()
                    .host_str()
                    .map(super::network::is_arca_host)
                    .unwrap_or(false);
                if host_ok && payload.url().path().trim_end_matches('/') == expected_path {
                    // Keep selectors/attribute order in sync with `parse_arca_pack_html` in network.rs.
                    let callback_path = super::network::ARCA_PACK_CALLBACK_PATH;
                    let script = format!(
                        r#"(() => {{
  const TITLE_SAFE_PAYLOAD_MAX = 3000;
  const MAX_ITEMS = {max_items};
  const extract = () => {{
    const wrapper = document.querySelector('.emoticons-wrapper');
    const nodes = wrapper ? Array.from(wrapper.querySelectorAll('.emoticon[data-id]')) : [];
    const items = [];
    // Wire tuple: [id, 'v'(video) | 'i'(image), mediaUrl, posterUrl]
    for (const el of nodes) {{
      if (items.length >= MAX_ITEMS) break;
      const id = (el.getAttribute('data-id') || '').trim();
      if (!id) continue;
      const isVideo = el.tagName.toLowerCase() === 'video';
      const media = el.getAttribute('data-src') || el.getAttribute('src');
      if (!media) continue;
      const poster = el.getAttribute('poster') || (isVideo ? '' : media);
      items.push([id, isVideo ? 'v' : 'i', media, poster]);
    }}
    const og = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
    const t = (og || document.title || '').trim();
    // Anonymous /e/{{id}} can render the login page at the same path (HTTP 200).
    const login = !!document.body?.classList?.contains('page-login') || !!document.querySelector('#loginForm');
    return {{ t: t, i: items, l: login ? 1 : 0 }};
  }};
  const send = async (payload) => {{
    const url = 'http://127.0.0.1:{port}{path}/{nonce}';
    for (let attempt = 0; attempt < 3; attempt++) {{
      try {{
        const res = await fetch(url, {{
          method: 'POST',
          headers: {{ 'Content-Type': 'text/plain;charset=UTF-8' }},
          body: payload
        }});
        if (res.ok) return true;
      }} catch (e) {{}}
      await new Promise(r => setTimeout(r, 150));
    }}
    return false;
  }};
  let tries = 0;
  const run = () => {{
    let data;
    try {{ data = extract(); }} catch (e) {{ data = {{ t: '', i: [] }}; }}
    if (data.i.length === 0 && tries < 10) {{
      tries++;
      setTimeout(run, 300);
      return;
    }}
    const payload = JSON.stringify(data);
    if (payload.length <= TITLE_SAFE_PAYLOAD_MAX) {{
      // document.title is truncated at 4096 chars by WebView2, so only small payloads
      // use it as an eager fallback while the primary localhost POST runs.
      // The nonce binds the title channel to this fetch (seq alone is guessable).
      document.title = '{prefix}{seq}__{nonce}__' + payload;
      send(payload);
    }} else {{
      send(payload).then(ok => {{
        if (!ok) document.title = '{prefix}{seq}__{nonce}__' + JSON.stringify({{ t: '', i: [] }});
      }});
    }}
  }};
  run();
}})();"#,
                        port = callback_port,
                        path = callback_path,
                        nonce = nonce,
                        seq = seq,
                        prefix = ARCA_PACK_PREFIX,
                        max_items = super::network::MAX_SCRAPE_ITEMS
                    );
                    let _ = window.eval(&script);
                }
            }
        })
        .on_document_title_changed(move |window, raw_title| {
            if raw_title == ARCA_AUTH_OK_TITLE {
                let state = app_for_title.state::<ArcaSessionState>();
                let current_epoch = state.auth_epoch.load(Ordering::SeqCst);
                if state
                    .login_completed
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_err()
                {
                    return;
                }

                let win = window.clone();
                let app_handle = app_for_title.clone();
                tauri::async_runtime::spawn(async move {
                    let Some(cookie_header) = extract_cookies_from_window(&win) else {
                        let st = app_handle.state::<ArcaSessionState>();
                        st.login_completed.store(false, Ordering::SeqCst);
                        if st.auth_epoch.load(Ordering::SeqCst) == current_epoch {
                            let _ = app_handle.emit(
                                "arca-login-error",
                                "아카라이브 로그인 쿠키를 읽지 못했습니다.".to_string(),
                            );
                        }
                        return;
                    };
                    match save_arca_cookie_header(&app_handle, Some(cookie_header), Some(current_epoch), false) {
                        Ok(true) => {
                            super::network::reset_arca_api_skip();
                            let _ = app_handle.emit("arca-login-changed", true);
                            let _ = win.set_always_on_top(false);
                            let _ = win.set_skip_taskbar(true);
                            let _ = win.hide();
                            if let Some(main_win) = app_handle.get_webview_window("main") {
                                let _ = main_win.show();
                                let _ = main_win.set_focus();
                            }
                        }
                        Ok(false) => {
                            app_handle
                                .state::<ArcaSessionState>()
                                .login_completed
                                .store(false, Ordering::SeqCst);
                            let _ = app_handle.emit(
                                "arca-login-error",
                                "로그인 세션 상태가 변경되었습니다. 다시 로그인해주세요.".to_string(),
                            );
                        }
                        Err(err) => {
                            app_handle
                                .state::<ArcaSessionState>()
                                .login_completed
                                .store(false, Ordering::SeqCst);
                            let _ = app_handle.emit("arca-login-error", err);
                        }
                    }
                });
                return;
            }

            if let Some(rest) = raw_title.strip_prefix(ARCA_PACK_PREFIX) {
                if let Some((seq_str, after_seq)) = rest.split_once("__") {
                    if let Some((nonce, payload)) = after_seq.split_once("__") {
                        if let Ok(seq) = seq_str.parse::<u64>() {
                            if let Some(active) =
                                take_pack_fetch_if_epoch(&app_for_title, Some(seq), Some(nonce))
                            {
                                match serde_json::from_str::<serde_json::Value>(payload) {
                                    Ok(value) => {
                                        let outcome =
                                            match super::network::parse_pack_payload(&value) {
                                                super::network::PackPayloadOutcome::Data {
                                                    title,
                                                    items,
                                                } => PackPageOutcome::Found { title, items },
                                                super::network::PackPayloadOutcome::AuthExpired => {
                                                    PackPageOutcome::AuthExpired
                                                }
                                                super::network::PackPayloadOutcome::Failed => {
                                                    PackPageOutcome::Failed
                                                }
                                            };
                                        let _ = active.tx.send(outcome);
                                    }
                                    Err(_) => {
                                        let _ = active.tx.send(PackPageOutcome::Failed);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        })
        .build()
        .map_err(|e| format!("로그인 창을 열지 못했습니다: {}", e))?;

    let win_for_event = login_window.clone();
    login_window.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            if app_for_event
                .state::<ArcaSessionState>()
                .login_completed
                .load(Ordering::SeqCst)
            {
                api.prevent_close();
                let _ = win_for_event.set_always_on_top(false);
                let _ = win_for_event.set_skip_taskbar(true);
                let _ = win_for_event.hide();
            }
        }
        tauri::WindowEvent::Destroyed => {
            clear_pack_page_fetch_sender(&app_for_event);
            let st = app_for_event.state::<ArcaSessionState>();
            let completed = st.login_completed.swap(false, Ordering::SeqCst);
            let is_logout = st.logging_out.swap(false, Ordering::SeqCst);
            let destroyed_epoch = st.auth_epoch.load(Ordering::SeqCst);
            if is_logout {
                if let Some(dir) = arca_webview_data_dir(&app_for_event) {
                    let app_cleanup = app_for_event.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                        if app_cleanup
                            .state::<ArcaSessionState>()
                            .auth_epoch
                            .load(Ordering::SeqCst)
                            == destroyed_epoch
                            && dir.exists()
                        {
                            let _ = fs::remove_dir_all(&dir);
                        }
                    });
                }
            } else if !completed {
                if get_arca_cookie_header(&app_for_event).is_some() {
                    st.login_completed.store(true, Ordering::SeqCst);
                }
                let _ = app_for_event.emit("arca-login-cancelled", ());
            }
            if !is_logout && completed {
                return;
            }
            if let Some(main_win) = app_for_event.get_webview_window("main") {
                let _ = main_win.show();
                let _ = main_win.set_focus();
            }
        }
        _ => {}
    });

    Ok(login_window)
}

pub(crate) fn get_or_spawn_hidden_arca_webview(
    app: &AppHandle,
    initial_url: Url,
) -> Option<(tauri::WebviewWindow, bool)> {
    if let Some(existing) = app.get_webview_window(ARCA_LOGIN_LABEL) {
        if existing.is_visible().unwrap_or(false) {
            return None;
        }
        return Some((existing, false));
    }
    let win = build_arca_webview(app, initial_url, false).ok()?;
    Some((win, true))
}

#[tauri::command]
pub async fn open_arca_login(app: AppHandle) -> Result<(), String> {
    let login_url: Url = ARCA_LOGIN_URL
        .parse()
        .map_err(|e| format!("Invalid login URL: {}", e))?;

    clear_pack_page_fetch_sender(&app);
    super::network::reset_arca_api_skip();
    {
        let state = app.state::<ArcaSessionState>();
        let _guard = state
            .cookie_header
            .lock()
            .map_err(|_| "Failed to lock Arca session state".to_string())?;
        state.login_completed.store(false, Ordering::SeqCst);
        // Invalidate any in-flight login/title tasks from previous attempts.
        state.auth_epoch.fetch_add(1, Ordering::SeqCst);
    }

    if let Some(existing) = app.get_webview_window(ARCA_LOGIN_LABEL) {
        let _ = existing.navigate(login_url);
        let _ = existing.set_skip_taskbar(false);
        let _ = existing.set_always_on_top(true);
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    build_arca_webview(&app, login_url, true)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_arca_authenticated_page() {
        assert!(is_arca_authenticated_page(&Url::parse("https://arca.live/").unwrap()));
        assert!(is_arca_authenticated_page(&Url::parse("https://arca.live/e/53122").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/u/login").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/u/login?goto=/").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/u/otp").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/u/captcha").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/error").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live/cdn-cgi/challenge-platform").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("http://arca.live/").unwrap()));
        assert!(!is_arca_authenticated_page(&Url::parse("https://arca.live.evil.com/").unwrap()));
    }
}
