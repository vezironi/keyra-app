//! Encrypted vault storage.
//!
//! Errors are returned as stable codes (optionally `code:detail`); the frontend
//! translates them into the UI language.
//!
//! The whole vault (logins, cards, notes, subscriptions, settings) is a single JSON
//! document owned by the frontend. On disk it is encrypted with XChaCha20-Poly1305
//! using a 256-bit key derived from the master password with Argon2id. The derived
//! key lives only in memory while the vault is unlocked and is zeroized on lock.
//!
//! The session has a mode: `Local` (this file) or `Account` (`account.keyra`, see
//! `account::cache`). Commands that read or write `vault.keyra` through the session
//! refuse in account mode with `wrong_mode`; `vault_lock` locks either mode.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

const FILE_NAME: &str = "vault.keyra";
const FORMAT_VERSION: u32 = 1;
const AAD: &[u8] = b"keyra-vault-v1";
const MIN_PASSWORD_LEN: usize = 8;
const AUTO_PREFIX: &str = "keyra-auto-";
const MAX_IMPORT_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Copy)]
pub(crate) struct KdfParams {
    m_cost: u32,
    t_cost: u32,
    p_cost: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        // 64 MiB, 3 passes, 4 lanes (OWASP-recommended range for Argon2id).
        Self { m_cost: 64 * 1024, t_cost: 3, p_cost: 4 }
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct VaultFile {
    version: u32,
    kdf: KdfParams,
    salt: String,
    nonce: String,
    ciphertext: String,
    /// Sealed attachments (base64), only present in backup files.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    attachments: BTreeMap<String, String>,
}

pub(crate) struct Session {
    /// The key that seals this mode's file: the Argon2id key of `vault.keyra` in local
    /// mode, the cache key (HKDF of the vault key) of `account.keyra` in account mode.
    pub(crate) key: Zeroizing<[u8; 32]>,
    pub(crate) mode: Mode,
}

pub(crate) enum Mode {
    Local { salt: [u8; 16], kdf: KdfParams },
    Account(AccountSession),
}

pub(crate) struct AccountSession {
    pub(crate) vault_key: Zeroizing<[u8; 32]>,
    pub(crate) server: String,
    pub(crate) email: String,
    pub(crate) session_id: Option<String>,
    /// Access token and when it expires; memory only.
    pub(crate) access: Option<(String, Instant)>,
}

impl Session {
    pub(crate) fn account(&self) -> Option<&AccountSession> {
        match &self.mode {
            Mode::Account(a) => Some(a),
            Mode::Local { .. } => None,
        }
    }
}

#[derive(Default)]
pub struct VaultState(pub(crate) Mutex<Option<Session>>);

#[derive(Serialize)]
pub struct VaultStatus {
    /// Whether `vault.keyra` (the local vault) exists.
    exists: bool,
    /// Whether a session of either mode is open.
    unlocked: bool,
    path: String,
    /// `"account"` if `account.keyra` exists (it wins over a local vault), else
    /// `"local"` if `vault.keyra` exists, else `"none"`.
    mode: &'static str,
    /// Size and modification time (ms) of `vault.keyra`, identifying the file an account
    /// import came from (`importedFrom` in the account cache). `None` without the file.
    size: Option<u64>,
    /// Wire name `modifiedMs` (the TS `VaultStatus`); the other fields keep their names.
    #[serde(rename = "modifiedMs")]
    modified_ms: Option<u64>,
}

/// The session if it is a local one: `vault_locked` without a session, `wrong_mode` in account mode.
fn require_local(session: &Option<Session>) -> Result<&Session, String> {
    match session {
        None => Err("vault_locked".into()),
        Some(s) if s.account().is_some() => Err("wrong_mode".into()),
        Some(s) => Ok(s),
    }
}

/// Local-vault writes that would replace the session or the Hello key are refused
/// while an account file exists (Hello follows the file, see `hello_key`).
fn refuse_if_account_file(account_exists: bool) -> Result<(), String> {
    if account_exists {
        Err("wrong_mode".into())
    } else {
        Ok(())
    }
}

fn refuse_account(state: &VaultState) -> Result<(), String> {
    match state.0.lock().unwrap().as_ref() {
        Some(s) if s.account().is_some() => Err("wrong_mode".into()),
        _ => Ok(()),
    }
}

/// `KEYRA_DATA_DIR`, honoured in debug builds only: it lets two dev instances run
/// side by side with separate data (lib.rs then skips the single-instance plugin).
/// Release builds always use the app data dir.
pub(crate) fn data_dir_override() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("KEYRA_DATA_DIR").filter(|v| !v.is_empty()).map(PathBuf::from)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

/// The app data dir, or the debug-only `KEYRA_DATA_DIR` override.
pub(crate) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match data_dir_override() {
        Some(custom) => custom,
        None => app.path().app_data_dir().map_err(|e| e.to_string())?,
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn vault_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join(FILE_NAME))
}

fn derive_key(password: &str, salt: &[u8], kdf: KdfParams) -> Result<Zeroizing<[u8; 32]>, String> {
    let params = Params::new(kdf.m_cost, kdf.t_cost, kdf.p_cost, Some(32)).map_err(|e| e.to_string())?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(password.as_bytes(), salt, key.as_mut())
        .map_err(|e| e.to_string())?;
    Ok(key)
}

fn encrypt(session: &Session, plaintext: &str) -> Result<VaultFile, String> {
    let Mode::Local { salt, kdf } = session.mode else { return Err("wrong_mode".into()) };
    let cipher = XChaCha20Poly1305::new(session.key.as_ref().into());
    let mut nonce = [0u8; 24];
    OsRng.fill_bytes(&mut nonce);
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: plaintext.as_bytes(), aad: AAD })
        .map_err(|_| "encrypt_failed".to_string())?;
    Ok(VaultFile {
        version: FORMAT_VERSION,
        kdf,
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        ciphertext: B64.encode(ciphertext),
        attachments: BTreeMap::new(),
    })
}

fn file_salt(file: &VaultFile) -> Result<[u8; 16], String> {
    if file.version != FORMAT_VERSION {
        return Err("unsupported_version".into());
    }
    let salt = B64.decode(&file.salt).map_err(|_| "corrupt_vault")?;
    salt.try_into().map_err(|_| "corrupt_vault".into())
}

/// Decrypts a vault file with the given password, returning the plaintext and a session.
fn open(file: &VaultFile, password: &str) -> Result<(String, Session), String> {
    let salt = file_salt(file)?;
    let key = derive_key(password, &salt, file.kdf)?;
    open_with_key(file, key)
}

/// Decrypts a vault file with an already derived key (Windows Hello unlock).
fn open_with_key(file: &VaultFile, key: Zeroizing<[u8; 32]>) -> Result<(String, Session), String> {
    let salt = file_salt(file)?;
    let nonce = B64.decode(&file.nonce).map_err(|_| "corrupt_vault")?;
    let ciphertext = B64.decode(&file.ciphertext).map_err(|_| "corrupt_vault")?;
    if nonce.len() != 24 {
        return Err("corrupt_vault".into());
    }

    let cipher = XChaCha20Poly1305::new(key.as_ref().into());
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(XNonce::from_slice(&nonce), Payload { msg: &ciphertext, aad: AAD })
            .map_err(|_| "wrong_password".to_string())?,
    );
    let text = String::from_utf8(plaintext.to_vec()).map_err(|_| "corrupt_vault")?;
    Ok((text, Session { key, mode: Mode::Local { salt, kdf: file.kdf } }))
}

/// Parses a v1 vault file; other versions (an account file is v2) are refused.
pub(crate) fn parse_file(raw: &str) -> Result<VaultFile, String> {
    let file: VaultFile = serde_json::from_str(raw).map_err(|_| "invalid_vault".to_string())?;
    file_salt(&file)?;
    Ok(file)
}

fn read_file(path: &Path) -> Result<VaultFile, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read_failed:{e}"))?;
    parse_file(&raw)
}

fn write_file(path: &Path, file: &VaultFile) -> Result<(), String> {
    write_json_atomic(path, file)
}

/// Writes atomically: temp file + rename, so a crash never leaves a half-written file.
pub(crate) fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let json = serde_json::to_string(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("keyra.tmp");
    // Flushed to disk before the rename so a crash cannot leave an empty file in place.
    let mut out = fs::File::create(&tmp).map_err(|e| format!("write_failed:{e}"))?;
    out.write_all(json.as_bytes()).map_err(|e| format!("write_failed:{e}"))?;
    out.sync_all().map_err(|e| format!("write_failed:{e}"))?;
    drop(out);
    fs::rename(&tmp, path).map_err(|e| format!("write_failed:{e}"))
}

fn new_session(password: &str) -> Result<Session, String> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err("password_too_short".into());
    }
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let kdf = KdfParams::default();
    let key = derive_key(password, &salt, kdf)?;
    Ok(Session { key, mode: Mode::Local { salt, kdf } })
}

#[tauri::command]
pub fn vault_status(app: AppHandle, state: State<VaultState>) -> Result<VaultStatus, String> {
    let path = vault_path(&app)?;
    let exists = path.exists();
    let mode = if crate::account::cache::exists(&app)? {
        "account"
    } else if exists {
        "local"
    } else {
        "none"
    };
    let meta = fs::metadata(&path).ok().filter(|m| m.is_file());
    let modified_ms = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    Ok(VaultStatus {
        exists,
        unlocked: state.0.lock().unwrap().is_some(),
        path: path.to_string_lossy().into_owned(),
        mode,
        size: meta.as_ref().map(|m| m.len()),
        modified_ms,
    })
}

#[tauri::command]
pub async fn vault_create(app: AppHandle, state: State<'_, VaultState>, password: String, data: String) -> Result<(), String> {
    refuse_if_account_file(crate::account::cache::exists(&app)?)?;
    let path = vault_path(&app)?;
    if path.exists() {
        return Err("vault_exists".into());
    }
    let session = new_session(&password)?;
    write_file(&path, &encrypt(&session, &data)?)?;
    *state.0.lock().unwrap() = Some(session);
    Ok(())
}

#[tauri::command]
pub async fn vault_unlock(app: AppHandle, state: State<'_, VaultState>, password: String) -> Result<String, String> {
    let file = read_file(&vault_path(&app)?)?;
    let (data, session) = open(&file, &password)?;
    *state.0.lock().unwrap() = Some(session);
    Ok(data)
}

#[tauri::command]
pub fn vault_lock(state: State<VaultState>) {
    *state.0.lock().unwrap() = None;
}

#[tauri::command]
pub fn vault_save(app: AppHandle, state: State<VaultState>, data: String) -> Result<(), String> {
    let guard = state.0.lock().unwrap();
    let session = require_local(&guard)?;
    write_file(&vault_path(&app)?, &encrypt(session, &data)?)
}

#[tauri::command]
pub async fn vault_change_password(
    app: AppHandle,
    state: State<'_, VaultState>,
    current: String,
    next: String,
) -> Result<(), String> {
    refuse_account(&state)?;
    let path = vault_path(&app)?;
    let (data, old) = open(&read_file(&path)?, &current)?;
    let session = new_session(&next)?;
    let pending = crate::attachments::rekey(&app, &old.key, &session.key)?;
    write_file(&path, &encrypt(&session, &data)?)?;
    crate::attachments::commit(pending);
    crate::hello::rewrap(&app, &session.key);
    *state.0.lock().unwrap() = Some(session);
    Ok(())
}

/// Writes the encrypted vault plus its attachments to `path`. The backup stays
/// protected by the master password.
fn write_backup(app: &AppHandle, path: &Path) -> Result<(), String> {
    let mut file = read_file(&vault_path(app)?)?;
    file.attachments = crate::attachments::bundle(app)?;
    write_file(path, &file).map_err(|e| e.replace("write_failed", "backup_failed"))
}

#[tauri::command]
pub fn vault_export(app: AppHandle, state: State<VaultState>, path: String) -> Result<(), String> {
    require_local(&state.0.lock().unwrap())?;
    write_backup(&app, Path::new(&path))
}

/// The vault data inside an account cache (`{ v, data, cursor, synced, ... }`, owned by
/// the sync engine); `invalid_vault` when there is none.
fn data_of_cache(cache: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str::<serde_json::Value>(cache)
        .ok()
        .and_then(|mut v| v.get_mut("data").map(serde_json::Value::take))
        .filter(serde_json::Value::is_object)
        .ok_or_else(|| "invalid_vault".to_string())
}

/// Restores an account backup (`account_export`, format v2) as a normal local v1 vault:
/// password -> master key -> wrap key -> vault key -> cache key -> `data`, re-encrypted
/// under a fresh local key from the same password; attachments become legacy files.
fn import_account_backup(app: &AppHandle, state: &VaultState, raw: &str, password: &str) -> Result<String, String> {
    let (cache, bundled) = crate::account::cache::open_backup(raw, password)?;
    let mut data = data_of_cache(&cache)?;
    drop(cache);
    let session = new_session(password)?;
    let legacy = crate::attachments::from_account(&session.key, &mut data, &bundled);
    let text = Zeroizing::new(serde_json::to_string(&data).map_err(|e| e.to_string())?);
    write_file(&vault_path(app)?, &encrypt(&session, &text)?)?;
    crate::attachments::replace_all(app, &legacy)?;
    crate::hello::rewrap(app, &session.key);
    *state.0.lock().unwrap() = Some(session);
    Ok(text.to_string())
}

/// Restores a backup: verifies it opens with `password`, then replaces the current vault.
/// A v2 file is an account backup and is restored as a local vault (local mode only).
#[tauri::command]
pub async fn vault_import(app: AppHandle, state: State<'_, VaultState>, path: String, password: String) -> Result<String, String> {
    let password = Zeroizing::new(password);
    refuse_if_account_file(crate::account::cache::exists(&app)?)?;
    let raw = fs::read_to_string(&path).map_err(|e| format!("read_failed:{e}"))?;
    let version = serde_json::from_str::<serde_json::Value>(&raw).ok().and_then(|v| v.get("version").and_then(|v| v.as_u64()));
    if version == Some(2) {
        return import_account_backup(&app, &state, &raw, &password);
    }
    let mut file = parse_file(&raw)?;
    let (data, session) = open(&file, &password)?;
    let attachments = std::mem::take(&mut file.attachments);
    write_file(&vault_path(&app)?, &file)?;
    crate::attachments::replace_all(&app, &attachments)?;
    crate::hello::rewrap(&app, &session.key);
    *state.0.lock().unwrap() = Some(session);
    Ok(data)
}

/// Deletes the vault for good after checking `password`, returning the app to first-run setup.
#[tauri::command]
pub async fn vault_delete(app: AppHandle, state: State<'_, VaultState>, password: String) -> Result<(), String> {
    refuse_account(&state)?;
    let path = vault_path(&app)?;
    open(&read_file(&path)?, &password)?;
    fs::remove_file(&path).map_err(|e| format!("delete_failed:{e}"))?;
    let _ = fs::remove_file(path.with_extension("keyra.tmp"));
    crate::hello::forget(&app);
    crate::browser::forget(&app);
    crate::attachments::remove_all(&app);
    *state.0.lock().unwrap() = None;
    Ok(())
}

/// Copies the vault into `dir` as `keyra-auto-<stamp>.keyra` and keeps only the newest `keep` copies.
#[tauri::command]
pub fn vault_backup_auto(app: AppHandle, state: State<VaultState>, dir: String, stamp: String, keep: usize) -> Result<String, String> {
    require_local(&state.0.lock().unwrap())?;
    if stamp.is_empty() || !stamp.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("backup_failed:invalid name".into());
    }
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        return Err("backup_dir_missing".into());
    }
    let target = dir.join(format!("{AUTO_PREFIX}{stamp}.keyra"));
    write_backup(&app, &target)?;

    // Stamps sort chronologically, so the oldest copies come first.
    let mut copies: Vec<PathBuf> = fs::read_dir(&dir)
        .map_err(|e| format!("backup_failed:{e}"))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name.starts_with(AUTO_PREFIX) && name.ends_with(".keyra")
        })
        .collect();
    copies.sort();
    let excess = copies.len().saturating_sub(keep.max(1));
    for old in &copies[..excess] {
        let _ = fs::remove_file(old);
    }
    Ok(target.to_string_lossy().into_owned())
}

/// Reads a file the user picked (an export from another password manager).
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("read_failed:{e}"))?;
    if meta.len() > MAX_IMPORT_BYTES {
        return Err("file_too_large".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("read_failed:{e}"))?;
    Ok(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string())
}

/// An account session must be open: `vault_locked` without a session, `wrong_mode` in local mode.
fn require_account_session(state: &VaultState) -> Result<(), String> {
    match state.0.lock().unwrap().as_ref() {
        None => Err("vault_locked".into()),
        Some(s) if s.account().is_none() => Err("wrong_mode".into()),
        Some(_) => Ok(()),
    }
}

/// Deletes `vault.keyra` (and its temp file) in `dir`, then the legacy attachment files
/// `attachments/<id>.bin` of `legacy_ids`. Every id must be 32 lowercase hex characters
/// (checked before anything is deleted); nothing else is touched. Missing files are fine.
fn retire_files(dir: &Path, legacy_ids: &[String]) -> Result<(), String> {
    if !legacy_ids.iter().all(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
        return Err("invalid_id".into());
    }
    let vault = dir.join(FILE_NAME);
    match fs::remove_file(&vault) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("delete_failed:{e}")),
        _ => {}
    }
    let _ = fs::remove_file(vault.with_extension("keyra.tmp"));
    let atts = dir.join(crate::attachments::DIR);
    for id in legacy_ids {
        // A stray file at worst: the vault that referenced it is gone already.
        let _ = fs::remove_file(atts.join(format!("{id}.bin")));
    }
    Ok(())
}

/// Renames `vault.keyra` in `dir` to `vault-left-<stamp>[-n].keyra` (never over an existing
/// file); the legacy attachments stay where they are. Returns the new path.
fn keep_aside(dir: &Path, stamp: u64) -> Result<PathBuf, String> {
    let vault = dir.join(FILE_NAME);
    if !vault.exists() {
        return Err("read_failed:no local vault".into());
    }
    let target = (0..1000)
        .map(|n| dir.join(if n == 0 { format!("vault-left-{stamp}.keyra") } else { format!("vault-left-{stamp}-{n}.keyra") }))
        .find(|p| !p.exists())
        .ok_or_else(|| "write_failed:no free name".to_string())?;
    fs::rename(&vault, &target).map_err(|e| format!("write_failed:{e}"))?;
    Ok(target)
}

/// Writes PDF bytes to a path the user picked in the save dialog (the recovery kit). Only a
/// `.pdf` path, never through a symlink, and an existing file is replaced only if it is a
/// PDF itself (so a renamed vault or any other file can't be clobbered).
fn write_pdf(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let refuse = || Err("write_failed:not a pdf".to_string());
    let is_pdf = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !is_pdf || !bytes.starts_with(b"%PDF-") || bytes.len() > 10 * 1024 * 1024 {
        return refuse();
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => return refuse(),
        Ok(_) => {
            let mut head = [0u8; 5];
            let read = fs::File::open(path).and_then(|mut f| std::io::Read::read_exact(&mut f, &mut head));
            if read.is_err() || &head != b"%PDF-" {
                return refuse();
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("write_failed:{e}")),
    }
    fs::write(path, bytes).map_err(|e| format!("write_failed:{e}"))
}

/// After a local vault moved into an account and synced: deletes `vault.keyra` and the
/// legacy attachment files of `legacy_ids` (the ones that were converted and uploaded).
/// No password check, but an account session must be open; the frontend calls this only
/// after a sync that reached the server with nothing skipped.
#[tauri::command]
pub fn vault_retire(app: AppHandle, state: State<VaultState>, legacy_ids: Vec<String>) -> Result<(), String> {
    require_account_session(&state)?;
    retire_files(&data_dir(&app)?, &legacy_ids)
}

/// Joining an existing account without importing the local vault: keeps it as
/// `vault-left-<stamp>.keyra` in the data dir (an ordinary vault file `vault_import` can
/// open) instead of deleting it. Account session required. Returns the file's path.
#[tauri::command]
pub fn vault_keep_aside(app: AppHandle, state: State<VaultState>) -> Result<String, String> {
    require_account_session(&state)?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    keep_aside(&data_dir(&app)?, stamp).map(|p| p.to_string_lossy().into_owned())
}

/// Saves the recovery kit PDF (built in the frontend) to the path from the save dialog.
#[tauri::command]
pub fn write_pdf_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    write_pdf(Path::new(&path), &bytes)
}

pub(crate) fn is_unlocked(state: &VaultState) -> bool {
    state.0.lock().unwrap().is_some()
}

/// The key of the unlocked local vault (also seals legacy attachments):
/// `vault_locked` without a session, `wrong_mode` in account mode.
pub(crate) fn local_key(state: &VaultState) -> Result<Zeroizing<[u8; 32]>, String> {
    require_local(&state.0.lock().unwrap()).map(|s| s.key.clone())
}

/// The key Windows Hello wraps: the file key in local mode, the vault key in account
/// mode. `hello_unlock` picks the mode by which file exists (`account.keyra` wins), so
/// the session must match that rule or the wrapped key would be the wrong one.
pub(crate) fn hello_key(state: &VaultState, account_exists: bool) -> Result<Zeroizing<[u8; 32]>, String> {
    match state.0.lock().unwrap().as_ref() {
        None => Err("vault_locked".into()),
        Some(Session { key, mode: Mode::Local { .. } }) if !account_exists => Ok(key.clone()),
        Some(Session { mode: Mode::Account(a), .. }) if account_exists => Ok(a.vault_key.clone()),
        Some(_) => Err("wrong_mode".into()),
    }
}

/// Opens the vault with a key unwrapped by Windows Hello.
pub(crate) fn unlock_with_key(app: &AppHandle, state: &VaultState, key: Zeroizing<[u8; 32]>) -> Result<String, String> {
    let file = read_file(&vault_path(app)?)?;
    let (data, session) = open_with_key(&file, key)?;
    *state.0.lock().unwrap() = Some(session);
    Ok(data)
}

/// A v1 vault file as JSON, for tests elsewhere in the crate.
#[cfg(test)]
pub(crate) fn sample_v1_json(password: &str, data: &str) -> String {
    let session = new_session(password).unwrap();
    serde_json::to_string(&encrypt(&session, data).unwrap()).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state_with(session: Option<Session>) -> VaultState {
        VaultState(Mutex::new(session))
    }

    #[test]
    fn vault_status_sends_modified_ms_in_camel_case() {
        let status = VaultStatus { exists: true, unlocked: false, path: "p".into(), mode: "account", size: Some(3), modified_ms: Some(42) };
        let v = serde_json::to_value(&status).unwrap();
        assert_eq!(v["modifiedMs"], 42);
        assert_eq!(v["size"], 3);
        assert!(v.get("modified_ms").is_none());
        // The other fields keep their names.
        assert_eq!(v["exists"], true);
        assert_eq!(v["mode"], "account");
    }

    #[test]
    fn hello_key_follows_the_file_rule() {
        let local = || Session { key: Zeroizing::new([1u8; 32]), mode: Mode::Local { salt: [0u8; 16], kdf: KdfParams::default() } };
        let account = || Session {
            key: Zeroizing::new([2u8; 32]),
            mode: Mode::Account(AccountSession {
                vault_key: Zeroizing::new([3u8; 32]),
                server: "s".into(),
                email: "e".into(),
                session_id: None,
                access: None,
            }),
        };
        assert_eq!(*hello_key(&state_with(Some(local())), false).unwrap(), [1u8; 32]);
        // A local session while account.keyra exists would wrap the wrong key.
        assert_eq!(hello_key(&state_with(Some(local())), true).err().as_deref(), Some("wrong_mode"));
        assert_eq!(*hello_key(&state_with(Some(account())), true).unwrap(), [3u8; 32]);
        assert_eq!(hello_key(&state_with(Some(account())), false).err().as_deref(), Some("wrong_mode"));
        assert_eq!(hello_key(&state_with(None), false).err().as_deref(), Some("vault_locked"));
    }

    #[test]
    fn local_writes_refused_while_account_exists() {
        assert_eq!(refuse_if_account_file(true).err().as_deref(), Some("wrong_mode"));
        assert!(refuse_if_account_file(false).is_ok());
    }

    #[test]
    fn atomic_write_replaces_file() {
        let dir = std::env::temp_dir().join(format!("keyra-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("x.keyra");
        write_json_atomic(&path, &serde_json::json!({"a": 1})).unwrap();
        write_json_atomic(&path, &serde_json::json!({"a": 2})).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"a\":2}");
        assert!(!path.with_extension("keyra.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_and_wrong_password() {
        let session = new_session("correct horse").unwrap();
        let file = encrypt(&session, "{\"hello\":1}").unwrap();
        let (text, _) = open(&file, "correct horse").unwrap();
        assert_eq!(text, "{\"hello\":1}");
        assert!(open(&file, "wrong password").is_err());
    }

    #[test]
    fn account_cache_yields_its_vault_data() {
        let data = data_of_cache("{\"v\":1,\"data\":{\"version\":1,\"items\":[]},\"cursor\":4}").unwrap();
        assert_eq!(data, serde_json::json!({ "version": 1, "items": [] }));
        // A cache that was never filled (fresh sign-in) or has no data is not a vault.
        for bad in ["", "{}", "{\"data\":null}", "not json"] {
            assert_eq!(data_of_cache(bad).err().as_deref(), Some("invalid_vault"), "{bad}");
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keyra-vault-{name}-{}-{}", std::process::id(), OsRng.next_u32()));
        fs::create_dir_all(dir.join(crate::attachments::DIR)).unwrap();
        dir
    }

    fn account_session() -> Session {
        Session {
            key: Zeroizing::new([2u8; 32]),
            mode: Mode::Account(AccountSession { vault_key: Zeroizing::new([3u8; 32]), server: "s".into(), email: "e".into(), session_id: None, access: None }),
        }
    }

    const A: &str = "0123456789abcdef0123456789abcdef";
    const B: &str = "fedcba9876543210fedcba9876543210";

    #[test]
    fn retire_needs_an_account_session() {
        let local = Session { key: Zeroizing::new([1u8; 32]), mode: Mode::Local { salt: [0u8; 16], kdf: KdfParams::default() } };
        assert_eq!(require_account_session(&state_with(None)).err().as_deref(), Some("vault_locked"));
        assert_eq!(require_account_session(&state_with(Some(local))).err().as_deref(), Some("wrong_mode"));
        assert!(require_account_session(&state_with(Some(account_session()))).is_ok());
    }

    #[test]
    fn retire_deletes_the_vault_and_only_the_named_legacy_files() {
        let dir = temp_dir("retire");
        let atts = dir.join(crate::attachments::DIR);
        fs::write(dir.join(FILE_NAME), "v").unwrap();
        fs::write(dir.join("vault.keyra.tmp"), "t").unwrap();
        fs::write(dir.join("account.keyra"), "acc").unwrap();
        fs::write(dir.join("vault-left-1.keyra"), "kept").unwrap();
        fs::write(atts.join(format!("{A}.bin")), "a").unwrap();
        fs::write(atts.join(format!("{B}.bin")), "b").unwrap();
        fs::write(atts.join("notes.txt"), "x").unwrap();
        retire_files(&dir, &[A.to_string()]).unwrap();
        assert!(!dir.join(FILE_NAME).exists());
        assert!(!dir.join("vault.keyra.tmp").exists());
        assert!(!atts.join(format!("{A}.bin")).exists());
        // Everything else stays.
        assert!(atts.join(format!("{B}.bin")).exists());
        assert!(atts.join("notes.txt").exists());
        assert!(dir.join("account.keyra").exists());
        assert!(dir.join("vault-left-1.keyra").exists());
        // Already retired (or never there): fine.
        retire_files(&dir, &[A.to_string()]).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn retire_refuses_ids_that_are_not_32_hex_before_deleting_anything() {
        let dir = temp_dir("retire-bad");
        let atts = dir.join(crate::attachments::DIR);
        fs::write(dir.join(FILE_NAME), "v").unwrap();
        fs::write(atts.join(format!("{A}.bin")), "a").unwrap();
        for bad in ["../vault", "0123456789ABCDEF0123456789ABCDEF", "0f8fad5b-d9cb-469f-a165-70867728950e", "", "0123456789abcdef0123456789abcde/"] {
            assert_eq!(retire_files(&dir, &[A.to_string(), bad.to_string()]).err().as_deref(), Some("invalid_id"), "{bad}");
        }
        assert!(dir.join(FILE_NAME).exists());
        assert!(atts.join(format!("{A}.bin")).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn keep_aside_renames_the_vault_and_leaves_attachments() {
        let dir = temp_dir("aside");
        let atts = dir.join(crate::attachments::DIR);
        fs::write(dir.join(FILE_NAME), "v1").unwrap();
        fs::write(atts.join(format!("{A}.bin")), "a").unwrap();
        let first = keep_aside(&dir, 42).unwrap();
        assert_eq!(first.file_name().unwrap(), "vault-left-42.keyra");
        assert_eq!(fs::read_to_string(&first).unwrap(), "v1");
        assert!(!dir.join(FILE_NAME).exists());
        assert!(atts.join(format!("{A}.bin")).exists());
        // Same second again: never overwrites an earlier copy.
        fs::write(dir.join(FILE_NAME), "v2").unwrap();
        let second = keep_aside(&dir, 42).unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(&first).unwrap(), "v1");
        assert_eq!(fs::read_to_string(&second).unwrap(), "v2");
        // Nothing to set aside.
        assert!(keep_aside(&dir, 43).err().unwrap().starts_with("read_failed"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_writes_only_pdf_files() {
        let dir = temp_dir("pdf");
        let ok = dir.join("kit.pdf");
        write_pdf(&ok, b"%PDF-1.3 x").unwrap();
        assert_eq!(fs::read(&ok).unwrap(), b"%PDF-1.3 x");
        assert_eq!(write_pdf(&dir.join("kit.exe"), b"%PDF-1.3").err().as_deref(), Some("write_failed:not a pdf"));
        assert_eq!(write_pdf(&dir.join("kit.pdf"), b"MZ").err().as_deref(), Some("write_failed:not a pdf"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_replaces_only_an_existing_pdf() {
        let dir = temp_dir("pdf-over");
        let old = dir.join("old.pdf");
        fs::write(&old, b"%PDF-1.4 old").unwrap();
        write_pdf(&old, b"%PDF-1.3 new").unwrap();
        assert_eq!(fs::read(&old).unwrap(), b"%PDF-1.3 new");
        // A file named .pdf that is not a PDF (e.g. a vault renamed) is never overwritten.
        let other = dir.join("vault.pdf");
        fs::write(&other, b"{\"version\":1}").unwrap();
        assert_eq!(write_pdf(&other, b"%PDF-1.3 new").err().as_deref(), Some("write_failed:not a pdf"));
        assert_eq!(fs::read(&other).unwrap(), b"{\"version\":1}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn pdf_refuses_a_symlink_target() {
        let dir = temp_dir("pdf-link");
        let target = dir.join("target.pdf");
        fs::write(&target, b"%PDF-1.4 target").unwrap();
        let link = dir.join("link.pdf");
        // Creating symlinks needs developer mode or admin rights on Windows: skip if not allowed.
        if std::os::windows::fs::symlink_file(&target, &link).is_err() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        assert_eq!(write_pdf(&link, b"%PDF-1.3 new").err().as_deref(), Some("write_failed:not a pdf"));
        assert_eq!(fs::read(&target).unwrap(), b"%PDF-1.4 target");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn pdf_refuses_a_symlink_target() {
        let dir = temp_dir("pdf-link");
        let target = dir.join("target.pdf");
        fs::write(&target, b"%PDF-1.4 target").unwrap();
        let link = dir.join("link.pdf");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(write_pdf(&link, b"%PDF-1.3 new").err().as_deref(), Some("write_failed:not a pdf"));
        assert_eq!(fs::read(&target).unwrap(), b"%PDF-1.4 target");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_short_password() {
        assert!(new_session("short").is_err());
    }
}

#[cfg(test)]
#[path = "ios_fixtures_test.rs"]
mod ios_fixtures;
