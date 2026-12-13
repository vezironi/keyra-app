//! Encrypted account cache: `account.keyra` (format v2) in the app data dir.
//!
//! ```json
//! { "version": 2, "server": "...", "email": "...", "kdf": {m,t,p}, "salt": b64,
//!   "wrappedVaultKey": EncBlob, "meta": EncBlob, "nonce": b64, "ciphertext": b64,
//!   "refresh": EncBlob | null }
//! ```
//!
//! `server` and `email` are kept in the clear only so the lock screen can name the
//! account (display only: nothing else reads them). `meta` seals `{ server, email }` under the cache key (AAD
//! `keyra-account-meta-v1`); an unlock uses only the sealed values and refuses the
//! file (`corrupt_account`) when the clear copies differ, so editing the file cannot
//! redirect tokens to another server.
//!
//! `ciphertext` seals the cache JSON (an opaque string owned by TypeScript) under
//! `cacheKey = HKDF(vaultKey, "keyra-cache-v1")` with AAD `keyra-cache-v2`. `refresh`
//! seals the refresh token under the same key with AAD `keyra-refresh-v1`, so the
//! frontend never sees it. The prelogin values (`kdf`, `salt`, `wrappedVaultKey`) make
//! an offline unlock possible: password -> master key -> wrap key -> vault key.
//! Writes are atomic (temp file + rename) and serialised by the `VaultState` lock.
//!
//! ## API for the auth/sync commands (`pub(crate)`)
//!
//! File + session:
//! - [`create`]`(app, state, server, email, device, kdf, &salt, wrapped_vault_key, vault_key, cache, refresh)`
//!   writes a fresh `account.keyra` (replacing any existing one), forgets the Windows Hello
//!   key and opens an account session.
//! - [`write_refresh`]`(app, state, Option<&str>)` replaces (or clears) the stored refresh token.
//! - [`read_refresh`]`(app, state) -> Option<Zeroizing<String>>` reads it back.
//! - [`update_credentials`]`(app, state, &vault_key, kdf, &salt, wrapped_vault_key)` after a
//!   password change (no open session needed); also re-wraps the Windows Hello key.
//! - [`device_name`]`(app, state)`: the device name sealed at sign-in.
//! - [`unlock_with_vault_key`]`(app, state, vault_key) -> cache` (Windows Hello unlock).
//! - [`opens_with`]`(app, vault_key, server, email)`, [`stored_credentials`]`(app)`.
//! - [`forget`]`(app, state)`, [`export`]`(app, state, path)`, [`open_backup`]`(raw, password)`.
//! - [`exists`]`(app)`, [`path`]`(app)`.
//!
//! Session accessors (all `vault_locked` without a session, `wrong_mode` in local mode):
//! - [`vault_key`], [`server`], [`email`], [`set_session_id`],
//!   [`access_token`] / [`set_access_token`] (token + `Instant` it expires).
//!
//! Commands: `account_status`, `account_unlock`, `account_save`, `account_forget`.
//!
//! A backup (`account_export`) is this file without the refresh token plus the account
//! attachment files as base64 (`attachments`); it opens offline with the master
//! password that was valid when it was written ([`open_backup`]).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use zeroize::Zeroizing;

use crate::account::crypto::{self, EncBlob, Kdf};
use crate::vault::{self, AccountSession, Mode, Session, VaultState};

const FILE_NAME: &str = "account.keyra";
/// Account-mode attachment store (wire-format files), removed with the account.
pub(crate) const ATTACHMENT_DIR: &str = "attachments-account";
const FORMAT_VERSION: u64 = 2;
const CACHE_INFO: &str = "keyra-cache-v1";
const CACHE_AAD: &str = "keyra-cache-v2";
const REFRESH_AAD: &str = "keyra-refresh-v1";
const META_AAD: &str = "keyra-account-meta-v1";

#[derive(Serialize, Deserialize, PartialEq)]
struct Meta {
    server: String,
    email: String,
    /// The device name chosen at sign-in, reused by re-login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountFile {
    version: u32,
    /// Display copy; the session reads the sealed `meta` instead.
    server: String,
    /// Display copy; the session reads the sealed `meta` instead.
    email: String,
    kdf: Kdf,
    salt: String,
    wrapped_vault_key: EncBlob,
    /// `{ server, email }` sealed under the cache key; the authoritative copy.
    meta: EncBlob,
    nonce: String,
    ciphertext: String,
    #[serde(default)]
    refresh: Option<EncBlob>,
    /// Account attachment files (wire form, base64); only present in backups.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    attachments: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    exists: bool,
    unlocked: bool,
    email: Option<String>,
    server: Option<String>,
    /// The server session of this device (an identifier, not a credential), once known.
    session_id: Option<String>,
}

// ---- pure file logic -------------------------------------------------------

pub(crate) fn cache_key(vault_key: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    crypto::hkdf32(vault_key, CACHE_INFO)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn build(
    server: &str,
    email: &str,
    kdf: Kdf,
    salt: &[u8; 16],
    wrapped_vault_key: EncBlob,
    vault_key: &[u8; 32],
    cache: &str,
    refresh: Option<&str>,
) -> Result<AccountFile, String> {
    build_with_device(server, email, "", kdf, salt, wrapped_vault_key, vault_key, cache, refresh)
}

#[allow(clippy::too_many_arguments)]
fn build_with_device(
    server: &str,
    email: &str,
    device: &str,
    kdf: Kdf,
    salt: &[u8; 16],
    wrapped_vault_key: EncBlob,
    vault_key: &[u8; 32],
    cache: &str,
    refresh: Option<&str>,
) -> Result<AccountFile, String> {
    let ck = cache_key(vault_key);
    let device = (!device.is_empty()).then(|| device.to_string());
    let meta = Meta { server: server.to_string(), email: email.to_string(), device };
    let meta_json = Zeroizing::new(serde_json::to_vec(&meta).map_err(|e| e.to_string())?);
    let mut file = AccountFile {
        version: FORMAT_VERSION as u32,
        server: server.to_string(),
        email: email.to_string(),
        kdf,
        salt: B64.encode(salt),
        wrapped_vault_key,
        meta: crypto::seal(&ck, &meta_json, META_AAD)?,
        nonce: String::new(),
        ciphertext: String::new(),
        refresh: None,
        attachments: BTreeMap::new(),
    };
    set_cache(&mut file, &ck, cache)?;
    set_refresh(&mut file, &ck, refresh)?;
    Ok(file)
}

/// Parses an account file; anything that is not version 2 is refused.
fn parse(raw: &str) -> Result<AccountFile, String> {
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| "invalid_account".to_string())?;
    if value.get("version").and_then(|v| v.as_u64()) != Some(FORMAT_VERSION) {
        return Err("unsupported_version".into());
    }
    serde_json::from_value(value).map_err(|_| "invalid_account".into())
}

fn file_salt(file: &AccountFile) -> Result<[u8; 16], String> {
    let salt = B64.decode(&file.salt).map_err(|_| "corrupt_account")?;
    salt.try_into().map_err(|_| "corrupt_account".into())
}

/// The file as a backup: no refresh token (a backup must not carry a live session),
/// plus the account attachment files.
fn backup_of(mut file: AccountFile, attachments: BTreeMap<String, String>) -> AccountFile {
    file.refresh = None;
    file.attachments = attachments;
    file
}

/// Opens a backup written by [`export`] (or a plain account file) with the master
/// password valid at backup time: returns the cache JSON and the bundled attachments.
pub(crate) fn open_backup(raw: &str, password: &str) -> Result<(Zeroizing<String>, BTreeMap<String, String>), String> {
    let mut file = parse(raw)?;
    // The parameters come from a file the user picked; bound them like server values.
    crypto::check_kdf(file.kdf)?;
    let vault_key = unwrap_vault_key(&file, password)?;
    let cache = open_cache(&file, &cache_key(&vault_key))?;
    Ok((cache, std::mem::take(&mut file.attachments)))
}

/// Offline unlock: password -> master key -> wrap key -> vault key.
fn unwrap_vault_key(file: &AccountFile, password: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let master = crypto::master_key(password, &file_salt(file)?, file.kdf)?;
    let raw = crypto::open(&crypto::wrap_key(master.as_ref()), &file.wrapped_vault_key, crypto::VAULT_KEY_AAD)
        .map_err(|_| "wrong_password".to_string())?;
    let key: [u8; 32] = raw.as_slice().try_into().map_err(|_| "corrupt_account")?;
    Ok(Zeroizing::new(key))
}

fn open_cache(file: &AccountFile, cache_key: &[u8; 32]) -> Result<Zeroizing<String>, String> {
    let blob = EncBlob { nonce: file.nonce.clone(), ciphertext: file.ciphertext.clone() };
    let plain = crypto::open(cache_key, &blob, CACHE_AAD).map_err(|_| "corrupt_account".to_string())?;
    String::from_utf8(plain.to_vec()).map(Zeroizing::new).map_err(|_| "corrupt_account".into())
}

fn set_cache(file: &mut AccountFile, cache_key: &[u8; 32], cache: &str) -> Result<(), String> {
    let blob = crypto::seal(cache_key, cache.as_bytes(), CACHE_AAD)?;
    file.nonce = blob.nonce;
    file.ciphertext = blob.ciphertext;
    Ok(())
}

fn set_refresh(file: &mut AccountFile, cache_key: &[u8; 32], token: Option<&str>) -> Result<(), String> {
    file.refresh = token.map(|t| crypto::seal(cache_key, t.as_bytes(), REFRESH_AAD)).transpose()?;
    Ok(())
}

fn read_refresh_blob(file: &AccountFile, cache_key: &[u8; 32]) -> Result<Option<Zeroizing<String>>, String> {
    let Some(blob) = &file.refresh else { return Ok(None) };
    let plain = crypto::open(cache_key, blob, REFRESH_AAD).map_err(|_| "corrupt_account".to_string())?;
    String::from_utf8(plain.to_vec()).map(|s| Some(Zeroizing::new(s))).map_err(|_| "corrupt_account".into())
}

fn set_credentials(file: &mut AccountFile, kdf: Kdf, salt: &[u8; 16], wrapped_vault_key: EncBlob) {
    file.kdf = kdf;
    file.salt = B64.encode(salt);
    file.wrapped_vault_key = wrapped_vault_key;
}

// ---- files on disk ---------------------------------------------------------

pub(crate) fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(vault::data_dir(app)?.join(FILE_NAME))
}

pub(crate) fn exists(app: &AppHandle) -> Result<bool, String> {
    Ok(path(app)?.exists())
}

fn read_path(path: &Path) -> Result<AccountFile, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read_failed:{e}"))?;
    parse(&raw)
}

fn read(app: &AppHandle) -> Result<AccountFile, String> {
    read_path(&path(app)?)
}

fn write(app: &AppHandle, file: &AccountFile) -> Result<(), String> {
    vault::write_json_atomic(&path(app)?, file)
}

// ---- session ---------------------------------------------------------------

/// The sealed `{ server, email }`; `corrupt_account` if it does not open or the clear copies differ.
fn open_meta(file: &AccountFile, cache_key: &[u8; 32]) -> Result<Meta, String> {
    let plain = crypto::open(cache_key, &file.meta, META_AAD).map_err(|_| "corrupt_account".to_string())?;
    let meta: Meta = serde_json::from_slice(&plain).map_err(|_| "corrupt_account".to_string())?;
    if meta.server != file.server || meta.email != file.email {
        return Err("corrupt_account".into());
    }
    Ok(meta)
}

/// An account session built only from the sealed metadata.
fn account_session(file: &AccountFile, vault_key: Zeroizing<[u8; 32]>) -> Result<Session, String> {
    let key = cache_key(&vault_key);
    let Meta { server, email, .. } = open_meta(file, &key)?;
    Ok(Session {
        key,
        mode: Mode::Account(AccountSession { vault_key, server, email, session_id: None, access: None }),
    })
}

/// The session if it is an account one.
fn require_account(session: &Option<Session>) -> Result<&Session, String> {
    match session {
        None => Err("vault_locked".into()),
        Some(s) if s.account().is_none() => Err("wrong_mode".into()),
        Some(s) => Ok(s),
    }
}

fn with_account<T>(state: &VaultState, f: impl FnOnce(&mut AccountSession) -> T) -> Result<T, String> {
    let mut guard = state.0.lock().unwrap();
    require_account(&guard)?;
    match guard.as_mut().map(|s| &mut s.mode) {
        Some(Mode::Account(a)) => Ok(f(a)),
        _ => Err("wrong_mode".into()),
    }
}

/// Writes a fresh `account.keyra` (replacing any existing one) and opens its session.
/// A Windows Hello key wrapped for a previous vault must not survive into this account,
/// so it is forgotten.
#[allow(clippy::too_many_arguments)]
pub(crate) fn create(
    app: &AppHandle,
    state: &VaultState,
    server: &str,
    email: &str,
    device: &str,
    kdf: Kdf,
    salt: &[u8; 16],
    wrapped_vault_key: EncBlob,
    vault_key: Zeroizing<[u8; 32]>,
    cache: &str,
    refresh: Option<&str>,
) -> Result<(), String> {
    let file = build_with_device(server, email, device, kdf, salt, wrapped_vault_key, &vault_key, cache, refresh)?;
    let mut guard = state.0.lock().unwrap();
    let session = account_session(&file, vault_key)?;
    write(app, &file)?;
    crate::hello::forget(app);
    *guard = Some(session);
    drop(guard);
    sweep_attachment_temps(app);
    Ok(())
}

/// Whether `account.keyra` belongs to this account: the vault key opens its cache and
/// its sealed metadata names `server` and `email`. Used to keep the cache (and its
/// unsynced edits) when the same account signs in again on this device.
pub(crate) fn opens_with(app: &AppHandle, vault_key: &[u8; 32], server: &str, email: &str) -> bool {
    let Ok(file) = read(app) else { return false };
    let key = cache_key(vault_key);
    open_cache(&file, &key).is_ok() && open_meta(&file, &key).is_ok_and(|m| m.server == server && m.email == email)
}

/// The prelogin values stored in the file (`kdf`, `salt`, `wrappedVaultKey`).
pub(crate) fn stored_credentials(app: &AppHandle) -> Result<(Kdf, [u8; 16], EncBlob), String> {
    let file = read(app)?;
    Ok((file.kdf, file_salt(&file)?, file.wrapped_vault_key))
}

/// The device name stored at sign-in, if any.
pub(crate) fn device_name(app: &AppHandle, state: &VaultState) -> Result<Option<String>, String> {
    let guard = state.0.lock().unwrap();
    let session = require_account(&guard)?;
    Ok(open_meta(&read(app)?, &session.key)?.device)
}

/// Account attachment files (`<uuid>.bin`, wire form) in `dir` as base64, for a backup.
fn bundle_attachments(dir: &Path) -> Result<BTreeMap<String, String>, String> {
    let Ok(entries) = fs::read_dir(dir) else { return Ok(BTreeMap::new()) };
    let mut out = BTreeMap::new();
    for path in entries.filter_map(|e| e.ok().map(|e| e.path())) {
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { continue };
        if path.extension().is_some_and(|e| e == "bin") && crypto::is_uuid(&id) {
            let blob = fs::read(&path).map_err(|e| format!("backup_failed:{e}"))?;
            out.insert(id, B64.encode(blob));
        }
    }
    Ok(out)
}

/// Writes a backup to `path` (see the module docs). Needs an unlocked account session.
/// The file is read under the session lock; the attachment reads and the write run
/// outside it so saves are not held up.
pub(crate) fn export(app: &AppHandle, state: &VaultState, path: &Path) -> Result<(), String> {
    let (file, dir) = {
        let guard = state.0.lock().unwrap();
        require_account(&guard)?;
        (read(app)?, vault::data_dir(app)?.join(ATTACHMENT_DIR))
    };
    let backup = backup_of(file, bundle_attachments(&dir)?);
    vault::write_json_atomic(path, &backup).map_err(|e| e.replace("write_failed", "backup_failed"))
}

/// Drops temp files a crash left in the account attachment store (see `files::sweep_temp`).
fn sweep_attachment_temps(app: &AppHandle) {
    if let Ok(dir) = vault::data_dir(app) {
        crate::account::files::sweep_temp(&dir.join(ATTACHMENT_DIR));
    }
}

/// Read-modify-write of the account file under the session lock.
fn update(app: &AppHandle, state: &VaultState, f: impl FnOnce(&mut AccountFile, &[u8; 32]) -> Result<(), String>) -> Result<(), String> {
    let guard = state.0.lock().unwrap();
    let session = require_account(&guard)?;
    let mut file = read(app)?;
    f(&mut file, &session.key)?;
    write(app, &file)
}

pub(crate) fn write_refresh(app: &AppHandle, state: &VaultState, token: Option<&str>) -> Result<(), String> {
    update(app, state, |file, ck| set_refresh(file, ck, token))
}

pub(crate) fn read_refresh(app: &AppHandle, state: &VaultState) -> Result<Option<Zeroizing<String>>, String> {
    let guard = state.0.lock().unwrap();
    let session = require_account(&guard)?;
    read_refresh_blob(&read(app)?, &session.key)
}

/// Writes new prelogin values into the file at `path`, without a session: only a file
/// whose cache opens with `vault_key` (this account) is changed, else `corrupt_account`.
fn write_credentials_at(path: &Path, vault_key: &[u8; 32], kdf: Kdf, salt: &[u8; 16], wrapped_vault_key: EncBlob) -> Result<(), String> {
    let mut file = read_path(path)?;
    open_cache(&file, &cache_key(vault_key))?;
    set_credentials(&mut file, kdf, salt, wrapped_vault_key);
    vault::write_json_atomic(path, &file)
}

/// Stores the new prelogin values after a password change and re-wraps the Hello key.
/// Works whether or not the session is still open (it may be locked while the server
/// call ran), so the old password cannot keep opening the file offline.
pub(crate) fn update_credentials(app: &AppHandle, state: &VaultState, vault_key: &[u8; 32], kdf: Kdf, salt: &[u8; 16], wrapped_vault_key: EncBlob) -> Result<(), String> {
    {
        let _serialised = state.0.lock().unwrap();
        write_credentials_at(&path(app)?, vault_key, kdf, salt, wrapped_vault_key)?;
    }
    crate::hello::rewrap(app, &Zeroizing::new(*vault_key));
    Ok(())
}

/// Opens the account with a vault key unwrapped by Windows Hello, returning the cache.
/// A key that does not open the cache reports `wrong_password`.
pub(crate) fn unlock_with_vault_key(app: &AppHandle, state: &VaultState, vault_key: Zeroizing<[u8; 32]>) -> Result<String, String> {
    let file = read(app)?;
    let cache = open_cache(&file, &cache_key(&vault_key)).map_err(|_| "wrong_password".to_string())?;
    let session = account_session(&file, vault_key)?;
    *state.0.lock().unwrap() = Some(session);
    sweep_attachment_temps(app);
    Ok(cache.to_string())
}

pub(crate) fn vault_key(state: &VaultState) -> Result<Zeroizing<[u8; 32]>, String> {
    with_account(state, |a| a.vault_key.clone())
}
pub(crate) fn server(state: &VaultState) -> Result<String, String> {
    with_account(state, |a| a.server.clone())
}
pub(crate) fn email(state: &VaultState) -> Result<String, String> {
    with_account(state, |a| a.email.clone())
}
pub(crate) fn set_session_id(state: &VaultState, id: Option<String>) -> Result<(), String> {
    with_account(state, |a| a.session_id = id)
}
pub(crate) fn access_token(state: &VaultState) -> Result<Option<(String, Instant)>, String> {
    with_account(state, |a| a.access.clone())
}
pub(crate) fn set_access_token(state: &VaultState, access: Option<(String, Instant)>) -> Result<(), String> {
    with_account(state, |a| a.access = access)
}

// ---- commands --------------------------------------------------------------

#[tauri::command]
pub fn account_status(app: AppHandle, state: State<VaultState>) -> Result<AccountStatus, String> {
    if let Some(a) = state.0.lock().unwrap().as_ref().and_then(Session::account) {
        return Ok(AccountStatus {
            exists: true,
            unlocked: true,
            email: Some(a.email.clone()),
            server: Some(a.server.clone()),
            session_id: a.session_id.clone(),
        });
    }
    let path = path(&app)?;
    if !path.exists() {
        return Ok(AccountStatus { exists: false, unlocked: false, email: None, server: None, session_id: None });
    }
    // Server and email are stored in the clear so the unlock screen can name the account.
    let (email, server) = match read_path(&path) {
        Ok(f) => (Some(f.email), Some(f.server)),
        Err(_) => (None, None),
    };
    Ok(AccountStatus { exists: true, unlocked: false, email, server, session_id: None })
}

/// Offline unlock with the master password; returns the cache JSON.
#[tauri::command]
pub async fn account_unlock(app: AppHandle, state: State<'_, VaultState>, password: String) -> Result<String, String> {
    let password = Zeroizing::new(password);
    let file = read(&app)?;
    let vault_key = unwrap_vault_key(&file, &password)?;
    let session = account_session(&file, vault_key)?;
    let cache = open_cache(&file, &session.key)?;
    *state.0.lock().unwrap() = Some(session);
    sweep_attachment_temps(&app);
    Ok(cache.to_string())
}

#[tauri::command]
pub fn account_save(app: AppHandle, state: State<VaultState>, cache: String) -> Result<(), String> {
    update(&app, &state, |file, ck| set_cache(file, ck, &cache))
}

/// Removes the account from this device: `account.keyra`, the account attachment
/// store and the Windows Hello key. Used by sign-out and account deletion.
pub(crate) fn forget(app: &AppHandle, state: &VaultState) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    let path = path(app)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("delete_failed:{e}"))?;
    }
    let _ = fs::remove_file(path.with_extension("keyra.tmp"));
    let _ = fs::remove_dir_all(vault::data_dir(app)?.join(ATTACHMENT_DIR));
    crate::hello::forget(app);
    if guard.as_ref().is_some_and(|s| s.account().is_some()) {
        *guard = None;
    }
    Ok(())
}

#[tauri::command]
pub fn account_forget(app: AppHandle, state: State<VaultState>) -> Result<(), String> {
    forget(&app, &state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::crypto::{self, EncBlob, Kdf};

    const PW: &str = "correct horse battery";
    const SALT: [u8; 16] = [5u8; 16];
    const VK: [u8; 32] = [9u8; 32];
    // Small Argon2 parameters keep the tests fast; production uses the server's values.
    const KDF: Kdf = Kdf { m: 1024, t: 3, p: 1 };

    fn wrapped(password: &str, salt: &[u8; 16], vk: &[u8; 32]) -> EncBlob {
        let master = crypto::master_key(password, salt, KDF).unwrap();
        crypto::seal(&crypto::wrap_key(master.as_ref()), vk, crypto::VAULT_KEY_AAD).unwrap()
    }

    fn sample(cache: &str, refresh: Option<&str>) -> AccountFile {
        let vk = Zeroizing::new(VK);
        build("https://api.keyra.app", "a@b.c", KDF, &SALT, wrapped(PW, &SALT, &VK), &vk, cache, refresh).unwrap()
    }

    fn reparse(file: &AccountFile) -> AccountFile {
        parse(&serde_json::to_string(file).unwrap()).unwrap()
    }

    #[test]
    fn write_read_roundtrip() {
        let file = reparse(&sample("{\"v\":1}", None));
        let json: serde_json::Value = serde_json::to_value(&file).unwrap();
        assert_eq!(json["version"], 2);
        assert!(json["wrappedVaultKey"]["nonce"].is_string());
        assert!(json["refresh"].is_null());
        assert_eq!(file.server, "https://api.keyra.app");
        assert_eq!(file.email, "a@b.c");
        let vk = unwrap_vault_key(&file, PW).unwrap();
        assert_eq!(*vk, VK);
        assert_eq!(open_cache(&file, &cache_key(&vk)).unwrap().as_str(), "{\"v\":1}");
    }

    #[test]
    fn wrong_password() {
        let file = sample("{}", None);
        assert_eq!(unwrap_vault_key(&file, "not the password").unwrap_err(), "wrong_password");
    }

    #[test]
    fn tampered_ciphertext_fails() {
        let mut file = sample("{\"secret\":true}", None);
        let mut ct = B64.decode(&file.ciphertext).unwrap();
        ct[0] ^= 1;
        file.ciphertext = B64.encode(ct);
        let ck = cache_key(&Zeroizing::new(VK));
        assert!(open_cache(&file, &ck).is_err());
        // The cache is bound to its AAD and key: another key does not open it either.
        let good = sample("{}", None);
        assert!(open_cache(&good, &Zeroizing::new([1u8; 32])).is_err());
    }

    #[test]
    fn refresh_token_roundtrip() {
        let ck = cache_key(&Zeroizing::new(VK));
        let mut file = reparse(&sample("{}", Some("rt-1")));
        assert_eq!(read_refresh_blob(&file, &ck).unwrap().as_deref().map(String::as_str), Some("rt-1"));
        set_refresh(&mut file, &ck, Some("rt-2")).unwrap();
        let mut file = reparse(&file);
        assert_eq!(read_refresh_blob(&file, &ck).unwrap().as_deref().map(String::as_str), Some("rt-2"));
        // The refresh blob never opens as the cache (distinct AAD) and the cache is untouched.
        let blob = file.refresh.clone().unwrap();
        assert!(crypto::open(&ck, &blob, CACHE_AAD).is_err());
        assert_eq!(open_cache(&file, &ck).unwrap().as_str(), "{}");
        set_refresh(&mut file, &ck, None).unwrap();
        assert!(read_refresh_blob(&reparse(&file), &ck).unwrap().is_none());
    }

    #[test]
    fn credentials_update_keeps_cache() {
        let ck = cache_key(&Zeroizing::new(VK));
        let mut file = sample("{\"a\":1}", Some("rt"));
        let salt2 = [6u8; 16];
        let kdf2 = Kdf { m: 2048, t: 3, p: 1 };
        let master = crypto::master_key("new password!", &salt2, kdf2).unwrap();
        let w2 = crypto::seal(&crypto::wrap_key(master.as_ref()), &VK, crypto::VAULT_KEY_AAD).unwrap();
        set_credentials(&mut file, kdf2, &salt2, w2);
        let file = reparse(&file);
        assert_eq!(unwrap_vault_key(&file, PW).unwrap_err(), "wrong_password");
        assert_eq!(*unwrap_vault_key(&file, "new password!").unwrap(), VK);
        assert_eq!(open_cache(&file, &ck).unwrap().as_str(), "{\"a\":1}");
        assert_eq!(read_refresh_blob(&file, &ck).unwrap().as_deref().map(String::as_str), Some("rt"));
    }

    #[test]
    fn sealed_meta_feeds_the_session() {
        let file = reparse(&sample("{}", None));
        let json: serde_json::Value = serde_json::to_value(&file).unwrap();
        assert!(json["meta"]["ciphertext"].is_string());
        let session = account_session(&file, Zeroizing::new(VK)).unwrap();
        let a = session.account().unwrap();
        assert_eq!((a.server.as_str(), a.email.as_str()), ("https://api.keyra.app", "a@b.c"));
    }

    #[test]
    fn tampered_clear_server_is_refused() {
        let mut file = sample("{}", None);
        file.server = "https://evil.example".into();
        assert_eq!(account_session(&reparse(&file), Zeroizing::new(VK)).err().as_deref(), Some("corrupt_account"));
        let mut file = sample("{}", None);
        file.email = "x@evil.example".into();
        assert_eq!(account_session(&file, Zeroizing::new(VK)).err().as_deref(), Some("corrupt_account"));
        // The meta blob is bound to its AAD: the cache blob cannot stand in for it.
        let mut file = sample("{}", None);
        file.meta = EncBlob { nonce: file.nonce.clone(), ciphertext: file.ciphertext.clone() };
        assert_eq!(account_session(&file, Zeroizing::new(VK)).err().as_deref(), Some("corrupt_account"));
    }

    #[test]
    fn backup_opens_offline_and_carries_no_session() {
        let file = sample("{\"v\":1,\"data\":{\"items\":[]}}", Some("rt-secret"));
        let mut atts = BTreeMap::new();
        atts.insert("0f8fad5b-d9cb-469f-a165-70867728950e".to_string(), B64.encode([1u8, 2, 3]));
        let json = serde_json::to_string(&backup_of(file, atts.clone())).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(value["refresh"].is_null(), "the backup must not carry the refresh token");
        assert_eq!(value["version"], 2);
        let (cache, got) = open_backup(&json, PW).unwrap();
        assert_eq!(cache.as_str(), "{\"v\":1,\"data\":{\"items\":[]}}");
        assert_eq!(got, atts);
        assert_eq!(open_backup(&json, "not the password").err().as_deref(), Some("wrong_password"));
        // A plain account file (no bundled attachments) opens the same way.
        let plain = serde_json::to_string(&sample("{}", None)).unwrap();
        assert!(open_backup(&plain, PW).unwrap().1.is_empty());
    }

    #[test]
    fn backup_with_hostile_kdf_is_refused() {
        let mut file = sample("{}", None);
        file.kdf = Kdf { m: 4 * 1024 * 1024, t: 3, p: 1 };
        let json = serde_json::to_string(&backup_of(file, BTreeMap::new())).unwrap();
        assert_eq!(open_backup(&json, PW).err().as_deref(), Some("unsupported_kdf"));
    }

    #[test]
    fn credentials_are_written_without_a_session() {
        let dir = std::env::temp_dir().join(format!("keyra-cred-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("account.keyra");
        vault::write_json_atomic(&path, &sample("{\"a\":1}", Some("rt"))).unwrap();
        let salt2 = [6u8; 16];
        let w2 = wrapped("new password!", &salt2, &VK);
        write_credentials_at(&path, &VK, KDF, &salt2, w2.clone()).unwrap();
        let file = read_path(&path).unwrap();
        assert_eq!(*unwrap_vault_key(&file, "new password!").unwrap(), VK);
        assert_eq!(unwrap_vault_key(&file, PW).unwrap_err(), "wrong_password");
        assert_eq!(open_cache(&file, &cache_key(&Zeroizing::new(VK))).unwrap().as_str(), "{\"a\":1}");
        // Another account's file (a different vault key) is never touched.
        assert_eq!(write_credentials_at(&path, &[1u8; 32], KDF, &salt2, w2).err().as_deref(), Some("corrupt_account"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sealed_meta_keeps_the_device_name() {
        let vk = Zeroizing::new(VK);
        let file = build_with_device("https://s", "a@b.c", "Work PC", KDF, &SALT, wrapped(PW, &SALT, &VK), &vk, "{}", None).unwrap();
        assert_eq!(open_meta(&reparse(&file), &cache_key(&vk)).unwrap().device.as_deref(), Some("Work PC"));
        // Files written before the device name existed still open.
        assert!(open_meta(&sample("{}", None), &cache_key(&vk)).is_ok());
    }

    #[test]
    fn versions_do_not_cross() {
        // A local v1 vault is not an account file...
        let v1 = crate::vault::sample_v1_json("pw-long-enough", "{}");
        assert_eq!(parse(&v1).err().as_deref(), Some("unsupported_version"));
        // ...and an account file is not a v1 vault.
        let v2 = serde_json::to_string(&sample("{}", None)).unwrap();
        assert!(crate::vault::parse_file(&v2).is_err());
        assert!(parse("not json").is_err());
    }
}

#[cfg(test)]
#[path = "ios_fixtures_test.rs"]
mod ios_fixtures;
