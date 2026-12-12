//! HTTP client for the Keyra server (keyra-server/protocol/API.md).
//!
//! Errors are stable strings for the frontend: `api:<server_code>` (`api:rate_limited`
//! for every 429), `offline` for network failures and `session_expired` when the
//! refresh token is no longer accepted. They never contain tokens or bodies.
//!
//! Authenticated calls use the in-memory access token. It is refreshed when fewer
//! than 60 s remain or when the server answers `401 unauthorized`; the request is then
//! retried once. Refreshes are serialised through one async mutex, so two concurrent
//! calls never both rotate the refresh token: the second waits and reuses the result.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;
use url::{Host, Url};
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(30);
/// Refresh the access token when fewer than this many seconds remain.
const REFRESH_MARGIN: Duration = Duration::from_secs(60);
/// Cap for a server-supplied `expiresIn`.
const MAX_EXPIRES_IN: u64 = 24 * 3600;
/// Largest response body read (`api:response_too_large` beyond it).
const MAX_BODY: usize = 8 * 1024 * 1024;
/// A sync pull page can hold up to 1000 records of up to 1 MB each, bounded in total by
/// the 50 MB record quota; base64 and JSON framing put that near 70 MB.
const MAX_SYNC_BODY: usize = 96 * 1024 * 1024;

/// Where the tokens live: the account session (memory) and `account.keyra` (refresh).
pub(crate) trait TokenStore: Send + Sync {
    /// The access token and when it expires.
    fn access(&self) -> Result<Option<(String, Instant)>, String>;
    fn set_access(&self, access: Option<(String, Instant)>) -> Result<(), String>;
    fn refresh_token(&self) -> Result<Option<Zeroizing<String>>, String>;
    fn set_refresh_token(&self, token: Option<&str>) -> Result<(), String>;
    fn set_session_id(&self, id: Option<String>) -> Result<(), String>;
}

/// The Tokens object of signup finish, login, 2FA, refresh and recovery finish.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tokens {
    pub(crate) access_token: Zeroizing<String>,
    pub(crate) refresh_token: Zeroizing<String>,
    pub(crate) expires_in: u64,
    pub(crate) session_id: String,
}

impl Tokens {
    pub(crate) fn parse(value: &Value) -> Result<Tokens, String> {
        Tokens::deserialize(value).map_err(|_| "api:invalid_response".to_string())
    }

    pub(crate) fn expires_at(&self) -> Instant {
        Instant::now() + Duration::from_secs(self.expires_in.min(MAX_EXPIRES_IN))
    }

    /// Stores the rotated refresh token first (it must not be lost), then the access token.
    pub(crate) fn store(&self, tokens: &dyn TokenStore) -> Result<(), String> {
        tokens.set_refresh_token(Some(self.refresh_token.as_str()))?;
        self.store_memory(tokens)
    }

    /// The access token and session id only (the refresh token is already on disk).
    pub(crate) fn store_memory(&self, tokens: &dyn TokenStore) -> Result<(), String> {
        tokens.set_access(Some((self.access_token.to_string(), self.expires_at())))?;
        tokens.set_session_id(Some(self.session_id.clone()))
    }
}

/// The one `reqwest::Client` (rustls, 30 s timeout, no redirects: the API never
/// redirects except attachment downloads, which are followed explicitly without the token).
pub(crate) fn http() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            // Same provider the updater installs; an earlier install is fine.
            let _ = rustls::crypto::ring::default_provider().install_default();
            reqwest::Client::builder()
                .tls_backend_rustls()
                .timeout(TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("HTTP client")
        })
        .clone()
}

/// Validates a server address: `https://` for any host, `http://` only for
/// `localhost`, `127.0.0.1` and `[::1]`; no credentials, query or fragment. A trailing
/// `/` is dropped. Anything else is `invalid_server`.
pub(crate) fn parse_server(raw: &str) -> Result<Url, String> {
    let bad = || "invalid_server".to_string();
    let url = Url::parse(raw.trim().trim_end_matches('/')).map_err(|_| bad())?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(bad());
    }
    let ok = match (url.scheme(), url.host()) {
        ("https", Some(_)) => true,
        ("http", Some(Host::Domain(d))) => d == "localhost",
        ("http", Some(Host::Ipv4(ip))) => ip == Ipv4Addr::LOCALHOST,
        ("http", Some(Host::Ipv6(ip))) => ip == Ipv6Addr::LOCALHOST,
        _ => false,
    };
    if ok {
        Ok(url)
    } else {
        Err(bad())
    }
}

/// The canonical text form of a server address (no trailing `/`).
pub(crate) fn server_text(url: &Url) -> String {
    url.as_str().trim_end_matches('/').to_string()
}

pub(crate) struct Client<'a> {
    pub(crate) base: Url,
    http: reqwest::Client,
    auth: Option<(&'a dyn TokenStore, &'a tokio::sync::Mutex<()>)>,
}

/// Snake-case server codes only; anything else is replaced so no body leaks into errors.
fn api_error(status: u16, body: &str) -> String {
    if status == 429 {
        return "api:rate_limited".into();
    }
    let code = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
        .filter(|c| !c.is_empty() && c.len() <= 64 && c.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'));
    match code {
        Some(code) => format!("api:{code}"),
        None => format!("api:http_{status}"),
    }
}

fn fresh(expires: Instant) -> bool {
    expires.checked_duration_since(Instant::now()).is_some_and(|left| left >= REFRESH_MARGIN)
}

impl<'a> Client<'a> {
    /// A client for unauthenticated routes (signup, login, recovery).
    pub(crate) fn anonymous(base: Url, http: reqwest::Client) -> Self {
        Client { base, http, auth: None }
    }

    /// A client that can also make authenticated calls with `tokens`.
    pub(crate) fn authed(base: Url, http: reqwest::Client, tokens: &'a dyn TokenStore, refresh_lock: &'a tokio::sync::Mutex<()>) -> Self {
        Client { base, http, auth: Some((tokens, refresh_lock)) }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", server_text(&self.base), path)
    }

    /// One request; `Err` for a network failure or a non-2xx status (with that status).
    async fn send(&self, method: &Method, path: &str, body: Option<&Value>, token: Option<&str>) -> Result<Value, (u16, String)> {
        let mut req = self.http.request(method.clone(), self.url(path));
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(body);
        }
        let mut res = req.send().await.map_err(|_| (0, "offline".to_string()))?;
        let status = res.status().as_u16();
        let cap = if *method == Method::GET && (path == "/v1/sync" || path.starts_with("/v1/sync?")) { MAX_SYNC_BODY } else { MAX_BODY };
        let too_large = || (status, "api:response_too_large".to_string());
        if res.content_length().is_some_and(|n| n > cap as u64) {
            return Err(too_large());
        }
        let mut raw = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| (0, "offline".to_string()))? {
            if raw.len() + chunk.len() > cap {
                return Err(too_large());
            }
            raw.extend_from_slice(&chunk);
        }
        let text = String::from_utf8_lossy(&raw);
        if !(200..300).contains(&status) {
            return Err((status, api_error(status, &text)));
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text).map_err(|_| (status, "api:invalid_response".to_string()))
    }

    pub(crate) async fn call(&self, method: Method, path: &str, body: Option<Value>, auth: bool) -> Result<Value, String> {
        if !auth {
            return self.send(&method, path, body.as_ref(), None).await.map_err(|(_, e)| e);
        }
        let token = self.token(None).await?;
        match self.send(&method, path, body.as_ref(), Some(&token)).await {
            Err((401, e)) if e == "api:unauthorized" => {
                let token = self.token(Some(&token)).await?;
                match self.send(&method, path, body.as_ref(), Some(&token)).await {
                    // A token fresh from the refresh endpoint is still refused: the session is gone.
                    Err((401, e)) if e == "api:unauthorized" => Err("session_expired".into()),
                    other => other.map_err(|(_, e)| e),
                }
            }
            other => other.map_err(|(_, e)| e),
        }
    }

    /// A usable access token. `stale` is a token the server just refused; it is never
    /// returned again. Only one refresh runs at a time; a caller that waited for it
    /// reuses the token it produced.
    async fn token(&self, stale: Option<&str>) -> Result<String, String> {
        let (tokens, lock) = self.auth.ok_or_else(|| "vault_locked".to_string())?;
        let usable = |access: Option<(String, Instant)>| access.filter(|(t, exp)| fresh(*exp) && Some(t.as_str()) != stale).map(|(t, _)| t);
        if let Some(t) = usable(tokens.access()?) {
            return Ok(t);
        }
        let _guard = lock.lock().await;
        if let Some(t) = usable(tokens.access()?) {
            return Ok(t);
        }
        self.refresh(tokens).await
    }

    async fn refresh(&self, tokens: &dyn TokenStore) -> Result<String, String> {
        let Some(refresh) = tokens.refresh_token()? else {
            tokens.set_access(None)?;
            return Err("session_expired".into());
        };
        let body = serde_json::json!({ "refreshToken": refresh.as_str() });
        match self.send(&Method::POST, "/v1/auth/refresh", Some(&body), None).await {
            Ok(value) => {
                let fresh = Tokens::parse(&value)?;
                fresh.store(tokens)?;
                Ok(fresh.access_token.to_string())
            }
            Err((_, e)) if e == "api:invalid_refresh_token" || e == "api:session_revoked" => {
                // The cache stays usable offline; the frontend asks for the password again.
                // A token stored meanwhile (a re-login) is newer and is kept.
                if tokens.refresh_token()?.as_deref().map(String::as_str) == Some(refresh.as_str()) {
                    tokens.set_access(None)?;
                    tokens.set_refresh_token(None)?;
                }
                Err("session_expired".into())
            }
            Err((_, e)) => Err(e),
        }
    }
}

#[cfg(test)]
pub(crate) mod mock {
    //! A tiny HTTP server on 127.0.0.1:0 answering from a closure, recording every request.

    use std::sync::{Arc, Mutex};
    use std::thread;

    #[derive(Clone, Debug)]
    pub(crate) struct Seen {
        pub method: String,
        pub path: String,
        pub bearer: Option<String>,
        pub body: String,
    }

    pub(crate) type Handler = dyn Fn(&Seen) -> (u16, String) + Send + Sync;

    pub(crate) struct Mock {
        pub base: String,
        pub seen: Arc<Mutex<Vec<Seen>>>,
        server: Arc<tiny_http::Server>,
    }

    impl Mock {
        pub(crate) fn start(handler: impl Fn(&Seen) -> (u16, String) + Send + Sync + 'static) -> Mock {
            let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
            let base = format!("http://127.0.0.1:{}", server.server_addr().to_ip().unwrap().port());
            let seen = Arc::new(Mutex::new(Vec::new()));
            let handler: Arc<Handler> = Arc::new(handler);
            let (srv, log) = (server.clone(), seen.clone());
            thread::spawn(move || {
                for mut req in srv.incoming_requests() {
                    let mut body = String::new();
                    let _ = req.as_reader().read_to_string(&mut body);
                    let bearer = req
                        .headers()
                        .iter()
                        .find(|h| h.field.equiv("authorization"))
                        .and_then(|h| h.value.as_str().strip_prefix("Bearer ").map(str::to_string));
                    let s = Seen { method: req.method().as_str().to_string(), path: req.url().to_string(), bearer, body };
                    log.lock().unwrap().push(s.clone());
                    let handler = handler.clone();
                    // One thread per request so concurrent client calls really overlap.
                    thread::spawn(move || {
                        let (status, text) = handler(&s);
                        let header = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
                        let _ = req.respond(tiny_http::Response::from_string(text).with_status_code(status).with_header(header));
                    });
                }
            });
            Mock { base, seen, server }
        }

        pub(crate) fn paths(&self) -> Vec<String> {
            self.seen.lock().unwrap().iter().map(|s| format!("{} {}", s.method, s.path)).collect()
        }
    }

    impl Drop for Mock {
        fn drop(&mut self) {
            self.server.unblock();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::mock::Mock;
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemTokens {
        access: Mutex<Option<(String, Instant)>>,
        refresh: Mutex<Option<String>>,
        session: Mutex<Option<String>>,
    }

    impl MemTokens {
        fn new(access: &str, valid_for: Duration, refresh: &str) -> Self {
            let t = MemTokens::default();
            *t.access.lock().unwrap() = Some((access.into(), Instant::now() + valid_for));
            *t.refresh.lock().unwrap() = Some(refresh.into());
            t
        }
        fn access_token(&self) -> Option<String> {
            self.access.lock().unwrap().as_ref().map(|(t, _)| t.clone())
        }
        fn refresh_value(&self) -> Option<String> {
            self.refresh.lock().unwrap().clone()
        }
    }

    impl TokenStore for MemTokens {
        fn access(&self) -> Result<Option<(String, Instant)>, String> {
            Ok(self.access.lock().unwrap().clone())
        }
        fn set_access(&self, access: Option<(String, Instant)>) -> Result<(), String> {
            *self.access.lock().unwrap() = access;
            Ok(())
        }
        fn refresh_token(&self) -> Result<Option<Zeroizing<String>>, String> {
            Ok(self.refresh.lock().unwrap().clone().map(Zeroizing::new))
        }
        fn set_refresh_token(&self, token: Option<&str>) -> Result<(), String> {
            *self.refresh.lock().unwrap() = token.map(str::to_string);
            Ok(())
        }
        fn set_session_id(&self, id: Option<String>) -> Result<(), String> {
            *self.session.lock().unwrap() = id;
            Ok(())
        }
    }

    fn tokens_json(n: u32) -> String {
        format!(r#"{{"accessToken":"at{n}","refreshToken":"rt{n}","expiresIn":900,"sessionId":"sess"}}"#)
    }

    /// Accepts only `at2` on `/v1/account`; refresh `rt1` -> tokens 2.
    fn rotating_server() -> Mock {
        Mock::start(|r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/auth/refresh") if r.body.contains("\"rt1\"") => (200, tokens_json(2)),
            ("POST", "/v1/auth/refresh") => (401, r#"{"error":"session_revoked"}"#.into()),
            ("GET", "/v1/account") if r.bearer.as_deref() == Some("at2") => (200, r#"{"email":"a@b.c"}"#.into()),
            ("GET", "/v1/account") => (401, r#"{"error":"unauthorized"}"#.into()),
            _ => (404, r#"{"error":"not_found"}"#.into()),
        })
    }

    fn run<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn refreshes_when_the_token_is_about_to_expire() {
        let mock = rotating_server();
        let tokens = MemTokens::new("at1", Duration::from_secs(30), "rt1");
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &tokens, &lock);
        let v = run(client.call(Method::GET, "/v1/account", None, true)).unwrap();
        assert_eq!(v["email"], "a@b.c");
        // The near-expiry token was never sent; the rotated refresh token is persisted.
        assert_eq!(mock.paths(), ["POST /v1/auth/refresh", "GET /v1/account"]);
        assert_eq!(tokens.refresh_value().as_deref(), Some("rt2"));
        assert_eq!(tokens.access_token().as_deref(), Some("at2"));
        assert_eq!(tokens.session.lock().unwrap().as_deref(), Some("sess"));
    }

    #[test]
    fn refreshes_and_retries_once_on_401() {
        let mock = rotating_server();
        let tokens = MemTokens::new("at1", Duration::from_secs(800), "rt1");
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &tokens, &lock);
        let v = run(client.call(Method::GET, "/v1/account", None, true)).unwrap();
        assert_eq!(v["email"], "a@b.c");
        assert_eq!(mock.paths(), ["GET /v1/account", "POST /v1/auth/refresh", "GET /v1/account"]);
        let bearers: Vec<_> = mock.seen.lock().unwrap().iter().map(|s| s.bearer.clone()).collect();
        assert_eq!(bearers, [Some("at1".into()), None, Some("at2".into())]);
        assert_eq!(tokens.refresh_value().as_deref(), Some("rt2"));
    }

    #[test]
    fn a_refused_fresh_token_is_session_expired_without_looping() {
        let mock = Mock::start(|r| match r.path.as_str() {
            "/v1/auth/refresh" => (200, tokens_json(2)),
            _ => (401, r#"{"error":"unauthorized"}"#.into()),
        });
        let tokens = MemTokens::new("at1", Duration::from_secs(800), "rt1");
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &tokens, &lock);
        assert_eq!(run(client.call(Method::GET, "/v1/account", None, true)).unwrap_err(), "session_expired");
        assert_eq!(mock.paths().len(), 3);
    }

    #[test]
    fn revoked_or_invalid_refresh_is_session_expired() {
        for code in ["session_revoked", "invalid_refresh_token"] {
            let body = format!(r#"{{"error":"{code}"}}"#);
            let mock = Mock::start(move |_| (401, body.clone()));
            let tokens = MemTokens::new("at1", Duration::from_secs(5), "rt1");
            let lock = tokio::sync::Mutex::new(());
            let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &tokens, &lock);
            assert_eq!(run(client.call(Method::GET, "/v1/sync?since=0", None, true)).unwrap_err(), "session_expired");
            // The dead tokens are dropped; nothing but the refresh was attempted.
            assert_eq!(mock.paths(), ["POST /v1/auth/refresh"]);
            assert!(tokens.access_token().is_none() && tokens.refresh_value().is_none());
        }
    }

    #[test]
    fn a_failed_refresh_keeps_a_token_stored_meanwhile() {
        // A re-login stores a new refresh token while a refresh with the dead one is in flight.
        let tokens = std::sync::Arc::new(MemTokens::new("at1", Duration::from_secs(5), "rt-dead"));
        let shared = tokens.clone();
        let mock = Mock::start(move |_| {
            shared.set_refresh_token(Some("rt-new")).unwrap();
            (401, r#"{"error":"invalid_refresh_token"}"#.into())
        });
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &*tokens, &lock);
        assert_eq!(run(client.call(Method::GET, "/v1/account", None, true)).unwrap_err(), "session_expired");
        assert_eq!(tokens.refresh_value().as_deref(), Some("rt-new"));
    }

    #[test]
    fn no_refresh_token_is_session_expired() {
        let tokens = MemTokens::default();
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server("http://127.0.0.1:9").unwrap(), http(), &tokens, &lock);
        assert_eq!(run(client.call(Method::GET, "/v1/account", None, true)).unwrap_err(), "session_expired");
    }

    #[test]
    fn concurrent_calls_share_one_refresh() {
        let refreshes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = refreshes.clone();
        let mock = Mock::start(move |r| match r.path.as_str() {
            "/v1/auth/refresh" => {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(300));
                if r.body.contains("\"rt1\"") {
                    (200, tokens_json(2))
                } else {
                    (401, r#"{"error":"session_revoked"}"#.into())
                }
            }
            _ if r.bearer.as_deref() == Some("at2") => (200, "{}".into()),
            _ => (401, r#"{"error":"unauthorized"}"#.into()),
        });
        let tokens = MemTokens::new("at1", Duration::from_secs(1), "rt1");
        let lock = tokio::sync::Mutex::new(());
        let client = Client::authed(parse_server(&mock.base).unwrap(), http(), &tokens, &lock);
        let (a, b) = run(async {
            tokio::join!(client.call(Method::GET, "/v1/account", None, true), client.call(Method::GET, "/v1/account/sessions", None, true))
        });
        assert!(a.is_ok() && b.is_ok(), "{a:?} {b:?}");
        assert_eq!(refreshes.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(tokens.refresh_value().as_deref(), Some("rt2"));
    }

    #[test]
    fn server_error_codes_map_to_api_strings() {
        let mock = Mock::start(|r| match r.path.as_str() {
            "/v1/auth/login" => (401, r#"{"error":"invalid_credentials"}"#.into()),
            "/v1/auth/prelogin" => (429, "".into()),
            "/v1/recovery/verify" => (400, r#"{"error":"Bad <html> secret-token"}"#.into()),
            "/v1/health" => (200, r#"{"ok":true}"#.into()),
            "/v1/auth/signup/start" => (202, "".into()),
            _ => (500, "<html>oops</html>".into()),
        });
        let client = Client::anonymous(parse_server(&mock.base).unwrap(), http());
        let call = |path: &'static str| run(client.call(Method::POST, path, Some(serde_json::json!({})), false));
        assert_eq!(call("/v1/auth/login").unwrap_err(), "api:invalid_credentials");
        assert_eq!(call("/v1/auth/prelogin").unwrap_err(), "api:rate_limited");
        // Codes that are not snake_case never pass body text through.
        assert_eq!(call("/v1/recovery/verify").unwrap_err(), "api:http_400");
        assert_eq!(call("/v1/other").unwrap_err(), "api:http_500");
        assert_eq!(call("/v1/health").unwrap()["ok"], true);
        assert_eq!(call("/v1/auth/signup/start").unwrap(), Value::Null);
        // An authenticated call needs a token store.
        assert_eq!(run(client.call(Method::GET, "/v1/account", None, true)).unwrap_err(), "vault_locked");
    }

    #[test]
    fn oversized_responses_are_refused() {
        let big = format!("{{\"pad\":\"{}\"}}", "x".repeat(9 * 1024 * 1024));
        let mock = Mock::start(move |_| (200, big.clone()));
        let client = Client::anonymous(parse_server(&mock.base).unwrap(), http());
        assert_eq!(run(client.call(Method::GET, "/v1/account", None, false)).unwrap_err(), "api:response_too_large");
        // A sync page may be larger (up to the account's record quota).
        assert!(run(client.call(Method::GET, "/v1/sync?since=0", None, false)).is_ok());
    }

    #[test]
    fn tokens_hold_secrets_in_zeroizing() {
        let t = Tokens::parse(&serde_json::from_str(&tokens_json(7)).unwrap()).unwrap();
        let (refresh, access): (&Zeroizing<String>, &Zeroizing<String>) = (&t.refresh_token, &t.access_token);
        assert_eq!((refresh.as_str(), access.as_str()), ("rt7", "at7"));
    }

    #[test]
    fn connection_refused_is_offline() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        // The listener is dropped here, so nothing accepts on that port.
        let client = Client::anonymous(parse_server(&format!("http://127.0.0.1:{port}")).unwrap(), http());
        assert_eq!(run(client.call(Method::GET, "/v1/health", None, false)).unwrap_err(), "offline");
    }

    #[test]
    fn server_addresses() {
        let ok = |s: &str| parse_server(s).map(|u| server_text(&u));
        assert_eq!(ok("https://api.keyra.app/").unwrap(), "https://api.keyra.app");
        assert_eq!(ok("  https://keyra.example.com:8443/keyra/ ").unwrap(), "https://keyra.example.com:8443/keyra");
        assert_eq!(ok("http://localhost:8787").unwrap(), "http://localhost:8787");
        assert_eq!(ok("http://127.0.0.1:8787/").unwrap(), "http://127.0.0.1:8787");
        assert_eq!(ok("http://[::1]:8787").unwrap(), "http://[::1]:8787");
        for bad in [
            "http://api.keyra.app",
            "http://192.168.1.2:8787",
            "http://localhost.evil.com",
            "http://127.0.0.2",
            "ftp://api.keyra.app",
            "https://user:pw@api.keyra.app",
            "https://api.keyra.app/?x=1",
            "api.keyra.app",
            "",
        ] {
            assert_eq!(parse_server(bad).err().as_deref(), Some("invalid_server"), "{bad}");
        }
    }
}
