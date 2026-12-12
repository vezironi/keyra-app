//! Fixtures shared with the iOS client (keyra-ios), built and opened with the real vault code.
//!
//! - `tests/fixtures/ios/`: `vault.keyra` and `backup.keyra` (one legacy attachment), sealed from
//!   `demo-vault.json` with the password below. Written when missing, or every run with
//!   `KEYRA_WRITE_IOS_FIXTURES=1`; otherwise the committed files are only checked.
//! - `tests/fixtures/from-ios/`: files the iOS client wrote; every `*.keyra` there must open.
//!
//! Lives inside `vault` (test-only) because sealing and opening are private to it.

use super::*;
use serde_json::{json, Value};

const PASSWORD: &str = "correct horse 1";
const ATTACHMENT_ID: &str = "0f8fad5bd9cb469fa16570867728950e";
const DESKTOP_ATTACHMENT: &[u8] = b"hello from keyra desktop\n";
const IOS_ATTACHMENT: &[u8] = b"hello from keyra ios\n";

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

fn demo() -> Value {
    let raw = fs::read_to_string(fixtures().join("ios").join("demo-vault.json")).unwrap();
    serde_json::from_str(&raw).unwrap()
}

/// The demo vault with one legacy attachment on its first item.
fn with_attachment(mut data: Value, id: &str, size: usize) -> Value {
    data["items"][0]["attachments"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": id, "name": "hello.txt", "size": size, "addedAt": "2026-12-12T00:00:00.000Z" }));
    data
}

fn write_desktop_fixtures(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let session = new_session(PASSWORD).unwrap();
    let text = serde_json::to_string(&demo()).unwrap();
    write_file(&dir.join(FILE_NAME), &encrypt(&session, &text).unwrap()).unwrap();

    // A backup as `write_backup` makes it: the vault file plus its sealed attachments.
    let data = with_attachment(demo(), ATTACHMENT_ID, DESKTOP_ATTACHMENT.len());
    let mut backup = encrypt(&session, &serde_json::to_string(&data).unwrap()).unwrap();
    let sealed = crate::attachments::seal(&session.key, ATTACHMENT_ID, DESKTOP_ATTACHMENT).unwrap();
    backup.attachments.insert(ATTACHMENT_ID.into(), B64.encode(sealed));
    write_file(&dir.join("backup.keyra"), &backup).unwrap();
}

/// Opens `path` as `vault_unlock` / `vault_import` would and returns the vault JSON. Every bundled
/// attachment must open with the vault key and be referenced by an item; if `attachment` is given
/// there must be exactly one, with these bytes.
fn open_fixture(path: &Path, attachment: Option<&[u8]>) -> Value {
    let name = path.display();
    let file = read_file(path).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(file.version, 1, "{name}");
    assert!(file.kdf.m_cost >= 8 * file.kdf.p_cost && file.kdf.t_cost >= 1, "{name}");
    assert_eq!(open(&file, "wrong password 1").err().as_deref(), Some("wrong_password"), "{name}");
    let (text, session) = open(&file, PASSWORD).unwrap_or_else(|e| panic!("{name}: {e}"));
    let data: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert!(data["items"].is_array(), "{name}");

    let referenced: Vec<&str> = data["items"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|i| i["attachments"].as_array().into_iter().flatten())
        .filter_map(|a| a["id"].as_str())
        .collect();
    for (id, b64) in &file.attachments {
        let blob = B64.decode(b64).unwrap_or_else(|e| panic!("{name} {id}: {e}"));
        let plain = crate::attachments::unseal(&session.key, id, &blob).unwrap_or_else(|e| panic!("{name} {id}: {e}"));
        assert!(referenced.contains(&id.as_str()), "{name}: {id} not referenced");
        if let Some(expected) = attachment {
            assert_eq!(plain.as_slice(), expected, "{name} {id}");
        }
    }
    if attachment.is_some() {
        assert_eq!(file.attachments.len(), 1, "{name}");
    }
    data
}

#[test]
fn desktop_fixtures_for_ios() {
    let dir = fixtures().join("ios");
    if std::env::var_os("KEYRA_WRITE_IOS_FIXTURES").is_some() || !dir.join(FILE_NAME).exists() || !dir.join("backup.keyra").exists() {
        write_desktop_fixtures(&dir);
    }
    let vault = read_file(&dir.join(FILE_NAME)).unwrap();
    // The iOS client must take the params from the file: the desktop default has 4 lanes.
    assert_eq!((vault.kdf.m_cost, vault.kdf.t_cost, vault.kdf.p_cost), (65536, 3, 4));
    assert_eq!(open_fixture(&dir.join(FILE_NAME), None), demo());
    let backup = open_fixture(&dir.join("backup.keyra"), Some(DESKTOP_ATTACHMENT));
    assert_eq!(backup, with_attachment(demo(), ATTACHMENT_ID, DESKTOP_ATTACHMENT.len()));
}

/// `from-ios/backup-app.keyra`: a backup as the iOS app's Backups screen writes it
/// (`Backups.localBackup`: the stored vault file re-encoded with its sealed attachment files). It
/// must import here with every item and the attachment's bytes.
#[test]
fn opens_ios_app_backup() {
    const IOS_APP_ATTACHMENT_ID: &str = "1f8fad5bd9cb469fa16570867728950e";
    let path = fixtures().join("from-ios").join("backup-app.keyra");
    let data = open_fixture(&path, Some(IOS_ATTACHMENT));
    assert_eq!(data, with_attachment(demo(), IOS_APP_ATTACHMENT_ID, IOS_ATTACHMENT.len()));
    let file = read_file(&path).unwrap();
    assert!(file.attachments.contains_key(IOS_APP_ATTACHMENT_ID));
}

#[test]
fn opens_files_written_by_ios() {
    let dir = fixtures().join("from-ios");
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|e| e == "keyra")).collect();
    paths.sort();
    assert!(!paths.is_empty(), "{} has no .keyra files", dir.display());
    for path in paths {
        let is_backup = path.file_stem().and_then(|s| s.to_str()).is_some_and(|s| s.starts_with("backup"));
        let data = open_fixture(&path, is_backup.then_some(IOS_ATTACHMENT));
        if !is_backup {
            // iOS decoded the demo vault and sealed it again: nothing may be lost or changed.
            assert_eq!(data, demo(), "{}", path.display());
        }
    }
}
