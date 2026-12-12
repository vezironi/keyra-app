//! Account-mode attachments (PROTOCOL.md section 7, API.md "Attachments").
//!
//! Files live in `attachments-account/<uuid>.bin` ([`cache::ATTACHMENT_DIR`]) already in
//! wire form: `nonce(24) || ciphertext+tag` under a per-file random `fileKey` with AAD
//! `keyra-att-v1|<id>`. The `fileKey` (base64) is kept by the owning item, never here.
//! Exactly these bytes are uploaded and downloaded; decryption happens only in
//! `account_attachment_save`.
//!
//! Transfers use the shared client with a 10-minute per-request total
//! ([`http::TRANSFER_TIMEOUT`]). Bodies are streamed to and from disk, so at most one
//! attachment is ever held in memory (and only while it is sealed or opened).
//! Every file write is atomic (unique temp file + rename).
//!
//! Upload (API.md): reserve `{ id, size }` with the encrypted size, `PUT` the bytes to
//! `upload.url` with every header of `upload.headers` (the Keyra bearer is added only
//! when the URL has the API origin), then complete. A reservation that already exists
//! (`api:attachment_exists`) is completed directly; if the server reports
//! `api:upload_incomplete`, the upload is retried once (for an existing reservation by
//! deleting it and reserving again, since only a fresh reservation yields a target).
//!
//! Download: `GET /v1/attachments/<id>` (bearer) answers `302`; the absolute `Location`
//! (`https`, or `http` on loopback) is fetched without any `Authorization` header.
//!
//! Errors: `invalid_id`, `invalid_file_key`, `file_too_large`, `attachment_missing`,
//! `attachment_corrupt`, `read_failed:..`, `write_failed:..`, `delete_failed:..`, plus
//! the [`http`] strings (`offline`, `session_expired`, `api:<code>`).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::{rngs::OsRng, RngCore};
use reqwest::header::{HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE, LOCATION};
use reqwest::{Method, RequestBuilder, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, State};
use url::{Host, Url};
use zeroize::Zeroizing;

use super::cache;
use super::commands::{authed, AccountNet, SessionTokens};
use super::crypto;
use super::http::{self, Client};
use crate::vault::{self, VaultState};

/// The server's per-attachment limit on the encrypted (wire) size.
pub(crate) const MAX_WIRE: u64 = 52_428_800;
/// Nonce (24) + Poly1305 tag (16).
const OVERHEAD: u64 = 40;
/// The largest plaintext whose wire form fits [`MAX_WIRE`].
pub(crate) const MAX_PLAIN: u64 = MAX_WIRE - OVERHEAD;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedAttachment {
    id: String,
    name: String,
    /// Plaintext bytes.
    size: u64,
    file_key: Zeroizing<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertedAttachment {
    legacy_id: String,
    id: String,
    file_key: Zeroizing<String>,
}

/// A legacy attachment that was not converted, and why (`attachment_missing`,
/// `attachment_corrupt`, `file_too_large`, `write_failed:..`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedLegacy {
    legacy_id: String,
    reason: String,
}

#[derive(Serialize)]
pub struct LegacyConversion {
    converted: Vec<ConvertedAttachment>,
    skipped: Vec<SkippedLegacy>,
}

/// An entry of `GET /v1/attachments`.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAttachment {
    id: String,
    size: u64,
    status: String,
    created_at: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ExportResult {
    /// Ids that were neither on this device nor could be downloaded (not in the backup).
    pub(crate) missing: Vec<String>,
}

/// An upload target from the reserve answer.
struct Target {
    url: Url,
    headers: Vec<(HeaderName, HeaderValue)>,
}

// ---- local files -------------------------------------------------------------

/// `attachments-account/` in the data dir (created).
pub(crate) fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = vault::data_dir(app)?.join(cache::ATTACHMENT_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("write_failed:{e}"))?;
    Ok(dir)
}

/// The store, once an account session is open (`vault_locked` / `wrong_mode` otherwise).
fn account_dir(app: &AppHandle, state: &VaultState) -> Result<PathBuf, String> {
    cache::server(state)?;
    store_dir(app)
}

fn file_in(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !crypto::is_uuid(id) {
        return Err("invalid_id".into());
    }
    Ok(dir.join(format!("{id}.bin")))
}

/// A random v4 UUID (lowercase, hyphenated).
fn new_id() -> String {
    let mut b = [0u8; 16];
    OsRng.fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    crypto::hyphenate_legacy_id(&hex).expect("32 hex chars")
}

fn new_file_key() -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(key.as_mut());
    key
}

fn encode_key(key: &[u8; 32]) -> Zeroizing<String> {
    Zeroizing::new(B64.encode(key))
}

fn parse_file_key(b64: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let raw = Zeroizing::new(B64.decode(b64.trim()).map_err(|_| "invalid_file_key".to_string())?);
    let key: [u8; 32] = raw.as_slice().try_into().map_err(|_| "invalid_file_key".to_string())?;
    Ok(Zeroizing::new(key))
}

/// A temp file next to `path` with a unique name (concurrent writers never share one).
fn temp_beside(path: &Path) -> PathBuf {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    path.with_file_name(format!("{name}.{:08x}.tmp", OsRng.next_u32()))
}

/// Flushes `tmp` and renames it over `path`; `tmp` is removed on failure.
fn commit(mut out: fs::File, tmp: &Path, path: &Path) -> Result<(), String> {
    let done = out.flush().and_then(|_| out.sync_all()).map_err(|e| format!("write_failed:{e}"));
    drop(out);
    let done = done.and_then(|_| fs::rename(tmp, path).map_err(|e| format!("write_failed:{e}")));
    if done.is_err() {
        let _ = fs::remove_file(tmp);
    }
    done
}

/// Writes `bytes` to `path` atomically (temp file + rename).
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = temp_beside(path);
    let mut out = fs::File::create(&tmp).map_err(|e| format!("write_failed:{e}"))?;
    if let Err(e) = out.write_all(bytes) {
        drop(out);
        let _ = fs::remove_file(&tmp);
        return Err(format!("write_failed:{e}"));
    }
    commit(out, &tmp, path)
}

/// Writes `bytes` to `path` only if nothing is there yet (temp file + hard link, so a
/// complete file appears at once and an existing one is never replaced).
fn write_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = temp_beside(path);
    let written = (|| {
        let mut out = fs::File::create_new(&tmp)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        drop(out);
        match fs::hard_link(&tmp, path) {
            // A file system without hard links: fall back to a checked rename.
            Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
                if path.exists() {
                    return Err(std::io::ErrorKind::AlreadyExists.into());
                }
                fs::rename(&tmp, path)
            }
            other => other,
        }
    })();
    let _ = fs::remove_file(&tmp);
    written
}

/// Stores a new attachment under a fresh random id: `seal(id)` gives its wire bytes.
/// An id that already exists (vanishingly rare) is never overwritten; another is drawn.
fn store_new(dir: &Path, seal: impl Fn(&str) -> Result<Vec<u8>, String>) -> Result<String, String> {
    for _ in 0..4 {
        let id = new_id();
        let blob = seal(&id)?;
        match write_new(&file_in(dir, &id)?, &blob) {
            Ok(()) => return Ok(id),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("write_failed:{e}")),
        }
    }
    Err("write_failed:id collision".into())
}

/// Removes `*.tmp` files older than an hour from `dir` (left by a crash mid-transfer).
/// Younger ones may belong to a transfer that is still running.
pub(crate) fn sweep_temp(dir: &Path) {
    const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > MAX_AGE);
        if stale && path.extension().is_some_and(|e| e == "tmp") && path.is_file() {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Seals the file at `source` under a new id and `fileKey` into `dir`.
pub(crate) fn add_file(dir: &Path, source: &Path) -> Result<AddedAttachment, String> {
    let meta = fs::metadata(source).map_err(|e| format!("read_failed:{e}"))?;
    if meta.len() > MAX_PLAIN {
        return Err("file_too_large".into());
    }
    let plain = Zeroizing::new(fs::read(source).map_err(|e| format!("read_failed:{e}"))?);
    // The file may have grown since the size check.
    if plain.len() as u64 > MAX_PLAIN {
        return Err("file_too_large".into());
    }
    let key = new_file_key();
    let id = store_new(dir, |id| crypto::seal_file(&key, id, &plain))?;
    let name = source.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_string();
    Ok(AddedAttachment { id, name, size: plain.len() as u64, file_key: encode_key(&key) })
}

/// Opens the stored attachment `id` with `file_key` and writes the plaintext to `dest`.
pub(crate) fn save_file(dir: &Path, id: &str, file_key: &str, dest: &Path) -> Result<(), String> {
    let path = file_in(dir, id)?;
    let key = parse_file_key(file_key)?;
    let blob = fs::read(path).map_err(|_| "attachment_missing".to_string())?;
    let plain = crypto::open_file(&key, id, &blob).map_err(|_| "attachment_corrupt".to_string())?;
    drop(blob);
    write_atomic(dest, &plain)
}

/// See `attachments_convert_legacy`. One attachment is in memory at a time.
pub(crate) fn convert_legacy(legacy_dir: &Path, dir: &Path, local_key: &[u8; 32], ids: &[String]) -> Result<LegacyConversion, String> {
    let mut todo: Vec<&str> = Vec::new();
    for legacy in ids {
        crypto::hyphenate_legacy_id(legacy).ok_or_else(|| "invalid_id".to_string())?;
        if !todo.contains(&legacy.as_str()) {
            todo.push(legacy);
        }
    }
    let mut out = LegacyConversion { converted: Vec::new(), skipped: Vec::new() };
    for legacy in todo {
        match convert_one(legacy_dir, dir, local_key, legacy) {
            Ok(c) => out.converted.push(c),
            Err(reason) => out.skipped.push(SkippedLegacy { legacy_id: legacy.to_string(), reason }),
        }
    }
    Ok(out)
}

fn convert_one(legacy_dir: &Path, dir: &Path, local_key: &[u8; 32], legacy: &str) -> Result<ConvertedAttachment, String> {
    let path = legacy_dir.join(format!("{legacy}.bin"));
    let size = fs::metadata(&path).map_err(|_| "attachment_missing".to_string())?.len();
    // Legacy files have the same 40-byte overhead, so this is the upload cap.
    if size > MAX_WIRE {
        return Err("file_too_large".into());
    }
    let blob = fs::read(&path).map_err(|_| "attachment_missing".to_string())?;
    let plain = crate::attachments::unseal(local_key, legacy, &blob).map_err(|_| "attachment_corrupt".to_string())?;
    drop(blob);
    let key = new_file_key();
    let id = store_new(dir, |id| crypto::seal_file(&key, id, &plain))?;
    Ok(ConvertedAttachment { legacy_id: legacy.to_string(), id, file_key: encode_key(&key) })
}

/// A stored attachment file (`account_attachment_local_ids`).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    pub(crate) id: String,
    /// Last modification, ms since the epoch (`None` if the OS can't tell).
    pub(crate) modified_ms: Option<u64>,
}

/// The `<uuid>.bin` files in `dir` (regular files only; temp files and anything else skipped).
pub(crate) fn local_files(dir: &Path) -> Vec<LocalFile> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let id = name.strip_suffix(".bin").filter(|id| crypto::is_uuid(id))?;
            let meta = fs::symlink_metadata(e.path()).ok().filter(|m| m.is_file())?;
            let modified_ms = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
            Some(LocalFile { id: id.to_string(), modified_ms })
        })
        .collect()
}

fn remove_local(dir: &Path, id: &str) -> Result<(), String> {
    match fs::remove_file(file_in(dir, id)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("delete_failed:{e}")),
        _ => Ok(()),
    }
}

// ---- network -----------------------------------------------------------------

fn offline(_: reqwest::Error) -> String {
    "offline".into()
}

fn bad_response() -> String {
    "api:invalid_response".into()
}

/// A storage URL given by the server (upload target or download `Location`): absolute,
/// `https`, or `http` on loopback only; no credentials.
fn transfer_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| bad_response())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(bad_response());
    }
    let ok = match (url.scheme(), url.host()) {
        ("https", Some(_)) => true,
        ("http", Some(Host::Domain(d))) => d == "localhost",
        ("http", Some(Host::Ipv4(ip))) => ip.is_loopback(),
        ("http", Some(Host::Ipv6(ip))) => ip.is_loopback(),
        _ => false,
    };
    if ok {
        Ok(url)
    } else {
        Err(bad_response())
    }
}

/// A raw request to the API origin with the bearer; on `401 unauthorized` the token is
/// refreshed and the request rebuilt (its body re-read) once, like [`Client::call`].
async fn send_authed(client: &Client<'_>, build: impl Fn(&str) -> Result<RequestBuilder, String>) -> Result<Response, String> {
    let token = client.access_token(None).await?;
    let res = build(&token)?.send().await.map_err(offline)?;
    if res.status() != StatusCode::UNAUTHORIZED {
        return Ok(res);
    }
    let code = http::error_of(res).await;
    if code != "api:unauthorized" {
        return Err(code);
    }
    let token = client.access_token(Some(&token)).await?;
    let res = build(&token)?.send().await.map_err(offline)?;
    if res.status() == StatusCode::UNAUTHORIZED {
        let code = http::error_of(res).await;
        return Err(if code == "api:unauthorized" { "session_expired".into() } else { code });
    }
    Ok(res)
}

fn hop_by_hop(name: &HeaderName) -> bool {
    const HOP: [&str; 6] = ["transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer"];
    HOP.contains(&name.as_str()) || name.as_str().starts_with("proxy-")
}

/// `POST /v1/attachments { id, size }` -> the upload target.
async fn reserve(client: &Client<'_>, id: &str, size: u64) -> Result<Target, String> {
    let v = client.call(Method::POST, "/v1/attachments", Some(json!({ "id": id, "size": size })), true).await?;
    let upload = v.get("upload").ok_or_else(bad_response)?;
    if upload.get("method").and_then(Value::as_str) != Some("PUT") {
        return Err(bad_response());
    }
    let url = transfer_url(upload.get("url").and_then(Value::as_str).ok_or_else(bad_response)?)?;
    let mut headers = Vec::new();
    if let Some(map) = upload.get("headers").filter(|h| !h.is_null()) {
        for (name, value) in map.as_object().ok_or_else(bad_response)? {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| bad_response())?;
            let value = HeaderValue::from_str(value.as_str().ok_or_else(bad_response)?).map_err(|_| bad_response())?;
            // The body length is set from the file, the host from the URL; hop-by-hop
            // headers belong to a connection, not to this request.
            if name != CONTENT_LENGTH && name != reqwest::header::HOST && !hop_by_hop(&name) {
                headers.push((name, value));
            }
        }
    }
    Ok(Target { url, headers })
}

/// Streams the file to the upload target. The Keyra bearer is added only for the API origin.
async fn put(client: &Client<'_>, path: &Path, size: u64, target: &Target) -> Result<(), String> {
    let own = client.same_origin(&target.url);
    let build = |token: Option<&str>| -> Result<RequestBuilder, String> {
        let file = fs::File::open(path).map_err(|_| "attachment_missing".to_string())?;
        let mut req = client
            .raw()
            .put(target.url.clone())
            .timeout(http::TRANSFER_TIMEOUT)
            .header(CONTENT_LENGTH, size)
            .body(reqwest::Body::from(tokio::fs::File::from_std(file)));
        for (name, value) in &target.headers {
            if !(token.is_some() && name == reqwest::header::AUTHORIZATION) {
                req = req.header(name, value.clone());
            }
        }
        if !target.headers.iter().any(|(n, _)| n == CONTENT_TYPE) {
            req = req.header(CONTENT_TYPE, "application/octet-stream");
        }
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        Ok(req)
    };
    let res = if own { send_authed(client, |t| build(Some(t))).await? } else { build(None)?.send().await.map_err(offline)? };
    if res.status().is_success() {
        Ok(())
    } else {
        Err(http::error_of(res).await)
    }
}

async fn complete(client: &Client<'_>, id: &str) -> Result<(), String> {
    client.call(Method::POST, &format!("/v1/attachments/{id}/complete"), None, true).await.map(drop)
}

/// reserve -> PUT -> complete (see the module docs for the retries).
pub(crate) async fn upload(client: &Client<'_>, dir: &Path, id: &str) -> Result<(), String> {
    let path = file_in(dir, id)?;
    let size = fs::metadata(&path).map_err(|_| "attachment_missing".to_string())?.len();
    if size < OVERHEAD {
        return Err("attachment_corrupt".into());
    }
    let incomplete = |r: &Result<(), String>| matches!(r, Err(e) if e == "api:upload_incomplete");
    match reserve(client, id, size).await {
        Ok(target) => {
            put(client, &path, size, &target).await?;
            let done = complete(client, id).await;
            if !incomplete(&done) {
                return done;
            }
            put(client, &path, size, &target).await?;
            complete(client, id).await
        }
        Err(e) if e == "api:attachment_exists" => {
            let done = complete(client, id).await;
            if !incomplete(&done) {
                return done;
            }
            // A pending reservation without its bytes (an interrupted upload): only a new
            // reservation yields an upload target, so the stale one is dropped first.
            delete_remote(client, id).await?;
            let target = reserve(client, id, size).await?;
            put(client, &path, size, &target).await?;
            complete(client, id).await
        }
        Err(e) => Err(e),
    }
}

/// `GET /v1/attachments/<id>` -> 302 -> the wire bytes, streamed into the store.
pub(crate) async fn download(client: &Client<'_>, dir: &Path, id: &str) -> Result<(), String> {
    let path = file_in(dir, id)?;
    let endpoint = client.endpoint(&format!("/v1/attachments/{id}"));
    let res = send_authed(client, |t| Ok(client.raw().get(&endpoint).bearer_auth(t))).await?;
    if res.status() != StatusCode::FOUND {
        return Err(if res.status().is_success() { bad_response() } else { http::error_of(res).await });
    }
    let location = res.headers().get(LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(bad_response)?;
    let url = transfer_url(location)?;
    // A fresh request: no Authorization header ever goes to the storage URL.
    let mut res = client.raw().get(url).timeout(http::TRANSFER_TIMEOUT).send().await.map_err(offline)?;
    if !res.status().is_success() {
        return Err(http::error_of(res).await);
    }
    if res.content_length().is_some_and(|n| n > MAX_WIRE) {
        return Err("api:response_too_large".into());
    }
    let tmp = temp_beside(&path);
    let mut out = fs::File::create(&tmp).map_err(|e| format!("write_failed:{e}"))?;
    let mut total = 0u64;
    let streamed: Result<(), String> = async {
        while let Some(chunk) = res.chunk().await.map_err(offline)? {
            total += chunk.len() as u64;
            if total > MAX_WIRE {
                return Err("api:response_too_large".into());
            }
            out.write_all(&chunk).map_err(|e| format!("write_failed:{e}"))?;
        }
        if total < OVERHEAD {
            return Err("attachment_corrupt".into());
        }
        Ok(())
    }
    .await;
    if let Err(e) = streamed {
        drop(out);
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    commit(out, &tmp, &path)
}

/// `DELETE /v1/attachments/<id>`; an attachment the server no longer has is fine.
pub(crate) async fn delete_remote(client: &Client<'_>, id: &str) -> Result<(), String> {
    if !crypto::is_uuid(id) {
        return Err("invalid_id".into());
    }
    match client.call(Method::DELETE, &format!("/v1/attachments/{id}"), None, true).await {
        Err(e) if e == "api:not_found" => Ok(()),
        other => other.map(drop),
    }
}

/// `GET /v1/attachments`.
pub(crate) async fn list(client: &Client<'_>) -> Result<Vec<RemoteAttachment>, String> {
    let v = client.call(Method::GET, "/v1/attachments", None, true).await?;
    serde_json::from_value(v).map_err(|_| bad_response())
}

/// Downloads every id in `ids` that is not in `dir` (best effort, one at a time) and
/// returns those that are still missing: invalid ids, failed downloads, and after a
/// network failure (`offline`, `session_expired`) every remaining one without trying.
pub(crate) async fn fetch_missing(client: &Client<'_>, dir: &Path, ids: &[String]) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    let mut gave_up = false;
    for id in ids {
        if seen.contains(&id.as_str()) {
            continue;
        }
        seen.push(id);
        let Ok(path) = file_in(dir, id) else {
            missing.push(id.clone());
            continue;
        };
        if path.exists() {
            continue;
        }
        if gave_up {
            missing.push(id.clone());
            continue;
        }
        if let Err(e) = download(client, dir, id).await {
            gave_up = e == "offline" || e == "session_expired";
            missing.push(id.clone());
        }
    }
    missing
}

// ---- commands ----------------------------------------------------------------

/// Encrypts the file at `path` into the account store under a new id and `fileKey`.
#[tauri::command]
pub async fn account_attachment_add(app: AppHandle, state: State<'_, VaultState>, path: String) -> Result<AddedAttachment, String> {
    let dir = account_dir(&app, &state)?;
    tauri::async_runtime::spawn_blocking(move || add_file(&dir, Path::new(&path))).await.map_err(|_| "encrypt_failed".to_string())?
}

/// Decrypts an attachment to `path` (a location the user picked), downloading it first
/// when it is not on this device.
#[tauri::command]
pub async fn account_attachment_save(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    id: String,
    file_key: String,
    path: String,
) -> Result<(), String> {
    let file_key = Zeroizing::new(file_key);
    let dir = account_dir(&app, &state)?;
    if !file_in(&dir, &id)?.exists() {
        let tokens = SessionTokens { app: &app, state: &state };
        download(&authed(&state, &net, &tokens)?, &dir, &id).await?;
    }
    tauri::async_runtime::spawn_blocking(move || save_file(&dir, &id, &file_key, Path::new(&path)))
        .await
        .map_err(|_| "decrypt_failed".to_string())?
}

/// Uploads a stored attachment (reserve -> PUT -> complete).
#[tauri::command]
pub async fn account_attachment_upload(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, id: String) -> Result<(), String> {
    let dir = account_dir(&app, &state)?;
    let tokens = SessionTokens { app: &app, state: &state };
    upload(&authed(&state, &net, &tokens)?, &dir, &id).await
}

/// Downloads an attachment into the account store (replacing any local copy).
#[tauri::command]
pub async fn account_attachment_download(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>, id: String) -> Result<(), String> {
    let dir = account_dir(&app, &state)?;
    let tokens = SessionTokens { app: &app, state: &state };
    download(&authed(&state, &net, &tokens)?, &dir, &id).await
}

/// Deletes the local file; with `remote` also the server copy (`404` ignored).
#[tauri::command]
pub async fn account_attachment_remove(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    id: String,
    remote: bool,
) -> Result<(), String> {
    let dir = account_dir(&app, &state)?;
    remove_local(&dir, &id)?;
    if remote {
        let tokens = SessionTokens { app: &app, state: &state };
        delete_remote(&authed(&state, &net, &tokens)?, &id).await?;
    }
    Ok(())
}

/// The attachment files stored on this device, for the stale-copy cleanup after the first
/// sync of a session (the frontend decides; removal goes through `account_attachment_remove`).
#[tauri::command]
pub fn account_attachment_local_ids(app: AppHandle, state: State<'_, VaultState>) -> Result<Vec<LocalFile>, String> {
    Ok(local_files(&account_dir(&app, &state)?))
}

/// `GET /v1/attachments`: the account's attachments on the server.
#[tauri::command]
pub async fn account_attachment_list(app: AppHandle, state: State<'_, VaultState>, net: State<'_, AccountNet>) -> Result<Vec<RemoteAttachment>, String> {
    let tokens = SessionTokens { app: &app, state: &state };
    list(&authed(&state, &net, &tokens)?).await
}

/// Local mode only: re-encrypts legacy attachments (vault key, 32-hex id) into the
/// account store, each under a fresh random id and a new `fileKey`; an existing file is
/// never overwritten. Legacy files are kept. Each run yields new ids; callers must use
/// the ids/keys from the latest successful run; earlier uploads become orphans cleaned
/// by reconcile. Entries that could not be converted (missing, not opening, over the
/// 50 MB upload cap, a failed write) are listed in `skipped`; the rest still convert.
#[tauri::command]
pub async fn attachments_convert_legacy(app: AppHandle, state: State<'_, VaultState>, ids: Vec<String>) -> Result<LegacyConversion, String> {
    let key = vault::local_key(&state)?;
    let (legacy_dir, dir) = (crate::attachments::dir(&app)?, store_dir(&app)?);
    tauri::async_runtime::spawn_blocking(move || convert_legacy(&legacy_dir, &dir, &key, &ids))
        .await
        .map_err(|_| "encrypt_failed".to_string())?
}

#[cfg(test)]
mod tests {
    use super::super::http::mock::{MemTokens, Mock, Reply, Seen};
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const ID2: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

    fn run<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keyra-files-{name}-{}-{}", std::process::id(), OsRng.next_u32()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    fn key_of(b64: &str) -> [u8; 32] {
        B64.decode(b64).unwrap().try_into().unwrap()
    }

    /// A stored wire file for `id` (random content), returned with its bytes.
    fn stored(dir: &Path, id: &str, len: usize) -> Vec<u8> {
        let mut plain = vec![0u8; len];
        OsRng.fill_bytes(&mut plain);
        let blob = crypto::seal_file(&[2u8; 32], id, &plain).unwrap();
        fs::write(dir.join(format!("{id}.bin")), &blob).unwrap();
        blob
    }

    fn client<'a>(base: &str, tokens: &'a MemTokens, lock: &'a tokio::sync::Mutex<()>) -> Client<'a> {
        Client::authed(http::parse_server(base).unwrap(), http::http(), tokens, lock)
    }

    fn reserve_answer(url: &str, headers: Value) -> String {
        json!({ "upload": { "url": url, "method": "PUT", "headers": headers } }).to_string()
    }

    fn seen(mock: &Mock) -> Vec<Seen> {
        mock.seen.lock().unwrap().clone()
    }

    #[test]
    fn local_ids_list_only_stored_attachments() {
        let dir = temp("local-ids");
        fs::write(dir.join(format!("{ID}.bin")), b"x").unwrap();
        fs::write(dir.join(format!("{ID2}.bin.tmp")), b"x").unwrap();
        fs::write(dir.join("not-a-uuid.bin"), b"x").unwrap();
        fs::write(dir.join(format!("{ID2}.txt")), b"x").unwrap();
        fs::create_dir_all(dir.join(format!("{ID2}.bin"))).unwrap();
        let got = local_files(&dir);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, ID);
        assert!(got[0].modified_ms.is_some());
        assert!(local_files(&dir.join("missing")).is_empty());
    }

    #[test]
    fn add_writes_the_wire_form_and_save_opens_it() {
        let (dir, src) = (temp("add"), temp("add-src"));
        let source = src.join("report.pdf");
        fs::write(&source, b"quarterly numbers").unwrap();
        let added = add_file(&dir, &source).unwrap();
        assert!(crypto::is_uuid(&added.id), "{}", added.id);
        assert_eq!(&added.id[14..15], "4", "a v4 uuid");
        assert_eq!((added.name.as_str(), added.size), ("report.pdf", 17));
        // The stored file is exactly the PROTOCOL.md wire form of crypto::seal_file.
        let blob = fs::read(dir.join(format!("{}.bin", added.id))).unwrap();
        assert_eq!(blob.len(), 17 + 40);
        let fk = key_of(&added.file_key);
        assert_eq!(crypto::open_file(&fk, &added.id, &blob).unwrap().as_slice(), b"quarterly numbers");
        assert_eq!(names(&dir), [format!("{}.bin", added.id)], "no temp files are left");
        // Two adds never share an id or a key.
        let other = add_file(&dir, &source).unwrap();
        assert!(other.id != added.id && *other.file_key != *added.file_key);

        let dest = src.join("out.pdf");
        save_file(&dir, &added.id, &added.file_key, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"quarterly numbers");
        assert_eq!(save_file(&dir, &added.id, &other.file_key, &dest).err().as_deref(), Some("attachment_corrupt"));
        assert_eq!(save_file(&dir, ID, &added.file_key, &dest).err().as_deref(), Some("attachment_missing"));
        assert_eq!(save_file(&dir, "../x", &added.file_key, &dest).err().as_deref(), Some("invalid_id"));
        assert_eq!(save_file(&dir, &added.id, "c2hvcnQ=", &dest).err().as_deref(), Some("invalid_file_key"));
        assert_eq!(save_file(&dir, &added.id, "not base64!", &dest).err().as_deref(), Some("invalid_file_key"));
        let _ = (fs::remove_dir_all(&dir), fs::remove_dir_all(&src));
    }

    #[test]
    fn files_over_the_limit_are_refused() {
        let (dir, src) = (temp("big"), temp("big-src"));
        let source = src.join("big.bin");
        fs::File::create(&source).unwrap().set_len(MAX_PLAIN + 1).unwrap();
        assert_eq!(add_file(&dir, &source).err().as_deref(), Some("file_too_large"));
        assert!(names(&dir).is_empty());
        assert!(add_file(&dir, &src.join("nope")).err().unwrap().starts_with("read_failed"));
        let _ = (fs::remove_dir_all(&dir), fs::remove_dir_all(&src));
    }

    #[test]
    fn legacy_attachments_convert_to_fresh_ids_and_stay() {
        let (legacy, dir) = (temp("legacy"), temp("legacy-new"));
        let local = [7u8; 32];
        let (a, gone, foreign) = ("0123456789abcdef0123456789abcdef", "ffffffffffffffffffffffffffffffff", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        fs::write(legacy.join(format!("{a}.bin")), crate::attachments::seal(&local, a, b"old file").unwrap()).unwrap();
        fs::write(legacy.join(format!("{foreign}.bin")), crate::attachments::seal(&[1u8; 32], foreign, b"x").unwrap()).unwrap();
        let ids = vec![a.to_string(), gone.to_string(), foreign.to_string(), a.to_string()];
        let first = convert_legacy(&legacy, &dir, &local, &ids).unwrap();
        // A missing file or one the key does not open is reported, not converted; duplicates once.
        assert_eq!(first.converted.len(), 1);
        let reasons: Vec<_> = first.skipped.iter().map(|s| (s.legacy_id.as_str(), s.reason.as_str())).collect();
        assert_eq!(reasons, [(gone, "attachment_missing"), (foreign, "attachment_corrupt")]);
        let c1 = &first.converted[0];
        assert_eq!(c1.legacy_id, a);
        assert!(crypto::is_uuid(&c1.id) && &c1.id[14..15] == "4", "a fresh v4 uuid: {}", c1.id);
        assert_ne!(c1.id, "01234567-89ab-cdef-0123-456789abcdef", "never the hyphenated legacy id");

        // A second run never reuses (or overwrites) the first run's id and key.
        let second = convert_legacy(&legacy, &dir, &local, &[a.to_string()]).unwrap();
        let c2 = &second.converted[0];
        assert_ne!(c2.id, c1.id);
        assert_ne!(*c2.file_key, *c1.file_key);
        for c in [c1, c2] {
            let blob = fs::read(dir.join(format!("{}.bin", c.id))).unwrap();
            assert_eq!(crypto::open_file(&key_of(&c.file_key), &c.id, &blob).unwrap().as_slice(), b"old file");
        }
        assert!(legacy.join(format!("{a}.bin")).exists(), "legacy files are never deleted");
        assert_eq!(names(&dir).len(), 2, "no temp files are left");
        for bad in ["0123456789ABCDEF0123456789ABCDEF", "0123", "../../x"] {
            assert_eq!(convert_legacy(&legacy, &dir, &local, &[bad.to_string()]).err().as_deref(), Some("invalid_id"));
        }
        let _ = (fs::remove_dir_all(&legacy), fs::remove_dir_all(&dir));
    }

    #[test]
    fn legacy_conversion_skips_oversized_files_and_write_failures() {
        let (legacy, dir) = (temp("legacy-big"), temp("legacy-big-new"));
        let local = [7u8; 32];
        let (big, ok) = ("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccccccccccccc");
        // Its wire form would exceed the upload cap: refused before it is read.
        fs::File::create(legacy.join(format!("{big}.bin"))).unwrap().set_len(MAX_WIRE + 1).unwrap();
        fs::write(legacy.join(format!("{ok}.bin")), crate::attachments::seal(&local, ok, b"fine").unwrap()).unwrap();
        let out = convert_legacy(&legacy, &dir, &local, &[big.to_string(), ok.to_string()]).unwrap();
        assert_eq!(out.skipped.len(), 1);
        assert_eq!((out.skipped[0].legacy_id.as_str(), out.skipped[0].reason.as_str()), (big, "file_too_large"));
        assert_eq!(out.converted.len(), 1);
        // A store that cannot be written reports every entry instead of aborting the batch.
        let nowhere = dir.join("missing-subdir");
        let out = convert_legacy(&legacy, &nowhere, &local, &[ok.to_string(), ok.to_string()]).unwrap();
        assert!(out.converted.is_empty());
        assert_eq!(out.skipped.len(), 1);
        assert!(out.skipped[0].reason.starts_with("write_failed"), "{}", out.skipped[0].reason);
        assert_eq!(
            serde_json::to_value(&out).unwrap()["skipped"][0]["legacyId"],
            ok,
            "camelCase like the other results"
        );
        let _ = (fs::remove_dir_all(&legacy), fs::remove_dir_all(&dir));
    }

    #[test]
    fn new_files_never_replace_an_existing_one() {
        let dir = temp("create-new");
        let path = dir.join(format!("{ID}.bin"));
        fs::write(&path, b"first").unwrap();
        assert_eq!(write_new(&path, b"second").unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&path).unwrap(), b"first");
        assert_eq!(names(&dir), [format!("{ID}.bin")]);
        write_new(&dir.join(format!("{ID2}.bin")), b"other").unwrap();
        assert_eq!(fs::read(dir.join(format!("{ID2}.bin"))).unwrap(), b"other");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn old_temp_files_are_swept() {
        let dir = temp("sweep");
        let old = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
        let age = |name: &str| fs::File::options().write(true).open(dir.join(name)).unwrap().set_modified(old).unwrap();
        for name in ["a.bin.1234abcd.tmp", "b.bin.00000000.tmp", format!("{ID}.bin").as_str()] {
            fs::write(dir.join(name), b"x").unwrap();
        }
        age("a.bin.1234abcd.tmp");
        age(&format!("{ID}.bin"));
        sweep_temp(&dir);
        // Only the stale temp file goes: a fresh one may belong to a running transfer.
        assert_eq!(names(&dir), [format!("{ID}.bin"), "b.bin.00000000.tmp".to_string()]);
        sweep_temp(&dir.join("absent"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_to_the_disk_target_sends_the_bearer() {
        let dir = temp("up-disk");
        let blob = stored(&dir, ID, 1000);
        let mock = Mock::start_full(move |r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/attachments") => {
                let host = r.header("host").unwrap_or_default().to_string();
                Reply::json(200, reserve_answer(&format!("http://{host}/v1/attachments/{ID}/content"), json!({})))
            }
            ("PUT", p) if p == format!("/v1/attachments/{ID}/content") => Reply::json(204, ""),
            ("POST", p) if p == format!("/v1/attachments/{ID}/complete") => Reply::json(200, "{}"),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        assert_eq!(
            mock.paths(),
            ["POST /v1/attachments".to_string(), format!("PUT /v1/attachments/{ID}/content"), format!("POST /v1/attachments/{ID}/complete")]
        );
        let s = seen(&mock);
        let reserve: Value = serde_json::from_str(&s[0].body).unwrap();
        assert_eq!(reserve, json!({ "id": ID, "size": blob.len() }));
        assert_eq!(s[1].bytes, blob, "the raw wire bytes, not base64");
        assert_eq!(s[1].bearer.as_deref(), Some("at1"));
        assert_eq!(s[1].header("content-type"), Some("application/octet-stream"));
        assert_eq!(s[1].header("content-length"), Some(blob.len().to_string().as_str()));
        assert!(s.iter().all(|x| x.bearer.as_deref() == Some("at1")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_to_a_foreign_target_never_sends_the_keyra_token() {
        let dir = temp("up-blob");
        let blob = stored(&dir, ID, 300);
        let store = Mock::start_full(|r| match r.method.as_str() {
            "PUT" => Reply::json(200, r#"{"url":"x"}"#),
            _ => Reply::json(405, ""),
        });
        let target = format!("{}/api/blob/?pathname=u%2F{ID}", store.base);
        let headers = json!({
            "authorization": "Bearer blob-token",
            "x-api-version": "11",
            "x-content-length": "340",
            "transfer-encoding": "evil",
            "connection": "evil",
            "keep-alive": "evil",
            "upgrade": "evil",
            "te": "evil",
            "trailer": "evil",
            "proxy-authorization": "evil",
            "proxy-connection": "evil",
        });
        let answer = reserve_answer(&target, headers);
        let mock = Mock::start_full(move |r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/attachments") => Reply::json(200, answer.clone()),
            ("POST", _) => Reply::json(200, "{}"),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        assert_eq!(mock.paths(), ["POST /v1/attachments".to_string(), format!("POST /v1/attachments/{ID}/complete")]);
        let put = &seen(&store)[0];
        assert_eq!(put.method, "PUT");
        assert_eq!(put.path, format!("/api/blob/?pathname=u%2F{ID}"));
        // Only the storage's own short-lived token, every given header, the raw bytes.
        assert_eq!(put.bearer.as_deref(), Some("blob-token"));
        assert_eq!(put.headers.iter().filter(|(n, _)| n == "authorization").count(), 1);
        assert_eq!(put.header("x-api-version"), Some("11"));
        // Hop-by-hop headers are never passed through.
        assert!(put.headers.iter().all(|(n, v)| v != "evil" && !n.starts_with("proxy-")), "{:?}", put.headers);
        assert_eq!(put.bytes, blob);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_existing_reservation_is_completed() {
        let dir = temp("up-exists");
        stored(&dir, ID, 10);
        let mock = Mock::start(|r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/attachments") => (409, r#"{"error":"attachment_exists"}"#.into()),
            ("POST", _) => (200, "{}".into()),
            _ => (404, r#"{"error":"not_found"}"#.into()),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        assert_eq!(mock.paths(), ["POST /v1/attachments".to_string(), format!("POST /v1/attachments/{ID}/complete")]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unfinished_existing_reservation_is_uploaded_again_once() {
        let dir = temp("up-retry");
        let blob = stored(&dir, ID, 64);
        let (reserves, completes) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (rv, cp) = (reserves.clone(), completes.clone());
        let mock = Mock::start_full(move |r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/attachments") if rv.fetch_add(1, Ordering::SeqCst) == 0 => Reply::json(409, r#"{"error":"attachment_exists"}"#),
            ("POST", "/v1/attachments") => {
                let host = r.header("host").unwrap_or_default().to_string();
                Reply::json(200, reserve_answer(&format!("http://{host}/v1/attachments/{ID}/content"), json!({})))
            }
            ("POST", _) if cp.fetch_add(1, Ordering::SeqCst) == 0 => Reply::json(409, r#"{"error":"upload_incomplete"}"#),
            ("POST", _) => Reply::json(200, "{}"),
            ("DELETE", _) => Reply::json(200, "{}"),
            ("PUT", _) => Reply::json(204, ""),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        let (complete, content) = (format!("POST /v1/attachments/{ID}/complete"), format!("PUT /v1/attachments/{ID}/content"));
        assert_eq!(
            mock.paths(),
            [
                "POST /v1/attachments".to_string(),
                complete.clone(),
                format!("DELETE /v1/attachments/{ID}"),
                "POST /v1/attachments".to_string(),
                content,
                complete
            ]
        );
        assert_eq!(seen(&mock)[4].bytes, blob);

        // A fresh reservation whose complete says incomplete is uploaded once more, then given up.
        let puts = Arc::new(AtomicUsize::new(0));
        let p = puts.clone();
        let mock = Mock::start_full(move |r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/attachments") => {
                let host = r.header("host").unwrap_or_default().to_string();
                Reply::json(200, reserve_answer(&format!("http://{host}/v1/attachments/{ID}/content"), json!({})))
            }
            ("PUT", _) => {
                p.fetch_add(1, Ordering::SeqCst);
                Reply::json(204, "")
            }
            _ => Reply::json(409, r#"{"error":"upload_incomplete"}"#),
        });
        let err = run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap_err();
        assert_eq!(err, "api:upload_incomplete");
        assert_eq!(puts.load(Ordering::SeqCst), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_401_on_the_api_upload_refreshes_once() {
        let dir = temp("up-401");
        let blob = stored(&dir, ID, 128);
        let mock = Mock::start_full(move |r| match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/v1/auth/refresh") => {
                Reply::json(200, r#"{"accessToken":"at2","refreshToken":"rt2","expiresIn":900,"sessionId":"s"}"#)
            }
            ("POST", "/v1/attachments") => {
                let host = r.header("host").unwrap_or_default().to_string();
                Reply::json(200, reserve_answer(&format!("http://{host}/v1/attachments/{ID}/content"), json!({})))
            }
            ("PUT", _) if r.bearer.as_deref() == Some("at2") => Reply::json(204, ""),
            ("PUT", _) => Reply::json(401, r#"{"error":"unauthorized"}"#),
            ("POST", _) => Reply::json(200, "{}"),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(upload(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        let content = format!("PUT /v1/attachments/{ID}/content");
        assert_eq!(
            mock.paths(),
            [
                "POST /v1/attachments".to_string(),
                content.clone(),
                "POST /v1/auth/refresh".to_string(),
                content,
                format!("POST /v1/attachments/{ID}/complete")
            ]
        );
        assert_eq!(seen(&mock)[3].bytes, blob, "the retried body is complete");
        assert_eq!(tokens.refresh_value().as_deref(), Some("rt2"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_of_a_missing_file_sends_nothing() {
        let dir = temp("up-missing");
        let mock = Mock::start(|_| (200, "{}".into()));
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        let c = client(&mock.base, &tokens, &lock);
        assert_eq!(run(upload(&c, &dir, ID)).err().as_deref(), Some("attachment_missing"));
        assert_eq!(run(upload(&c, &dir, "x")).err().as_deref(), Some("invalid_id"));
        assert!(mock.paths().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn download_follows_the_redirect_without_the_token() {
        let dir = temp("down");
        let blob = crypto::seal_file(&[2u8; 32], ID, b"remote file").unwrap();
        let body = blob.clone();
        let store = Mock::start_full(move |_| Reply::bytes(200, body.clone()));
        let location = format!("{}/v1/attachments/{ID}/content?u=x&exp=1&sig=abc", store.base);
        let mock = Mock::start_full(move |r| match r.path.as_str() {
            p if p == format!("/v1/attachments/{ID}") => Reply::redirect(&location),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        // An older local copy is replaced.
        fs::write(dir.join(format!("{ID}.bin")), b"stale").unwrap();
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        run(download(&client(&mock.base, &tokens, &lock), &dir, ID)).unwrap();
        assert_eq!(fs::read(dir.join(format!("{ID}.bin"))).unwrap(), blob);
        assert_eq!(names(&dir), [format!("{ID}.bin")]);
        assert_eq!(seen(&mock)[0].bearer.as_deref(), Some("at1"));
        let got = &seen(&store)[0];
        assert_eq!(got.path, format!("/v1/attachments/{ID}/content?u=x&exp=1&sig=abc"));
        assert!(got.header("authorization").is_none(), "the redirect target never gets the token");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_downloads_leave_nothing_behind() {
        let dir = temp("down-bad");
        let store = Mock::start_full(|r| match r.path.as_str() {
            "/short" => Reply::bytes(200, vec![1u8; 39]),
            "/denied" => Reply::json(403, r#"{"error":"invalid_signature"}"#),
            _ => Reply::redirect("http://127.0.0.1:9/again"),
        });
        let sb = store.base.clone();
        let mock = Mock::start_full(move |r| {
            let to = |s: &str| Reply::redirect(s);
            match r.path.rsplit('/').next().unwrap_or_default() {
                "0f8fad5b-d9cb-469f-a165-70867728950e" => to(&format!("{sb}/short")),
                "7c9e6679-7425-40de-944b-e07fc1f90ae7" => to(&format!("{sb}/denied")),
                "16fd2706-8baf-433b-82eb-8c7fada847da" => to("http://example.com/blob"),
                "6ba7b810-9dad-41d1-80b4-00c04fd430c8" => to("/relative/path"),
                "6ba7b811-9dad-41d1-80b4-00c04fd430c8" => to("ftp://127.0.0.1/x"),
                "6ba7b812-9dad-41d1-80b4-00c04fd430c8" => to(&format!("{sb}/loop")),
                "6ba7b813-9dad-41d1-80b4-00c04fd430c8" => Reply::json(200, "{}"),
                _ => Reply::json(404, r#"{"error":"not_found"}"#),
            }
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        let c = client(&mock.base, &tokens, &lock);
        let err = |id: &str| run(download(&c, &dir, id)).unwrap_err();
        assert_eq!(err(ID), "attachment_corrupt");
        assert_eq!(err(ID2), "api:invalid_signature");
        assert_eq!(err("16fd2706-8baf-433b-82eb-8c7fada847da"), "api:invalid_response", "plain http off loopback");
        assert_eq!(err("6ba7b810-9dad-41d1-80b4-00c04fd430c8"), "api:invalid_response", "relative location");
        assert_eq!(err("6ba7b811-9dad-41d1-80b4-00c04fd430c8"), "api:invalid_response");
        assert_eq!(err("6ba7b812-9dad-41d1-80b4-00c04fd430c8"), "api:http_302", "no second redirect");
        assert_eq!(err("6ba7b813-9dad-41d1-80b4-00c04fd430c8"), "api:invalid_response", "no redirect at all");
        assert_eq!(err("6ba7b814-9dad-41d1-80b4-00c04fd430c8"), "api:not_found");
        assert_eq!(err("nope"), "invalid_id");
        assert!(names(&dir).is_empty(), "{:?}", names(&dir));
        // The store only ever saw requests without the Keyra token.
        assert!(seen(&store).iter().all(|s| s.header("authorization").is_none()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_fetches_what_is_missing_and_reports_the_rest() {
        let dir = temp("export");
        stored(&dir, ID, 5);
        let body = crypto::seal_file(&[2u8; 32], ID2, b"fetched").unwrap();
        let store = Mock::start_full(move |_| Reply::bytes(200, body.clone()));
        let sb = store.base.clone();
        let mock = Mock::start_full(move |r| match r.path.rsplit('/').next().unwrap_or_default() {
            "7c9e6679-7425-40de-944b-e07fc1f90ae7" => Reply::redirect(&format!("{sb}/b")),
            _ => Reply::json(404, r#"{"error":"not_found"}"#),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        let gone = "16fd2706-8baf-433b-82eb-8c7fada847da".to_string();
        let ids = vec![ID.to_string(), ID2.to_string(), gone.clone(), "bad".to_string(), ID2.to_string()];
        let missing = run(fetch_missing(&client(&mock.base, &tokens, &lock), &dir, &ids));
        assert_eq!(missing, [gone, "bad".to_string()]);
        assert!(dir.join(format!("{ID2}.bin")).exists());
        // The local file was not requested; the downloadable one once.
        assert_eq!(mock.paths(), [format!("GET /v1/attachments/{ID2}"), "GET /v1/attachments/16fd2706-8baf-433b-82eb-8c7fada847da".to_string()]);

        // Offline: nothing more is tried after the first network failure.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let c = client(&format!("http://127.0.0.1:{port}"), &tokens, &lock);
        let ids = vec!["6ba7b810-9dad-41d1-80b4-00c04fd430c8".to_string(), "6ba7b811-9dad-41d1-80b4-00c04fd430c8".to_string()];
        assert_eq!(run(fetch_missing(&c, &dir, &ids)), ids);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_delete_ignores_404_and_list_parses() {
        let mock = Mock::start(|r| match (r.method.as_str(), r.path.as_str()) {
            ("DELETE", p) if p.ends_with(ID) => (200, "{}".into()),
            ("DELETE", _) => (404, r#"{"error":"not_found"}"#.into()),
            ("GET", "/v1/attachments") => (
                200,
                json!([{ "id": ID, "size": 57, "status": "complete", "createdAt": "2026-12-01T10:00:00.000Z" }]).to_string(),
            ),
            _ => (500, "".into()),
        });
        let (tokens, lock) = (MemTokens::new("at1", Duration::from_secs(800), "rt1"), tokio::sync::Mutex::new(()));
        let c = client(&mock.base, &tokens, &lock);
        run(delete_remote(&c, ID)).unwrap();
        run(delete_remote(&c, ID2)).unwrap();
        assert_eq!(run(delete_remote(&c, "x")).err().as_deref(), Some("invalid_id"));
        let listed = run(list(&c)).unwrap();
        assert_eq!(
            serde_json::to_value(&listed).unwrap(),
            json!([{ "id": ID, "size": 57, "status": "complete", "createdAt": "2026-12-01T10:00:00.000Z" }])
        );
        let dir = temp("rm");
        stored(&dir, ID, 3);
        remove_local(&dir, ID).unwrap();
        remove_local(&dir, ID).unwrap();
        assert!(names(&dir).is_empty());
        assert_eq!(remove_local(&dir, "..").err().as_deref(), Some("invalid_id"));
        let _ = fs::remove_dir_all(&dir);
    }
}
