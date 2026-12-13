//! Account fixtures shared with the iOS client (keyra-ios), built and opened with the real
//! `cache.rs` code.
//!
//! - `tests/fixtures/ios/`: `account.keyra` (with a refresh token) and `account-export.keyra`
//!   (a backup with one account attachment), both sealing `account-cache.json`, a cache that
//!   the real TypeScript `serializeCache(parseCache(..))` wrote. Written when missing, or every
//!   run with `KEYRA_WRITE_IOS_FIXTURES=1`; otherwise the committed files are only checked.
//! - `tests/fixtures/from-ios/account/`: `account.keyra` and `account-export.keyra` the iOS
//!   client wrote from the same cache; both must open here.
//!
//! Lives inside `account::cache` (test-only) because the file logic is private to it.

use super::*;
use rand::{rngs::OsRng, RngCore};
use serde_json::Value;

/// NFC; the iOS test types it in NFD, so both sides must normalise before Argon2id.
const PASSWORD: &str = "Güzel şifre 1";
const SERVER: &str = "https://api.keyra.app";
const EMAIL: &str = "fixture@keyra.app";
const DESKTOP_DEVICE: &str = "Desktop fixture";
const DESKTOP_REFRESH: &str = "rt-desktop-fixture-1";
const IOS_DEVICE: &str = "iPhone fixture";
const IOS_REFRESH: &str = "rt-ios-fixture-1";
/// The account attachment referenced by the first item of `account-cache.json`.
const ATTACHMENT_ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const FILE_KEY: [u8; 32] = [7u8; 32];
const DESKTOP_ATTACHMENT: &[u8] = b"hello from keyra desktop\n";
const IOS_ATTACHMENT: &[u8] = b"hello from keyra ios\n";
const KDF: Kdf = Kdf { m: 65536, t: 3, p: 1 };

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

fn cache_text() -> String {
    fs::read_to_string(fixtures().join("ios").join("account-cache.json")).unwrap()
}

fn write_desktop_fixtures(dir: &Path) {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let mut vk = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(vk.as_mut());
    let master = crypto::master_key(PASSWORD, &salt, KDF).unwrap();
    let wrapped = crypto::seal(&crypto::wrap_key(master.as_ref()), vk.as_ref(), crypto::VAULT_KEY_AAD).unwrap();
    let file = build_with_device(SERVER, EMAIL, DESKTOP_DEVICE, KDF, &salt, wrapped, &vk, &cache_text(), Some(DESKTOP_REFRESH)).unwrap();
    vault::write_json_atomic(&dir.join(FILE_NAME), &file).unwrap();

    // As `export` writes it: no refresh token, the attachment store as base64.
    let sealed = crypto::seal_file(&FILE_KEY, ATTACHMENT_ID, DESKTOP_ATTACHMENT).unwrap();
    let atts = BTreeMap::from([(ATTACHMENT_ID.to_string(), B64.encode(sealed))]);
    vault::write_json_atomic(&dir.join("account-export.keyra"), &backup_of(file, atts)).unwrap();
}

/// Opens an account file as `account_unlock` does and checks its sealed metadata and token.
fn check_account(path: &Path, device: &str, refresh: &str) -> Value {
    let name = path.display();
    let raw = fs::read_to_string(path).unwrap_or_else(|e| panic!("{name}: {e}"));
    let json: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(json["version"], 2, "{name}");
    assert!(json.get("attachments").is_none(), "{name}: only backups carry attachments");
    let file = parse(&raw).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(file.kdf, KDF, "{name}");
    assert_eq!(unwrap_vault_key(&file, "Güzel şifre 2").err().as_deref(), Some("wrong_password"), "{name}");
    let vk = unwrap_vault_key(&file, PASSWORD).unwrap_or_else(|e| panic!("{name}: {e}"));
    let key = cache_key(&vk);
    let meta = open_meta(&file, &key).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!((meta.server.as_str(), meta.email.as_str(), meta.device.as_deref()), (SERVER, EMAIL, Some(device)), "{name}");
    assert_eq!(read_refresh_blob(&file, &key).unwrap().as_deref().map(String::as_str), Some(refresh), "{name}");
    let cache = open_cache(&file, &key).unwrap_or_else(|e| panic!("{name}: {e}"));
    serde_json::from_str(&cache).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// Opens a backup as `account_import` does: no refresh token, one attachment with `content`
/// that opens with the `fileKey` its item holds. Returns the cache JSON.
fn check_export(path: &Path, content: &[u8]) -> Value {
    let name = path.display();
    let raw = fs::read_to_string(path).unwrap_or_else(|e| panic!("{name}: {e}"));
    let json: Value = serde_json::from_str(&raw).unwrap();
    assert!(json["refresh"].is_null(), "{name}: a backup must not carry the refresh token");
    assert_eq!(open_backup(&raw, "Güzel şifre 2").err().as_deref(), Some("wrong_password"), "{name}");
    let (cache, atts) = open_backup(&raw, PASSWORD).unwrap_or_else(|e| panic!("{name}: {e}"));
    let cache: Value = serde_json::from_str(&cache).unwrap();
    assert_eq!(atts.keys().collect::<Vec<_>>(), [ATTACHMENT_ID], "{name}");
    let att = cache["data"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|i| i["attachments"].as_array().into_iter().flatten())
        .find(|a| a["id"] == ATTACHMENT_ID)
        .unwrap_or_else(|| panic!("{name}: attachment not referenced"));
    let key: [u8; 32] = B64.decode(att["fileKey"].as_str().unwrap()).unwrap().try_into().unwrap();
    let blob = B64.decode(&atts[ATTACHMENT_ID]).unwrap();
    assert_eq!(crypto::open_file(&key, ATTACHMENT_ID, &blob).unwrap().as_slice(), content, "{name}");
    cache
}

#[test]
fn desktop_account_fixtures_for_ios() {
    let dir = fixtures().join("ios");
    let missing = !dir.join(FILE_NAME).exists() || !dir.join("account-export.keyra").exists();
    if std::env::var_os("KEYRA_WRITE_IOS_FIXTURES").is_some() || missing {
        write_desktop_fixtures(&dir);
    }
    let text = cache_text();
    // The file seals the TypeScript-written text byte for byte.
    let raw = fs::read_to_string(dir.join(FILE_NAME)).unwrap();
    let file = parse(&raw).unwrap();
    let vk = unwrap_vault_key(&file, PASSWORD).unwrap();
    assert_eq!(open_cache(&file, &cache_key(&vk)).unwrap().as_str(), text);

    let expected: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(check_account(&dir.join(FILE_NAME), DESKTOP_DEVICE, DESKTOP_REFRESH), expected);
    assert_eq!(check_export(&dir.join("account-export.keyra"), DESKTOP_ATTACHMENT), expected);
}

#[test]
fn opens_account_files_written_by_ios() {
    let dir = fixtures().join("from-ios").join("account");
    if !dir.exists() {
        return;
    }
    // iOS parsed `account-cache.json`, serialised it again and sealed it: nothing may change.
    let expected: Value = serde_json::from_str(&cache_text()).unwrap();
    assert_eq!(check_account(&dir.join(FILE_NAME), IOS_DEVICE, IOS_REFRESH), expected);
    let export = check_export(&dir.join("account-export.keyra"), IOS_ATTACHMENT);
    // The export carries the iOS attachment under the same id, with its own file key.
    let mut without_keys = export.clone();
    let mut expected_without_keys = expected.clone();
    for v in [&mut without_keys, &mut expected_without_keys] {
        v["data"]["items"][0]["attachments"][0]["fileKey"] = Value::Null;
        v["data"]["items"][0]["attachments"][0]["size"] = Value::Null;
    }
    assert_eq!(without_keys, expected_without_keys);
}
