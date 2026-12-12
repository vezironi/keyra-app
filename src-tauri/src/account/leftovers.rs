//! Files earlier flows left in the data dir, shown in Settings -> Account so the user can
//! remove them: `vault-left-<stamp>[-n].keyra` (a local vault kept aside when joining an
//! account, `vault_keep_aside`) and `account-replaced-<stamp>.keyra` (another account's
//! file set aside at sign-in, with its `attachments-account-replaced-<stamp>` store).
//! Deletion accepts exactly those names in the data dir; nothing else can be reached.
//! Also the account backups `account_backup_auto` writes and prunes.

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, State};

use super::cache;
use super::commands::{authed, AccountNet, SessionTokens};
use crate::vault::{self, VaultState};

const VAULT_LEFT: &str = "vault-left-";
const ACCOUNT_REPLACED: &str = "account-replaced-";
const BACKUP_PREFIX: &str = "keyra-account-";
const EXT: &str = ".keyra";

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Leftover {
    name: String,
    /// `vaultLeft` or `accountReplaced`.
    kind: &'static str,
    size: u64,
    modified_ms: Option<u64>,
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// `vaultLeft` for `vault-left-<digits>[-<digits>].keyra`, `accountReplaced` for
/// `account-replaced-<digits>.keyra`, else `None`. A bare file name only.
pub(crate) fn leftover_kind(name: &str) -> Option<&'static str> {
    let stem = name.strip_suffix(EXT)?;
    if let Some(rest) = stem.strip_prefix(VAULT_LEFT) {
        let ok = match rest.split_once('-') {
            Some((stamp, n)) => digits(stamp) && digits(n),
            None => digits(rest),
        };
        return ok.then_some("vaultLeft");
    }
    stem.strip_prefix(ACCOUNT_REPLACED).filter(|s| digits(s)).map(|_| "accountReplaced")
}

fn modified_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
}

/// The leftover files in `dir` (regular files only).
pub(crate) fn list(dir: &Path) -> Vec<Leftover> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let kind = leftover_kind(&name)?;
            let meta = fs::symlink_metadata(e.path()).ok().filter(|m| m.is_file())?;
            Some(Leftover { name, kind, size: meta.len(), modified_ms: modified_ms(&meta) })
        })
        .collect()
}

/// Deletes the leftover `name` in `dir` (`invalid_request` for any other name). For an
/// `account-replaced-<stamp>.keyra` its attachment store `attachments-account-replaced-<stamp>`
/// goes too: without the file nothing can open those attachments. A missing file is fine.
pub(crate) fn delete(dir: &Path, name: &str) -> Result<(), String> {
    let kind = leftover_kind(name).ok_or_else(|| "invalid_request".to_string())?;
    let path = dir.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_file() => return Err("invalid_request".into()),
        Ok(_) => fs::remove_file(&path).map_err(|e| format!("delete_failed:{e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("delete_failed:{e}")),
    }
    if kind == "accountReplaced" {
        let stamp = &name[ACCOUNT_REPLACED.len()..name.len() - EXT.len()];
        let store = dir.join(format!("{}-replaced-{stamp}", cache::ATTACHMENT_DIR));
        if fs::symlink_metadata(&store).is_ok_and(|m| m.is_dir()) {
            fs::remove_dir_all(&store).map_err(|e| format!("delete_failed:{e}"))?;
        }
    }
    Ok(())
}

// ---- account auto-backup ---------------------------------------------------------

/// `keyra-account-<yyyy-mm-dd-HHMMSS>.keyra` for `secs` since the epoch, in UTC (so the
/// names sort chronologically whatever the time zone).
pub(crate) fn backup_name(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{BACKUP_PREFIX}{year:04}-{month:02}-{day:02}-{:02}{:02}{:02}{EXT}", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Exactly `keyra-account-dddd-dd-dd-dddddd.keyra`.
pub(crate) fn is_backup_name(name: &str) -> bool {
    let Some(stamp) = name.strip_prefix(BACKUP_PREFIX).and_then(|s| s.strip_suffix(EXT)) else { return false };
    let parts: Vec<&str> = stamp.split('-').collect();
    parts.len() == 4 && [4, 2, 2, 6].iter().zip(&parts).all(|(n, p)| p.len() == *n && digits(p))
}

/// Removes the oldest account backups in `dir` beyond the newest `keep` (at least one);
/// only files named by [`backup_name`] are touched.
pub(crate) fn prune_backups(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut copies: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_backup_name(n))
        .collect();
    copies.sort();
    let excess = copies.len().saturating_sub(keep.max(1));
    for old in &copies[..excess] {
        let _ = fs::remove_file(dir.join(old));
    }
}

// ---- commands ----------------------------------------------------------------

/// The leftover files in the data dir. Account session required.
#[tauri::command]
pub fn account_leftovers(app: AppHandle, state: State<VaultState>) -> Result<Vec<Leftover>, String> {
    cache::server(&state)?;
    Ok(list(&vault::data_dir(&app)?))
}

/// Deletes one leftover file by name (see [`delete`]). Account session required.
#[tauri::command]
pub fn account_leftover_delete(app: AppHandle, state: State<VaultState>, name: String) -> Result<(), String> {
    cache::server(&state)?;
    delete(&vault::data_dir(&app)?, &name)
}

/// Automatic account backup: writes `keyra-account-<utc stamp>.keyra` into `dir` (an
/// account backup `vault_import` opens with the master password, like `account_export`),
/// fetching the referenced attachments (`ids`) that are not on this device first, then
/// keeps only the newest `keep` such files. Returns the path and the ids that could not be
/// fetched.
#[tauri::command]
pub async fn account_backup_auto(
    app: AppHandle,
    state: State<'_, VaultState>,
    net: State<'_, AccountNet>,
    dir: String,
    keep: usize,
    ids: Vec<String>,
) -> Result<BackupResult, String> {
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_dir() {
        return Err("backup_dir_missing".into());
    }
    let missing = {
        let tokens = SessionTokens { app: &app, state: &state };
        let client = authed(&state, &net, &tokens)?;
        super::files::fetch_missing(&client, &super::files::store_dir(&app)?, &ids).await
    };
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let target = dir.join(backup_name(secs));
    cache::export(&app, &state, &target)?;
    prune_backups(&dir, keep);
    Ok(BackupResult { path: target.to_string_lossy().into_owned(), missing })
}

#[derive(Serialize, Debug)]
pub struct BackupResult {
    path: String,
    /// Referenced attachments neither on this device nor downloadable (not in the backup).
    missing: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::OsRng, RngCore};
    use std::fs;
    use std::path::PathBuf;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("keyra-leftovers-{name}-{}-{}", std::process::id(), OsRng.next_u32()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_the_two_leftover_patterns_are_recognised() {
        for ok in ["vault-left-1765500000.keyra", "vault-left-1765500000-2.keyra", "account-replaced-1765500000.keyra"] {
            assert!(leftover_kind(ok).is_some(), "{ok}");
        }
        for bad in [
            "vault.keyra",
            "account.keyra",
            "vault-left-.keyra",
            "vault-left-12a.keyra",
            "vault-left-1-2-3.keyra",
            "vault-left-1.keyra.tmp",
            "account-replaced-1-2.keyra",
            "../vault-left-1.keyra",
            "sub/vault-left-1.keyra",
            "sub\\vault-left-1.keyra",
            "vault-left-1.KEYRA",
            "keyra-account-2026-12-12-101010.keyra",
        ] {
            assert!(leftover_kind(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn lists_leftovers_and_nothing_else() {
        let dir = temp("list");
        fs::write(dir.join("vault.keyra"), "v").unwrap();
        fs::write(dir.join("account.keyra"), "a").unwrap();
        fs::write(dir.join("vault-left-5.keyra"), "left").unwrap();
        fs::write(dir.join("account-replaced-7.keyra"), "replaced!").unwrap();
        fs::write(dir.join("notes.txt"), "x").unwrap();
        fs::create_dir_all(dir.join("vault-left-9.keyra")).unwrap();
        let mut got = list(&dir);
        got.sort_by(|a, b| a.name.cmp(&b.name));
        let names: Vec<_> = got.iter().map(|l| (l.name.as_str(), l.kind, l.size)).collect();
        assert_eq!(names, vec![("account-replaced-7.keyra", "accountReplaced", 9), ("vault-left-5.keyra", "vaultLeft", 4)]);
        assert!(got.iter().all(|l| l.modified_ms.is_some()));
    }

    #[test]
    fn deletes_only_a_matching_file_and_the_replaced_attachment_store() {
        let dir = temp("delete");
        fs::write(dir.join("vault.keyra"), "v").unwrap();
        fs::write(dir.join("vault-left-5.keyra"), "left").unwrap();
        fs::write(dir.join("account-replaced-7.keyra"), "r").unwrap();
        fs::create_dir_all(dir.join("attachments-account-replaced-7")).unwrap();
        fs::write(dir.join("attachments-account-replaced-7").join("x.bin"), "x").unwrap();
        fs::create_dir_all(dir.join("attachments-account")).unwrap();

        for bad in ["vault.keyra", "../vault.keyra", "attachments-account", "account.keyra"] {
            assert_eq!(delete(&dir, bad).unwrap_err(), "invalid_request", "{bad}");
        }
        assert!(dir.join("vault.keyra").exists());

        delete(&dir, "vault-left-5.keyra").unwrap();
        assert!(!dir.join("vault-left-5.keyra").exists());
        delete(&dir, "account-replaced-7.keyra").unwrap();
        assert!(!dir.join("account-replaced-7.keyra").exists());
        assert!(!dir.join("attachments-account-replaced-7").exists());
        assert!(dir.join("attachments-account").exists());
        // Already gone: fine.
        delete(&dir, "vault-left-5.keyra").unwrap();
    }

    #[test]
    fn backup_names_are_dated_utc() {
        // 2026-12-12T05:58:09Z
        assert_eq!(backup_name(1_797_055_089), "keyra-account-2026-12-12-055809.keyra");
        assert_eq!(backup_name(0), "keyra-account-1970-01-01-000000.keyra");
        // Leap day.
        assert_eq!(backup_name(1_709_164_800), "keyra-account-2024-02-29-000000.keyra");
        assert!(is_backup_name(&backup_name(1_797_055_089)));
        for bad in ["keyra-account-2026-12-12.keyra", "keyra-auto-account-1.keyra", "keyra-account-2026-12-12-055809.keyra.tmp", "keyra-account-2026-1a-12-055809.keyra"] {
            assert!(!is_backup_name(bad), "{bad}");
        }
    }

    #[test]
    fn prune_keeps_the_newest_backups_and_ignores_other_files() {
        let dir = temp("prune");
        for s in ["2026-12-01-000000", "2026-12-03-000000", "2026-12-02-000000", "2026-12-04-120000"] {
            fs::write(dir.join(format!("keyra-account-{s}.keyra")), s).unwrap();
        }
        fs::write(dir.join("keyra-auto-20261201-000000.keyra"), "local").unwrap();
        fs::write(dir.join("keyra-auto-account-1.keyra"), "old slot").unwrap();
        fs::write(dir.join("my-file.keyra"), "mine").unwrap();
        prune_backups(&dir, 2);
        let mut names: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(
            names,
            vec!["keyra-account-2026-12-03-000000.keyra", "keyra-account-2026-12-04-120000.keyra", "keyra-auto-20261201-000000.keyra", "keyra-auto-account-1.keyra", "my-file.keyra"]
        );
        // keep 0 still keeps one.
        prune_backups(&dir, 0);
        assert!(dir.join("keyra-account-2026-12-04-120000.keyra").exists());
        assert!(!dir.join("keyra-account-2026-12-03-000000.keyra").exists());
    }
}
