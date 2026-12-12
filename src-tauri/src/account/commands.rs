//! Account and auth commands (keyra-server/protocol/API.md, PROTOCOL.md section 4).
//!
//! Every input and output is serde camelCase. Errors are the stable strings of
//! [`super::http`] plus `invalid_server`, `unsupported_kdf`, `password_too_short`,
//! `invalid_recovery_code`, `wrong_password`, `vault_locked` and `wrong_mode`.
//!
//! The server address is taken from the command argument only while signing up,
//! signing in or recovering; afterwards it comes from the account session (the sealed
//! metadata of `account.keyra`), never from the file's clear copy.
//!
//! Signing in (or recovering) on a device whose `account.keyra` belongs to the same
//! account keeps that cache and its unsynced edits. A file of another account (or one
//! that no longer opens) is set aside as `account-replaced-<time>.keyra` (an account
//! backup that `vault_import` can open with its old password) rather than deleted.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::{rngs::OsRng, RngCore};
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use super::cache;
use super::crypto::{self, EncBlob, Kdf};
use super::http::{self, Client, TokenStore, Tokens};
use crate::vault::VaultState;

/// KDF parameters for new password material (PROTOCOL.md defaults). Tests use less
/// memory so they stay fast; the debug-build lower bound of `check_kdf` allows it.
const NEW_KDF: Kdf = if cfg!(test) { Kdf { m: 1024, t: 3, p: 1 } } else { Kdf { m: 65536, t: 3, p: 1 } };
const MIN_PASSWORD_LEN: usize = 8;
/// A 2FA challenge (and the wrap key kept with it) lives at most this long.
const CHALLENGE_TTL: Duration = Duration::from_secs(5 * 60);
const DEVICE_FALLBACK: &str = "Keyra Desktop";
/// The server's limit (zod `max(64)` counts UTF-16 code units).
const DEVICE_MAX_UTF16: usize = 64;

/// Network state shared by the account commands.
#[derive(Default)]
pub struct AccountNet {
    /// Serialises token refreshes (see [`http::Client`]).
    refresh: tokio::sync::Mutex<()>,
    /// A sign-in waiting for its 2FA code.
    pending: Mutex<Option<Pending>>,
}

/// What a sign-in needs to finish once the server accepted the password.
#[derive(Clone)]
struct LoginCtx {
    server: String,
    email: String,
    device: String,
    kdf: Kdf,
    salt: [u8; 16],
    wrap: Zeroizing<[u8; 32]>,
    /// Re-login of the open account (`session_expired`): keep the session and cache.
    relogin: bool,
}

struct Pending {
    challenge: String,
    ctx: LoginCtx,
    created: Instant,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "status")]
pub enum LoginResult {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "2fa")]
    TwoFactor { challenge: String },
}

/// A new kit code. The server has already accepted it when this is returned, so it is
/// handed back even if the local write failed (`localSaved: false`): the frontend shows
/// it and then asks the user to sign in again.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryKit {
    recovery_code: String,
    local_saved: bool,
}

#[derive(Serialize)]
pub struct TotpSetup {
    secret: String,
    uri: String,
}

/// Tokens of the open account session: access token in memory, refresh token sealed
/// in `account.keyra`.
pub(crate) struct SessionTokens<'a> {
    pub(crate) app: &'a AppHandle,
    pub(crate) state: &'a VaultState,
}

impl TokenStore for SessionTokens<'_> {
    fn access(&self) -> Result<Option<(String, Instant)>, String> {
        cache::access_token(self.state)
    }
    fn set_access(&self, access: Option<(String, Instant)>) -> Result<(), String> {
        cache::set_access_token(self.state, access)
    }
    fn refresh_token(&self) -> Result<Option<Zeroizing<String>>, String> {
        cache::read_refresh(self.app, self.state)
    }
    fn set_refresh_token(&self, token: Option<&str>) -> Result<(), String> {
        cache::write_refresh(self.app, self.state, token)
    }
    fn set_session_id(&self, id: Option<String>) -> Result<(), String> {
        cache::set_session_id(self.state, id)
    }
}

// ---- small helpers -----------------------------------------------------------

fn anon(server: &str) -> Result<(Client<'static>, String), String> {
    let url = http::parse_server(server)?;
    let text = http::server_text(&url);
    Ok((Client::anonymous(url, http::http()), text))
}

/// A client for the open account session; the server comes from the session only.
pub(crate) fn authed<'a>(state: &VaultState, net: &'a AccountNet, tokens: &'a dyn TokenStore) -> Result<Client<'a>, String> {
    let url = http::parse_server(&cache::server(state)?)?;
    Ok(Client::authed(url, http::http(), tokens, &net.refresh))
}

/// The server trims and lowercases emails; do the same so the cached copy matches.
fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

/// The host name (`COMPUTERNAME` on Windows, else `HOSTNAME`), or "Keyra Desktop".
fn default_device_name() -> String {
    let host = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default();
    device_name(Some(host))
}

/// Trimmed and cut to the server's 64 UTF-16 units; empty falls back to "Keyra Desktop".
fn device_name(given: Option<String>) -> String {
    let given = given.unwrap_or_default();
    let mut used = 0;
    let name: String = given
        .trim()
        .chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= DEVICE_MAX_UTF16
        })
        .collect();
    let name = name.trim();
    if name.is_empty() {
        DEVICE_FALLBACK.to_string()
    } else {
        name.to_string()
    }
}

fn pick_device_name(given: Option<String>) -> String {
    match given.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => device_name(given),
        _ => default_device_name(),
    }
}

fn check_password(password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        Err("password_too_short".into())
    } else {
        Ok(())
    }
}

fn random<const N: usize>() -> Zeroizing<[u8; N]> {
    let mut out = Zeroizing::new([0u8; N]);
    OsRng.fill_bytes(out.as_mut());
    out
}

fn bad_response() -> String {
    "api:invalid_response".into()
}

fn blob_of(value: &Value) -> Result<EncBlob, String> {
    serde_json::from_value(value.clone()).map_err(|_| bad_response())
}

fn str_of<'v>(value: &'v Value, key: &str) -> Result<&'v str, String> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(bad_response)
}

fn unwrap_key(wrap: &[u8; 32], blob: &EncBlob) -> Result<Zeroizing<[u8; 32]>, String> {
    let raw = crypto::open(wrap, blob, crypto::VAULT_KEY_AAD).map_err(|_| bad_response())?;
    let key: [u8; 32] = raw.as_slice().try_into().map_err(|_| bad_response())?;
    Ok(Zeroizing::new(key))
}

fn with_lang(mut body: Value, lang: Option<String>) -> Value {
    if let (Some(lang), Some(obj)) = (lang, body.as_object_mut()) {
        obj.insert("lang".into(), lang.into());
    }
    body
}

/// Argon2id off the async runtime.
async fn derive(password: &str, salt: &[u8; 16], kdf: Kdf) -> Result<Zeroizing<[u8; 32]>, String> {
    crypto::check_kdf(kdf)?;
    let password = Zeroizing::new(password.to_string());
    let salt = *salt;
    tauri::async_runtime::spawn_blocking(move || crypto::master_key(&password, &salt, kdf))
        .await
        .map_err(|_| "kdf_failed".to_string())?
}

/// `prelogin`: the account's salt and (bounded) KDF parameters.
async fn prelogin(client: &Client<'_>, email: &str) -> Result<(Kdf, [u8; 16]), String> {
    let v = client.call(Method::POST, "/v1/auth/prelogin", Some(json!({ "email": email })), false).await?;
    let kdf: Kdf = serde_json::from_value(v.get("kdf").cloned().unwrap_or_default()).map_err(|_| bad_response())?;
    crypto::check_kdf(kdf)?;
    let salt = B64.decode(str_of(&v, "kdfSalt")?).map_err(|_| bad_response())?;
    Ok((kdf, salt.try_into().map_err(|_| bad_response())?))
}

/// The current `authKey` for re-authenticating account routes.
async fn current_auth_key(client: &Client<'_>, email: &str, password: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let (kdf, salt) = prelogin(client, email).await?;
    let master = derive(password, &salt, kdf).await?;
    Ok(crypto::auth_key(master.as_ref()))
}

/// Fresh password material wrapping `vault_key`.
struct NewPassword {
    kdf: Kdf,
    salt: [u8; 16],
    auth: Zeroizing<[u8; 32]>,
    wrapped: EncBlob,
}

async fn new_password(password: &str, vault_key: &[u8; 32]) -> Result<NewPassword, String> {
    check_password(password)?;
    let salt = *random::<16>();
    let master = derive(password, &salt, NEW_KDF).await?;
    let wrapped = crypto::seal(&crypto::wrap_key(master.as_ref()), vault_key, crypto::VAULT_KEY_AAD)?;
    Ok(NewPassword { kdf: NEW_KDF, salt, auth: crypto::auth_key(master.as_ref()), wrapped })
}

/// A fresh recovery kit wrapping `vault_key`.
struct NewKit {
    code: Zeroizing<[u8; 16]>,
    auth: Zeroizing<[u8; 32]>,
    wrapped: EncBlob,
}

fn new_kit(vault_key: &[u8; 32]) -> Result<NewKit, String> {
    let code = random::<16>();
    let wrapped = crypto::seal(&crypto::recovery_wrap_key(&code), vault_key, crypto::VAULT_KEY_AAD)?;
    Ok(NewKit { auth: crypto::recovery_auth_key(&code), code, wrapped })
}

impl NewKit {
    fn text(&self) -> String {
        crypto::format_recovery_code(&self.code)
    }
}

fn kit_result(kit: &NewKit, local: Result<(), String>) -> RecoveryKit {
    RecoveryKit { recovery_code: kit.text(), local_saved: local.is_ok() }
}

/// The password + kit fields shared by `signup/finish` and `recovery/finish`.
fn material_body(pw: &NewPassword, kit: &NewKit, device: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("kdf".into(), json!(pw.kdf));
    m.insert("kdfSalt".into(), B64.encode(pw.salt).into());
    m.insert("authKey".into(), B64.encode(pw.auth.as_ref()).into());
    m.insert("wrappedVaultKey".into(), json!(pw.wrapped));
    m.insert("recoveryAuthKey".into(), B64.encode(kit.auth.as_ref()).into());
    m.insert("recoveryWrappedVaultKey".into(), json!(kit.wrapped));
    m.insert("deviceName".into(), device.into());
    m
}

// ---- sign-in flow ------------------------------------------------------------

enum LoginStep {
    Done { ctx: LoginCtx, value: Value },
    TwoFactor { ctx: LoginCtx, challenge: String },
}

/// prelogin -> Argon2 -> login. Returns the login response (tokens + wrapped vault
/// key) or the 2FA challenge, with the wrap key needed to finish.
async fn login_step(client: &Client<'_>, server: &str, email: &str, password: &str, device: &str, relogin: bool) -> Result<LoginStep, String> {
    let (kdf, salt) = prelogin(client, email).await?;
    let master = derive(password, &salt, kdf).await?;
    let ctx = LoginCtx { server: server.into(), email: email.into(), device: device.into(), kdf, salt, wrap: crypto::wrap_key(master.as_ref()), relogin };
    let body = json!({ "email": email, "authKey": B64.encode(crypto::auth_key(master.as_ref()).as_ref()), "deviceName": device });
    drop(master);
    let value = client.call(Method::POST, "/v1/auth/login", Some(body), false).await?;
    if value.get("twoFactorRequired").and_then(Value::as_bool) == Some(true) {
        let challenge = str_of(&value, "challenge")?.to_string();
        return Ok(LoginStep::TwoFactor { ctx, challenge });
    }
    Ok(LoginStep::Done { ctx, value })
}

/// The pending sign-in for `challenge`; an expired one is dropped (and its wrap key with it).
fn pending_ctx(slot: &Mutex<Option<Pending>>, challenge: &str, now: Instant) -> Result<LoginCtx, String> {
    let mut guard = slot.lock().unwrap();
    if guard.as_ref().is_some_and(|p| now.duration_since(p.created) > CHALLENGE_TTL) {
        *guard = None;
    }
    match guard.as_ref() {
        Some(p) if p.challenge == challenge => Ok(p.ctx.clone()),
        _ => Err("api:invalid_challenge".into()),
    }
}

fn clear_pending(slot: &Mutex<Option<Pending>>, challenge: &str) {
    let mut guard = slot.lock().unwrap();
    if guard.as_ref().is_some_and(|p| p.challenge == challenge) {
        *guard = None;
    }
}

/// Moves an `account.keyra` that belongs to another account (or no longer opens) out
/// of the way, with its attachment store, so nothing is deleted.
fn set_aside(app: &AppHandle) -> Result<(), String> {
    let path = cache::path(app)?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let target = path.with_file_name(format!("account-replaced-{stamp}.keyra"));
    std::fs::rename(&path, &target).map_err(|e| format!("write_failed:{e}"))?;
    let dir = crate::vault::data_dir(app)?;
    let atts = dir.join(cache::ATTACHMENT_DIR);
    if atts.exists() {
        let _ = std::fs::rename(&atts, dir.join(format!("{}-replaced-{stamp}", cache::ATTACHMENT_DIR)));
    }
    Ok(())
}

/// Opens the account session for a signed-in account and stores the session: keeps
/// this device's cache when it is the same account (updating the prelogin values),
/// otherwise writes a fresh file with an empty cache. The refresh token goes into the
/// same file write.
#[allow(clippy::too_many_arguments)]
fn adopt(app: &AppHandle, state: &VaultState, ctx_server: &str, email: &str, device: &str, kdf: Kdf, salt: &[u8; 16], wrapped: EncBlob, vault_key: Zeroizing<[u8; 32]>, tokens: &Tokens) -> Result<(), String> {
    if cache::exists(app)? {
        if cache::opens_with(app, &vault_key, ctx_server, email) {
            let key = vault_key.clone();
            cache::unlock_with_vault_key(app, state, vault_key)?;
            cache::update_credentials(app, state, &key, kdf, salt, wrapped)?;
            return tokens.store(&SessionTokens { app, state });
        }
        set_aside(app)?;
    }
    cache::create(app, state, ctx_server, email, device, kdf, salt, wrapped, vault_key, "", Some(tokens.refresh_token.as_str()))?;
    tokens.store_memory(&SessionTokens { app, state })
}

/// Finishes a sign-in from the login (or 2FA) response.
fn finish_login(app: &AppHandle, state: &VaultState, ctx: LoginCtx, value: &Value) -> Result<(), String> {
    let tokens = Tokens::parse(value)?;
    let wrapped = blob_of(value.get("wrappedVaultKey").unwrap_or(&Value::Null))?;
    let vault_key = unwrap_key(&ctx.wrap, &wrapped)?;
    if ctx.relogin {
        // Same account, same vault key; only the password material may have changed.
        if *cache::vault_key(state)? != *vault_key {
            return Err("corrupt_account".into());
        }
        if cache::stored_credentials(app)? != (ctx.kdf, ctx.salt, wrapped.clone()) {
            cache::update_credentials(app, state, &vault_key, ctx.kdf, &ctx.salt, wrapped)?;
        }
        tokens.store(&SessionTokens { app, state })
    } else {
        adopt(app, state, &ctx.server, &ctx.email, &ctx.device, ctx.kdf, &ctx.salt, wrapped, vault_key, &tokens)
    }
}

/// `recovery/verify`: the single-use recovery token and the vault key unwrapped with the kit.
async fn recovery_verify(client: &Client<'_>, email: &str, code: &str, kit: &[u8; 16]) -> Result<(Zeroizing<String>, Zeroizing<[u8; 32]>), String> {
    let body = json!({ "email": email, "code": code, "recoveryAuthKey": B64.encode(crypto::recovery_auth_key(kit).as_ref()) });
    let v = client.call(Method::POST, "/v1/recovery/verify", Some(body), false).await?;
    let token = Zeroizing::new(str_of(&v, "recoveryToken")?.to_string());
    let wrapped = blob_of(v.get("recoveryWrappedVaultKey").unwrap_or(&Value::Null))?;
    let vault_key = unwrap_key(&crypto::recovery_wrap_key(kit), &wrapped).map_err(|_| "api:invalid_recovery".to_string())?;
    Ok((token, vault_key))
}

/// Authenticated routes `account_request` may reach: sync, account reads, the
/// attachment list and revoking a session.
fn passthrough(method: &str, path: &str) -> Result<Method, String> {
    let bad = || "invalid_request".to_string();
    if !path.is_ascii() || path.contains("..") || path.contains("//") || path.contains('#') || path.contains('\\') {
        return Err(bad());
    }
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    let query_ok = query.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'=' || b == b'&');
    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "DELETE" => Method::DELETE,
        _ => return Err(bad()),
    };
    let ok = match (method.as_str(), route) {
        ("GET", "/v1/sync") => query_ok,
        ("POST", "/v1/sync") | ("GET", "/v1/account") | ("GET", "/v1/account/sessions") | ("GET", "/v1/attachments") => query.is_empty(),
        ("DELETE", r) => {
            let id = r.strip_prefix("/v1/account/sessions/").unwrap_or("");
            query.is_empty() && !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        }
        _ => false,
    };
    if ok {
        Ok(method)
    } else {
        Err(bad())
    }
}

// ---- commands ----------------------------------------------------------------

#[tauri::command]
pub async fn account_signup_start(server: String, email: String, lang: Option<String>) -> Result<(), String> {
    let (client, _) = anon(&server)?;
    let body = with_lang(json!({ "email": normalize_email(&email) }), lang);
    client.call(Method::POST, "/v1/auth/signup/start", Some(body), false).await.map(drop)
}

/// Creates the account: new salt, vault key and recovery kit; on success writes
/// `account.keyra` with `cache` and the refresh token and opens the session.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn account_signup_finish(
    app: AppHandle,
    state: State<'_, VaultState>,
    server: String,
    email: String,
    code: String,
    password: String,
    device_name: Option<String>,
    lang: Option<String>,
    cache: String,
) -> Result<RecoveryKit, String> {
    let password = Zeroizing::new(password);
    check_password(&password)?;
    let (client, server) = anon(&server)?;
    if cache::exists(&app)? {
        return Err("wrong_mode".into());
    }
    let email = normalize_email(&email);
    let vault_key = random::<32>();
    let pw = new_password(&password, &vault_key).await?;
    let kit = new_kit(&vault_key)?;
    let device = pick_device_name(device_name);
    let mut body = material_body(&pw, &kit, &device);
    body.insert("email".into(), email.clone().into());
    body.insert("code".into(), code.into());
    let value = client.call(Method::POST, "/v1/auth/signup/finish", Some(with_lang(Value::Object(body), lang)), false).await?;
    // The account exists from here on: the kit is returned whatever happens locally.
    let local = Tokens::parse(&value).and_then(|tokens| {
        let refresh = Some(tokens.refresh_token.as_str());
        cache::create(&app, &state, &server, &email, &device, pw.kdf, &pw.salt, pw.wrapped, vault_key, &cache, refresh)?;
        tokens.store_memory(&SessionTokens { app: &app, state: &state })
    });
    Ok(kit_result(&kit, local))
}

/// Signs in. On `ok` the account session is open with an empty cache (or this
/// device's cache of the same account); on `2fa` call `account_login_2fa`.
#[tauri::command]
pub async fn account_login(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    server: String,
    email: String,
    password: String,
    device_name: Option<String>,
) -> Result<LoginResult, String> {
    let password = Zeroizing::new(password);
    let (client, server) = anon(&server)?;
    let step = login_step(&client, &server, &normalize_email(&email), &password, &pick_device_name(device_name), false).await?;
    drop(password);
    finish_step(&app, &state, &net, step)
}

fn finish_step(app: &AppHandle, state: &VaultState, net: &AccountNet, step: LoginStep) -> Result<LoginResult, String> {
    match step {
        LoginStep::Done { ctx, value } => {
            finish_login(app, state, ctx, &value)?;
            Ok(LoginResult::Ok)
        }
        LoginStep::TwoFactor { ctx, challenge } => {
            *net.pending.lock().unwrap() = Some(Pending { challenge: challenge.clone(), ctx, created: Instant::now() });
            // The wrap key must not outlive the challenge, even if no code is ever entered.
            let (app, id) = (app.clone(), challenge.clone());
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(CHALLENGE_TTL).await;
                clear_pending(&app.state::<AccountNet>().pending, &id);
            });
            Ok(LoginResult::TwoFactor { challenge })
        }
    }
}

#[tauri::command]
pub async fn account_login_2fa(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    challenge: String,
    code: String,
) -> Result<LoginResult, String> {
    let ctx = pending_ctx(&net.pending, &challenge, Instant::now())?;
    let (client, _) = anon(&ctx.server)?;
    let res = client.call(Method::POST, "/v1/auth/login/2fa", Some(json!({ "challenge": challenge, "code": code })), false).await;
    match res {
        Ok(value) => {
            clear_pending(&net.pending, &challenge);
            finish_login(&app, &state, ctx, &value)?;
            Ok(LoginResult::Ok)
        }
        Err(e) => {
            // A wrong code may be retried (5 attempts); a dead challenge may not.
            if e == "api:invalid_challenge" {
                clear_pending(&net.pending, &challenge);
            }
            Err(e)
        }
    }
}

/// Signs in again after `session_expired`, with the session's server and email. If the
/// password was changed on another device, the new one is required and the stored
/// prelogin values are updated.
#[tauri::command]
pub async fn account_relogin(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, password: String) -> Result<LoginResult, String> {
    let password = Zeroizing::new(password);
    let (client, server) = anon(&cache::server(&state)?)?;
    let email = cache::email(&state)?;
    // The name chosen at sign-in, so the device keeps its name in the sessions list.
    let device = cache::device_name(&app, &state)?.unwrap_or_else(default_device_name);
    let step = login_step(&client, &server, &email, &password, &device, true).await?;
    drop(password);
    finish_step(&app, &state, &net, step)
}

/// Authenticated passthrough for sync, account reads and session revoke.
#[tauri::command]
pub async fn account_request(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let method = passthrough(&method, &path)?;
    let tokens = SessionTokens { app: &app, state: &state };
    authed(&state, &net, &tokens)?.call(method, &path, body, true).await
}

/// Ends the server session (best effort) and removes the account from this device.
#[tauri::command]
pub async fn account_logout(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>) -> Result<(), String> {
    {
        let tokens = SessionTokens { app: &app, state: &state };
        if let Ok(client) = authed(&state, &net, &tokens) {
            let _ = client.call(Method::POST, "/v1/auth/logout", None, true).await;
        }
    }
    cache::forget(&app, &state)
}

#[tauri::command]
pub async fn account_change_password(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    current: String,
    next: String,
) -> Result<(), String> {
    let (current, next) = (Zeroizing::new(current), Zeroizing::new(next));
    check_password(&next)?;
    let tokens = SessionTokens { app: &app, state: &state };
    let client = authed(&state, &net, &tokens)?;
    let vault_key = cache::vault_key(&state)?;
    let current_auth = current_auth_key(&client, &cache::email(&state)?, &current).await?;
    let pw = new_password(&next, &vault_key).await?;
    let body = json!({
        "currentAuthKey": B64.encode(current_auth.as_ref()),
        "kdf": pw.kdf,
        "kdfSalt": B64.encode(pw.salt),
        "authKey": B64.encode(pw.auth.as_ref()),
        "wrappedVaultKey": pw.wrapped,
    });
    client.call(Method::POST, "/v1/account/password", Some(body), true).await?;
    // The server now only accepts the new password. If the file still held the old
    // wrapped key, the old password would keep opening it offline: TS forces a re-login.
    cache::update_credentials(&app, &state, &vault_key, pw.kdf, &pw.salt, pw.wrapped).map_err(|_| "password_changed_local_failed".to_string())
}

/// Replaces the recovery kit; returns the new code.
#[tauri::command]
pub async fn account_rotate_kit(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, password: String) -> Result<RecoveryKit, String> {
    let password = Zeroizing::new(password);
    let tokens = SessionTokens { app: &app, state: &state };
    let client = authed(&state, &net, &tokens)?;
    let vault_key = cache::vault_key(&state)?;
    let auth = current_auth_key(&client, &cache::email(&state)?, &password).await?;
    let kit = new_kit(&vault_key)?;
    let body = json!({
        "authKey": B64.encode(auth.as_ref()),
        "recoveryAuthKey": B64.encode(kit.auth.as_ref()),
        "recoveryWrappedVaultKey": kit.wrapped,
    });
    client.call(Method::POST, "/v1/account/recovery", Some(body), true).await?;
    Ok(kit_result(&kit, Ok(())))
}

#[tauri::command]
pub async fn account_2fa_setup(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, password: String) -> Result<TotpSetup, String> {
    let password = Zeroizing::new(password);
    let tokens = SessionTokens { app: &app, state: &state };
    let client = authed(&state, &net, &tokens)?;
    let auth = current_auth_key(&client, &cache::email(&state)?, &password).await?;
    let v = client.call(Method::POST, "/v1/account/2fa/setup", Some(json!({ "authKey": B64.encode(auth.as_ref()) })), true).await?;
    Ok(TotpSetup { secret: str_of(&v, "secret")?.to_string(), uri: str_of(&v, "uri")?.to_string() })
}

#[tauri::command]
pub async fn account_2fa_enable(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, code: String) -> Result<(), String> {
    let tokens = SessionTokens { app: &app, state: &state };
    authed(&state, &net, &tokens)?.call(Method::POST, "/v1/account/2fa/enable", Some(json!({ "code": code })), true).await.map(drop)
}

#[tauri::command]
pub async fn account_2fa_disable(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, password: String, code: String) -> Result<(), String> {
    let password = Zeroizing::new(password);
    let tokens = SessionTokens { app: &app, state: &state };
    let client = authed(&state, &net, &tokens)?;
    let auth = current_auth_key(&client, &cache::email(&state)?, &password).await?;
    let body = json!({ "authKey": B64.encode(auth.as_ref()), "code": code });
    client.call(Method::POST, "/v1/account/2fa/disable", Some(body), true).await.map(drop)
}

/// Mails the 6-digit code `account_delete` needs.
#[tauri::command]
pub async fn account_delete_start(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>) -> Result<(), String> {
    let tokens = SessionTokens { app: &app, state: &state };
    authed(&state, &net, &tokens)?.call(Method::POST, "/v1/account/delete/start", None, true).await.map(drop)
}

/// Deletes the account immediately, then removes it from this device.
#[tauri::command]
pub async fn account_delete(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, password: String, code: String) -> Result<(), String> {
    let password = Zeroizing::new(password);
    {
        let tokens = SessionTokens { app: &app, state: &state };
        let client = authed(&state, &net, &tokens)?;
        let auth = current_auth_key(&client, &cache::email(&state)?, &password).await?;
        let body = json!({ "authKey": B64.encode(auth.as_ref()), "code": code });
        client.call(Method::POST, "/v1/account/delete", Some(body), true).await?;
    }
    cache::forget(&app, &state)
}

#[tauri::command]
pub async fn account_recover_start(server: String, email: String, lang: Option<String>) -> Result<(), String> {
    let (client, _) = anon(&server)?;
    let body = with_lang(json!({ "email": normalize_email(&email) }), lang);
    client.call(Method::POST, "/v1/recovery/start", Some(body), false).await.map(drop)
}

/// Recovery with the kit and the emailed code: unwraps the vault key with the kit,
/// sets a new password and a **new kit** (returned), and opens the session.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn account_recover_finish(
    app: AppHandle,
    state: State<'_, VaultState>,
    server: String,
    email: String,
    code: String,
    recovery_code: String,
    new_password: String,
    device_name: Option<String>,
) -> Result<RecoveryKit, String> {
    let (new_password, recovery_code) = (Zeroizing::new(new_password), Zeroizing::new(recovery_code));
    // Checked before `verify`, which spends the email code.
    check_password(&new_password)?;
    let kit_bytes = crypto::parse_recovery_code(&recovery_code)?;
    drop(recovery_code);
    let (client, server) = anon(&server)?;
    let email = normalize_email(&email);
    let (token, vault_key) = recovery_verify(&client, &email, &code, &kit_bytes).await?;
    let pw = self::new_password(&new_password, &vault_key).await?;
    let kit = new_kit(&vault_key)?;
    let device = pick_device_name(device_name);
    let mut body = material_body(&pw, &kit, &device);
    body.insert("recoveryToken".into(), token.as_str().into());
    let value = client.call(Method::POST, "/v1/recovery/finish", Some(Value::Object(body)), false).await?;
    // The old kit is dead server-side now: the new one is returned whatever happens locally.
    let local = Tokens::parse(&value).and_then(|tokens| adopt(&app, &state, &server, &email, &device, pw.kdf, &pw.salt, pw.wrapped, vault_key, &tokens));
    Ok(kit_result(&kit, local))
}

/// Email-only deletion request (the account is deleted at the earliest 7 days later).
#[tauri::command]
pub async fn account_delete_request(server: String, email: String, code: String) -> Result<(), String> {
    let (client, _) = anon(&server)?;
    let body = json!({ "email": normalize_email(&email), "code": code });
    client.call(Method::POST, "/v1/recovery/delete-request", Some(body), false).await.map(drop)
}

/// Writes an account backup to `path` (see `cache::export`). `ids` are the attachments
/// the vault references: those not on this device are downloaded first (best effort);
/// the ones that could not be fetched (and so are not in the backup) are returned.
#[tauri::command]
pub async fn account_export(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    path: String,
    ids: Vec<String>,
) -> Result<super::files::ExportResult, String> {
    let missing = {
        let tokens = SessionTokens { app: &app, state: &state };
        let client = authed(&state, &net, &tokens)?;
        super::files::fetch_missing(&client, &super::files::store_dir(&app)?, &ids).await
    };
    cache::export(&app, &state, std::path::Path::new(&path))?;
    Ok(super::files::ExportResult { missing })
}

#[cfg(test)]
mod tests {
    use super::super::http::mock::Mock;
    use super::*;

    const PW: &str = "correct horse battery";
    const VK: [u8; 32] = [9u8; 32];
    const SALT: [u8; 16] = [4u8; 16];
    const TEST_KDF: Kdf = Kdf { m: 1024, t: 3, p: 1 };

    fn run<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    fn wrapped_for(password: &str) -> EncBlob {
        let master = crypto::master_key(password, &SALT, TEST_KDF).unwrap();
        crypto::seal(&crypto::wrap_key(master.as_ref()), &VK, crypto::VAULT_KEY_AAD).unwrap()
    }

    fn auth_for(password: &str) -> String {
        B64.encode(crypto::auth_key(crypto::master_key(password, &SALT, TEST_KDF).unwrap().as_ref()).as_ref())
    }

    /// prelogin + login per API.md; `two_factor` switches the login answer.
    fn login_server(kdf: Value, two_factor: bool) -> Mock {
        let wrapped = serde_json::to_string(&wrapped_for(PW)).unwrap();
        let auth = auth_for(PW);
        Mock::start(move |r| match r.path.as_str() {
            "/v1/auth/prelogin" => (200, json!({ "kdfSalt": B64.encode(SALT), "kdf": kdf }).to_string()),
            "/v1/auth/login" if !r.body.contains(&auth) => (401, r#"{"error":"invalid_credentials"}"#.into()),
            "/v1/auth/login" if two_factor => (200, r#"{"twoFactorRequired":true,"challenge":"c-1"}"#.into()),
            "/v1/auth/login" => (
                200,
                format!(r#"{{"accessToken":"a","refreshToken":"r","expiresIn":900,"sessionId":"s","wrappedVaultKey":{wrapped}}}"#),
            ),
            _ => (404, r#"{"error":"not_found"}"#.into()),
        })
    }

    #[test]
    fn login_unwraps_the_vault_key() {
        let mock = login_server(json!(TEST_KDF), false);
        let (client, server) = anon(&mock.base).unwrap();
        let step = run(login_step(&client, &server, "a@b.c", PW, "Laptop", false)).unwrap();
        let LoginStep::Done { ctx, value } = step else { panic!("expected tokens") };
        assert_eq!(ctx.salt, SALT);
        assert_eq!(ctx.kdf, TEST_KDF);
        let wrapped = blob_of(&value["wrappedVaultKey"]).unwrap();
        assert_eq!(*unwrap_key(&ctx.wrap, &wrapped).unwrap(), VK);
        assert_eq!(Tokens::parse(&value).unwrap().refresh_token.as_str(), "r");
        assert_eq!(ctx.device, "Laptop");
        let seen = mock.seen.lock().unwrap().clone();
        let login: Value = serde_json::from_str(&seen[1].body).unwrap();
        assert_eq!(login["deviceName"], "Laptop");
        assert_eq!(login["email"], "a@b.c");
        // The password itself never goes over the wire.
        assert!(seen.iter().all(|s| !s.body.contains(PW)));
    }

    #[test]
    fn login_wrong_password_is_invalid_credentials() {
        let mock = login_server(json!(TEST_KDF), false);
        let (client, server) = anon(&mock.base).unwrap();
        let err = run(login_step(&client, &server, "a@b.c", "wrong password", "Laptop", false)).err();
        assert_eq!(err.as_deref(), Some("api:invalid_credentials"));
    }

    #[test]
    fn login_with_2fa_keeps_the_wrap_key_for_the_challenge() {
        let mock = login_server(json!(TEST_KDF), true);
        let (client, server) = anon(&mock.base).unwrap();
        let LoginStep::TwoFactor { ctx, challenge } = run(login_step(&client, &server, "a@b.c", PW, "Laptop", false)).unwrap() else {
            panic!("expected a challenge")
        };
        assert_eq!(challenge, "c-1");
        let slot = Mutex::new(Some(Pending { challenge: challenge.clone(), ctx, created: Instant::now() }));
        assert!(pending_ctx(&slot, "other", Instant::now()).is_err());
        let ctx = pending_ctx(&slot, "c-1", Instant::now()).unwrap();
        assert_eq!(*unwrap_key(&ctx.wrap, &wrapped_for(PW)).unwrap(), VK);
        // After five minutes the challenge and its wrap key are gone.
        let later = Instant::now() + CHALLENGE_TTL + Duration::from_secs(1);
        assert_eq!(pending_ctx(&slot, "c-1", later).err().as_deref(), Some("api:invalid_challenge"));
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn hostile_server_kdf_is_refused_before_deriving() {
        for kdf in [json!({ "m": 4_194_304, "t": 3, "p": 1 }), json!({ "m": 65536, "t": 1, "p": 1 }), json!({ "m": 65536, "t": 3, "p": 4 })] {
            let mock = login_server(kdf, false);
            let (client, server) = anon(&mock.base).unwrap();
            let err = run(login_step(&client, &server, "a@b.c", PW, "Laptop", false)).err();
            assert_eq!(err.as_deref(), Some("unsupported_kdf"));
            assert_eq!(mock.paths(), ["POST /v1/auth/prelogin"]);
        }
    }

    #[test]
    fn new_material_wraps_the_vault_key_twice() {
        let pw = run(new_password(PW, &VK)).unwrap();
        let kit = new_kit(&VK).unwrap();
        let body = Value::Object(material_body(&pw, &kit, "Laptop"));
        // The password copy opens with the password, the kit copy with the printed code.
        let master = crypto::master_key(PW, &pw.salt, pw.kdf).unwrap();
        assert_eq!(*unwrap_key(&crypto::wrap_key(master.as_ref()), &blob_of(&body["wrappedVaultKey"]).unwrap()).unwrap(), VK);
        let code = crypto::parse_recovery_code(&kit.text()).unwrap();
        let rwrapped = blob_of(&body["recoveryWrappedVaultKey"]).unwrap();
        assert_eq!(*unwrap_key(&crypto::recovery_wrap_key(&code), &rwrapped).unwrap(), VK);
        assert_eq!(body["authKey"], B64.encode(crypto::auth_key(master.as_ref()).as_ref()));
        assert_eq!(body["recoveryAuthKey"], B64.encode(crypto::recovery_auth_key(&code).as_ref()));
        assert_eq!(body["kdf"], json!({ "m": 1024, "t": 3, "p": 1 }));
        assert_eq!(body["deviceName"], "Laptop");
        assert_eq!(run(new_password("short", &VK)).err().as_deref(), Some("password_too_short"));
    }

    #[test]
    fn recovery_verify_unwraps_with_the_kit() {
        let kit = [3u8; 16];
        let rwrapped = crypto::seal(&crypto::recovery_wrap_key(&kit), &VK, crypto::VAULT_KEY_AAD).unwrap();
        let rauth = B64.encode(crypto::recovery_auth_key(&kit).as_ref());
        let answer = json!({ "recoveryToken": "tok", "recoveryWrappedVaultKey": rwrapped }).to_string();
        let mock = Mock::start(move |r| {
            if r.body.contains(&rauth) {
                (200, answer.clone())
            } else {
                (400, r#"{"error":"invalid_recovery"}"#.into())
            }
        });
        let (client, _) = anon(&mock.base).unwrap();
        let (token, vk) = run(recovery_verify(&client, "a@b.c", "123456", &kit)).unwrap();
        assert_eq!((token.as_str(), *vk), ("tok", VK));
        assert_eq!(run(recovery_verify(&client, "a@b.c", "123456", &[4u8; 16])).err().as_deref(), Some("api:invalid_recovery"));
    }

    #[test]
    fn the_kit_survives_a_failed_local_write() {
        let kit = new_kit(&VK).unwrap();
        let text = kit.text();
        let ok = kit_result(&kit, Ok(()));
        assert_eq!(serde_json::to_value(&ok).unwrap(), json!({ "recoveryCode": text, "localSaved": true }));
        let failed = kit_result(&kit, Err("write_failed:disk full".into()));
        assert_eq!(serde_json::to_value(&failed).unwrap(), json!({ "recoveryCode": text, "localSaved": false }));
    }

    #[test]
    fn device_names() {
        assert_eq!(device_name(Some("  Laptop  ".into())), "Laptop");
        assert_eq!(device_name(Some("   ".into())), "Keyra Desktop");
        assert_eq!(device_name(None), "Keyra Desktop");
        assert_eq!(device_name(Some("x".repeat(100))).len(), 64);
        // Cut by UTF-16 units like the server: 40 emoji are 80 units, 32 fit.
        assert_eq!(device_name(Some("\u{1F600}".repeat(40))).chars().count(), 32);
        let d = default_device_name();
        assert!(!d.is_empty() && d.encode_utf16().count() <= 64);
        assert_eq!(pick_device_name(Some("Work PC".into())), "Work PC");
        assert_eq!(pick_device_name(Some(" ".into())), d);
    }

    #[test]
    fn passthrough_allows_only_sync_and_account_reads() {
        assert_eq!(passthrough("GET", "/v1/sync?since=42&resume=1").unwrap(), Method::GET);
        assert_eq!(passthrough("post", "/v1/sync").unwrap(), Method::POST);
        assert!(passthrough("GET", "/v1/account").is_ok());
        assert!(passthrough("GET", "/v1/account/sessions").is_ok());
        assert!(passthrough("GET", "/v1/attachments").is_ok());
        assert!(passthrough("DELETE", "/v1/account/sessions/0f8fad5b-d9cb-469f-a165-70867728950e").is_ok());
        for (m, p) in [
            ("POST", "/v1/account/password"),
            ("POST", "/v1/account/delete"),
            ("POST", "/v1/auth/refresh"),
            ("DELETE", "/v1/account/sessions/"),
            ("DELETE", "/v1/account/sessions/../../account"),
            ("GET", "/v1/sync?since=1#x"),
            ("GET", "//evil.example/v1/sync"),
            ("GET", "/v1/account?x=1"),
            ("PUT", "/v1/sync"),
            ("GET", "https://evil.example/v1/sync"),
        ] {
            assert_eq!(passthrough(m, p).err().as_deref(), Some("invalid_request"), "{m} {p}");
        }
    }

    #[test]
    fn login_result_shape() {
        assert_eq!(serde_json::to_value(LoginResult::Ok).unwrap(), json!({ "status": "ok" }));
        assert_eq!(
            serde_json::to_value(LoginResult::TwoFactor { challenge: "c".into() }).unwrap(),
            json!({ "status": "2fa", "challenge": "c" })
        );
        assert_eq!(
            serde_json::to_value(RecoveryKit { recovery_code: "X".into(), local_saved: true }).unwrap(),
            json!({ "recoveryCode": "X", "localSaved": true })
        );
    }
}
