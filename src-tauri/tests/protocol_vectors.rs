use base64::{engine::general_purpose::STANDARD as B64, Engine};
use keyra_app_lib::account::crypto::*;
use serde_json::Value;

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/vectors.json")).unwrap()
}
fn b(v: &Value, k: &str) -> Vec<u8> {
    B64.decode(v[k].as_str().unwrap()).unwrap()
}
fn arr<const N: usize>(v: Vec<u8>) -> [u8; N] {
    v.try_into().unwrap()
}
fn blob(v: &Value) -> EncBlob {
    EncBlob { nonce: v["nonce"].as_str().unwrap().into(), ciphertext: v["ciphertext"].as_str().unwrap().into() }
}
fn kdf(v: &Value) -> Kdf {
    serde_json::from_value(v["kdf"].clone()).unwrap()
}

#[test]
fn master_auth_wrap_and_wrapped_vault_key() {
    let v = vectors();
    let master = master_key(v["password"].as_str().unwrap(), &arr(b(&v, "salt")), kdf(&v)).unwrap();
    assert_eq!(master.as_slice(), b(&v, "master"));
    assert_eq!(auth_key(&*master).as_slice(), b(&v, "authKey"));
    let wrap = wrap_key(&*master);
    assert_eq!(wrap.as_slice(), b(&v, "wrapKey"));
    let vault_key = b(&v, "vaultKey");
    let n: [u8; 24] = arr(B64.decode(v["wrappedVaultKey"]["nonce"].as_str().unwrap()).unwrap());
    let sealed = seal_with_nonce(&wrap, &vault_key, "keyra-vaultkey-v1", &n).unwrap();
    assert_eq!(sealed, blob(&v["wrappedVaultKey"]));
    assert_eq!(open(&wrap, &sealed, "keyra-vaultkey-v1").unwrap().as_slice(), vault_key.as_slice());
}

#[test]
fn recovery_vectors() {
    let v = vectors();
    let code: [u8; 16] = arr(b(&v, "recoveryCodeBytes"));
    assert_eq!(format_recovery_code(&code), v["recoveryCode"].as_str().unwrap());
    assert_eq!(*parse_recovery_code(v["recoveryCode"].as_str().unwrap()).unwrap(), code);
    assert_eq!(recovery_auth_key(&code).as_slice(), b(&v, "recoveryAuthKey"));
    let wrap = recovery_wrap_key(&code);
    assert_eq!(wrap.as_slice(), b(&v, "recoveryWrapKey"));
    let w = &v["recoveryWrappedVaultKey"];
    let n: [u8; 24] = arr(B64.decode(w["nonce"].as_str().unwrap()).unwrap());
    let vault_key = b(&v, "vaultKey");
    let sealed = seal_with_nonce(&wrap, &vault_key, "keyra-vaultkey-v1", &n).unwrap();
    assert_eq!(sealed, blob(w));
    assert_eq!(open(&wrap, &sealed, "keyra-vaultkey-v1").unwrap().as_slice(), vault_key.as_slice());
}

#[test]
fn unicode_nfd_password_is_normalised() {
    let v = vectors();
    let u = &v["unicode"];
    let nfd = u["passwordNfd"].as_str().unwrap();
    let hex: String = nfd.bytes().map(|x| format!("{x:02x}")).collect();
    assert_eq!(hex, u["passwordNfdUtf8Hex"].as_str().unwrap());
    let master = master_key(nfd, &arr(b(&v, "salt")), kdf(&v)).unwrap();
    assert_eq!(master.as_slice(), b(u, "master"));
}

#[test]
fn unsupported_kdf_parallelism() {
    let v = vectors();
    let r = master_key("x", &arr(b(&v, "salt")), Kdf { m: 8, t: 1, p: 2 });
    assert_eq!(r.err().as_deref(), Some("unsupported_kdf"));
}

#[test]
fn sealed_item_blob() {
    let v = vectors();
    let it = &v["item"];
    let vault_key: [u8; 32] = arr(b(&v, "vaultKey"));
    let id = it["id"].as_str().unwrap();
    assert_eq!(record_aad("item", id), it["aad"].as_str().unwrap());
    let n: [u8; 24] = arr(B64.decode(it["blob"]["nonce"].as_str().unwrap()).unwrap());
    let plain = it["plaintext"].as_str().unwrap().as_bytes();
    let sealed = seal_with_nonce(&vault_key, plain, &record_aad("item", id), &n).unwrap();
    assert_eq!(sealed, blob(&it["blob"]));
    assert_eq!(open(&vault_key, &sealed, &record_aad("item", id)).unwrap().as_slice(), plain);
    assert_eq!(open(&vault_key, &sealed, &record_aad("item", "other")).err().as_deref(), Some("decrypt_failed"));
}

#[test]
fn attachment_blob() {
    let v = vectors();
    let a = &v["attachment"];
    let id = a["id"].as_str().unwrap();
    assert_eq!(attachment_aad(id), a["aad"].as_str().unwrap());
    let file_key: [u8; 32] = arr(b(a, "fileKey"));
    let plain = b(a, "plaintext");
    let want = B64.decode(a["blob"].as_str().unwrap()).unwrap();
    let nonce: [u8; 24] = arr(b(a, "nonce"));
    assert_eq!(seal_file_with_nonce(&file_key, id, &plain, &nonce).unwrap(), want);
    assert_eq!(open_file(&file_key, id, &want).unwrap().as_slice(), plain.as_slice());
    assert_eq!(open_file(&file_key, id, &want[..10]).err().as_deref(), Some("decrypt_failed"));
    let rt = seal_file(&file_key, id, &plain).unwrap();
    assert_eq!(open_file(&file_key, id, &rt).unwrap().as_slice(), plain.as_slice());
}

#[test]
fn recovery_code_parsing_rules() {
    let v = vectors();
    let code: [u8; 16] = arr(b(&v, "recoveryCodeBytes"));
    let text = v["recoveryCode"].as_str().unwrap();
    assert_eq!(*parse_recovery_code(&text.to_lowercase()).unwrap(), code);
    assert_eq!(*parse_recovery_code(&text.replace('-', " ")).unwrap(), code);
    // O/I/L substitutions: "810M" -> "8I0M" and "81OM"
    assert_eq!(*parse_recovery_code(&text.replacen("810M", "8lOM", 1)).unwrap(), code);
    assert_eq!(*parse_recovery_code(&text.replacen("810M", "8IOM", 1)).unwrap(), code);
    let bad = "invalid_recovery_code";
    let c25 = text.replace('-', "")[..25].to_string();
    assert_eq!(parse_recovery_code(&c25).err().as_deref(), Some(bad));
    let c27 = format!("{}0", text.replace('-', ""));
    assert_eq!(parse_recovery_code(&c27).err().as_deref(), Some(bad));
    // last symbol 'W' = 0b11100 (3 data bits + 2 zero pad); 'X' = 0b11101 has a set pad bit
    let padded = text.replace('-', "");
    let padded = format!("{}X", &padded[..25]);
    assert_eq!(parse_recovery_code(&padded).err().as_deref(), Some(bad));
    assert_eq!(parse_recovery_code("U-U-U-U-U-U-U-U-U-U-U-U-U-U").err().as_deref(), Some(bad));
}

#[test]
fn id_helpers() {
    assert_eq!(
        hyphenate_legacy_id("0123456789abcdef0123456789abcdef").as_deref(),
        Some("01234567-89ab-cdef-0123-456789abcdef")
    );
    assert_eq!(hyphenate_legacy_id("0123"), None);
    assert_eq!(hyphenate_legacy_id("0123456789ABCDEF0123456789abcdef"), None);
    assert!(is_uuid("11111111-1111-4111-8111-111111111111"));
    assert!(!is_uuid("11111111-1111-4111-8111-11111111111G"));
    assert!(!is_uuid("11111111-1111-4111-8111-1111111111111"));
    assert!(!is_uuid("11111111-1111-4111-8111-11111111111A"));
}
