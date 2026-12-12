//! Record sealing for sync (PROTOCOL.md section 5): batches of records sealed and
//! opened under the account vault key with AAD `keyra-rec-v1|<type>|<id>`.
//!
//! Batches hold at most [`MAX_BATCH`] records (`batch_too_large`). Every id must be a
//! lowercase hyphenated UUID (`invalid_id`) and every kind one of the five record
//! types (`invalid_kind`); either refuses the whole batch. A record that does not
//! open is reported as `{ "error": "decrypt_failed" }` in its slot, the rest still open.

use serde::{Deserialize, Serialize};
use tauri::State;
use zeroize::Zeroizing;

use super::cache;
use super::crypto::{self, EncBlob};
use crate::vault::VaultState;

pub(crate) const MAX_BATCH: usize = 1000;
pub(crate) const KINDS: [&str; 5] = ["item", "folder", "collection", "subscription", "prefs"];

#[derive(Deserialize)]
pub struct SealIn {
    kind: String,
    id: String,
    /// The record's plaintext JSON.
    plain: Zeroizing<String>,
}

#[derive(Deserialize)]
pub struct OpenIn {
    kind: String,
    id: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(untagged)]
pub enum Opened {
    Plain { plain: Zeroizing<String> },
    Error { error: String },
}

/// The batch rules shared by sealing and opening (see the module docs).
fn check<'r>(len: usize, refs: impl Iterator<Item = (&'r str, &'r str)>) -> Result<(), String> {
    if len > MAX_BATCH {
        return Err("batch_too_large".into());
    }
    for (kind, id) in refs {
        if !KINDS.contains(&kind) {
            return Err("invalid_kind".into());
        }
        if !crypto::is_uuid(id) {
            return Err("invalid_id".into());
        }
    }
    Ok(())
}

pub(crate) fn seal_records(vault_key: &[u8; 32], records: &[SealIn]) -> Result<Vec<EncBlob>, String> {
    check(records.len(), records.iter().map(|r| (r.kind.as_str(), r.id.as_str())))?;
    records.iter().map(|r| crypto::seal(vault_key, r.plain.as_bytes(), &crypto::record_aad(&r.kind, &r.id))).collect()
}

fn open_one(vault_key: &[u8; 32], r: &OpenIn) -> Result<Zeroizing<String>, String> {
    let blob = EncBlob { nonce: r.nonce.clone(), ciphertext: r.ciphertext.clone() };
    let mut raw = crypto::open(vault_key, &blob, &crypto::record_aad(&r.kind, &r.id))?;
    // Moved out (not copied) so the only plaintext copy stays zeroizing.
    String::from_utf8(std::mem::take(&mut *raw)).map(Zeroizing::new).map_err(|e| {
        drop(Zeroizing::new(e.into_bytes()));
        "decrypt_failed".to_string()
    })
}

pub(crate) fn open_records(vault_key: &[u8; 32], records: &[OpenIn]) -> Result<Vec<Opened>, String> {
    check(records.len(), records.iter().map(|r| (r.kind.as_str(), r.id.as_str())))?;
    Ok(records
        .iter()
        .map(|r| match open_one(vault_key, r) {
            Ok(plain) => Opened::Plain { plain },
            Err(_) => Opened::Error { error: "decrypt_failed".into() },
        })
        .collect())
}

/// Seals records for a push: `[{ kind, id, plain }]` -> `[{ nonce, ciphertext }]`, in order.
#[tauri::command]
pub async fn account_seal_records(state: State<'_, VaultState>, records: Vec<SealIn>) -> Result<Vec<EncBlob>, String> {
    let key = cache::vault_key(&state)?;
    seal_records(&key, &records)
}

/// Opens pulled records: `[{ kind, id, nonce, ciphertext }]` -> `[{ plain } | { error }]`, in order.
#[tauri::command]
pub async fn account_open_records(state: State<'_, VaultState>, records: Vec<OpenIn>) -> Result<Vec<Opened>, String> {
    let key = cache::vault_key(&state)?;
    open_records(&key, &records)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VK: [u8; 32] = [9u8; 32];
    const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const B: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

    fn seal_in(kind: &str, id: &str, plain: &str) -> SealIn {
        serde_json::from_value(json!({ "kind": kind, "id": id, "plain": plain })).unwrap()
    }

    fn open_in(kind: &str, id: &str, blob: &EncBlob) -> OpenIn {
        serde_json::from_value(json!({ "kind": kind, "id": id, "nonce": blob.nonce, "ciphertext": blob.ciphertext })).unwrap()
    }

    fn plain(text: &str) -> Opened {
        Opened::Plain { plain: Zeroizing::new(text.to_string()) }
    }

    #[test]
    fn records_round_trip_in_order() {
        let sealed = seal_records(&VK, &[seal_in("item", A, r#"{"title":"a"}"#), seal_in("prefs", B, "{}")]).unwrap();
        assert_eq!(sealed.len(), 2);
        // The wire format of PROTOCOL.md: the vault key and the record AAD.
        let raw = crypto::open(&VK, &sealed[0], &crypto::record_aad("item", A)).unwrap();
        assert_eq!(raw.as_slice(), br#"{"title":"a"}"#);
        let opened = open_records(&VK, &[open_in("item", A, &sealed[0]), open_in("prefs", B, &sealed[1])]).unwrap();
        assert_eq!(opened, [plain(r#"{"title":"a"}"#), plain("{}")]);
        assert_eq!(serde_json::to_value(&opened[1]).unwrap(), json!({ "plain": "{}" }));
    }

    #[test]
    fn a_swapped_kind_or_id_fails_only_its_own_slot() {
        let sealed = seal_records(&VK, &[seal_in("item", A, "{}"), seal_in("folder", B, "{}")]).unwrap();
        let opened = open_records(
            &VK,
            &[open_in("subscription", A, &sealed[0]), open_in("folder", A, &sealed[1]), open_in("folder", B, &sealed[1])],
        )
        .unwrap();
        let failed = Opened::Error { error: "decrypt_failed".into() };
        assert_eq!(opened[0], failed);
        assert_eq!(opened[1], failed);
        assert_eq!(opened[2], plain("{}"));
        assert_eq!(serde_json::to_value(&opened[0]).unwrap(), json!({ "error": "decrypt_failed" }));
        // Another key, bad base64 and a short nonce fail the same way.
        let bad = EncBlob { nonce: "!!".into(), ciphertext: sealed[0].ciphertext.clone() };
        let short = EncBlob { nonce: "AAAA".into(), ciphertext: sealed[0].ciphertext.clone() };
        let opened = open_records(&[1u8; 32], &[open_in("item", A, &sealed[0])]).unwrap();
        assert_eq!(opened, [Opened::Error { error: "decrypt_failed".into() }]);
        let opened = open_records(&VK, &[open_in("item", A, &bad), open_in("item", A, &short)]).unwrap();
        assert!(opened.iter().all(|o| matches!(o, Opened::Error { .. })));
    }

    #[test]
    fn ids_kinds_and_batch_size_are_validated() {
        let sealed = seal_records(&VK, &[seal_in("item", A, "{}")]).unwrap();
        for bad_id in ["0F8FAD5B-D9CB-469F-A165-70867728950E", "0f8fad5bd9cb469fa16570867728950e", "../x", ""] {
            assert_eq!(seal_records(&VK, &[seal_in("item", bad_id, "{}")]).err().as_deref(), Some("invalid_id"), "{bad_id}");
            assert_eq!(open_records(&VK, &[open_in("item", bad_id, &sealed[0])]).err().as_deref(), Some("invalid_id"));
        }
        for bad_kind in ["Item", "items", "record", ""] {
            assert_eq!(seal_records(&VK, &[seal_in(bad_kind, A, "{}")]).err().as_deref(), Some("invalid_kind"), "{bad_kind}");
            assert_eq!(open_records(&VK, &[open_in(bad_kind, A, &sealed[0])]).err().as_deref(), Some("invalid_kind"));
        }
        // One bad entry refuses the whole batch.
        assert!(seal_records(&VK, &[seal_in("item", A, "{}"), seal_in("item", "x", "{}")]).is_err());
        for kind in KINDS {
            assert!(seal_records(&VK, &[seal_in(kind, A, "{}")]).is_ok());
        }
        let full: Vec<_> = (0..MAX_BATCH).map(|_| seal_in("item", A, "{}")).collect();
        assert_eq!(seal_records(&VK, &full).unwrap().len(), MAX_BATCH);
        let over: Vec<_> = (0..=MAX_BATCH).map(|_| seal_in("item", A, "{}")).collect();
        assert_eq!(seal_records(&VK, &over).err().as_deref(), Some("batch_too_large"));
        let over: Vec<_> = (0..=MAX_BATCH).map(|_| open_in("item", A, &sealed[0])).collect();
        assert_eq!(open_records(&VK, &over).err().as_deref(), Some("batch_too_large"));
        assert!(seal_records(&VK, &[]).unwrap().is_empty());
    }

    #[test]
    fn plaintext_that_is_not_utf8_is_decrypt_failed() {
        let blob = crypto::seal(&VK, &[0xff, 0xfe], &crypto::record_aad("item", A)).unwrap();
        assert_eq!(open_records(&VK, &[open_in("item", A, &blob)]).unwrap(), [Opened::Error { error: "decrypt_failed".into() }]);
    }
}
