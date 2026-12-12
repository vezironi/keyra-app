//! Protocol primitives: Argon2id master key, HKDF subkeys, XChaCha20-Poly1305
//! sealing, recovery-code encoding. Must match keyra-server/protocol/vectors.json
//! byte for byte.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroizing;

pub const VAULT_KEY_AAD: &str = "keyra-vaultkey-v1";
const NONCE_BYTES: usize = 24;
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kdf {
    pub m: u32,
    pub t: u32,
    pub p: u32,
}

/// Standard base64 with padding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncBlob {
    pub nonce: String,
    pub ciphertext: String,
}

pub fn master_key(password: &str, salt: &[u8; 16], kdf: Kdf) -> Result<Zeroizing<[u8; 32]>, String> {
    if kdf.p != 1 {
        return Err("unsupported_kdf".into());
    }
    let params = Params::new(kdf.m, kdf.t, 1, Some(32)).map_err(|_| "unsupported_kdf".to_string())?;
    let pw = Zeroizing::new(password.nfc().collect::<String>());
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(pw.as_bytes(), salt, out.as_mut())
        .map_err(|_| "kdf_failed".to_string())?;
    Ok(out)
}

pub fn hkdf32(ikm: &[u8], info: &str) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, ikm)
        .expand(info.as_bytes(), out.as_mut())
        .expect("32 bytes is a valid HKDF-SHA256 length");
    out
}

pub fn auth_key(master: &[u8]) -> Zeroizing<[u8; 32]> {
    hkdf32(master, "keyra-auth-v1")
}
pub fn wrap_key(master: &[u8]) -> Zeroizing<[u8; 32]> {
    hkdf32(master, "keyra-wrap-v1")
}
pub fn recovery_auth_key(code: &[u8; 16]) -> Zeroizing<[u8; 32]> {
    hkdf32(code, "keyra-recovery-auth-v1")
}
pub fn recovery_wrap_key(code: &[u8; 16]) -> Zeroizing<[u8; 32]> {
    hkdf32(code, "keyra-recovery-wrap-v1")
}

pub fn record_aad(kind: &str, id: &str) -> String {
    format!("keyra-rec-v1|{kind}|{id}")
}
pub fn attachment_aad(id: &str) -> String {
    format!("keyra-att-v1|{id}")
}

fn encrypt(key: &[u8; 32], nonce: &[u8; 24], plain: &[u8], aad: &str) -> Result<Vec<u8>, String> {
    XChaCha20Poly1305::new(key.into())
        .encrypt(XNonce::from_slice(nonce), Payload { msg: plain, aad: aad.as_bytes() })
        .map_err(|_| "encrypt_failed".to_string())
}

fn decrypt(key: &[u8; 32], nonce: &[u8], ct: &[u8], aad: &str) -> Result<Zeroizing<Vec<u8>>, String> {
    if nonce.len() != NONCE_BYTES {
        return Err("decrypt_failed".into());
    }
    XChaCha20Poly1305::new(key.into())
        .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad: aad.as_bytes() })
        .map(Zeroizing::new)
        .map_err(|_| "decrypt_failed".to_string())
}

/// Deterministic sealing; for test vectors only. Production code uses [`seal`].
pub fn seal_with_nonce(key: &[u8; 32], plain: &[u8], aad: &str, nonce: &[u8; 24]) -> Result<EncBlob, String> {
    let ct = encrypt(key, nonce, plain, aad)?;
    Ok(EncBlob { nonce: B64.encode(nonce), ciphertext: B64.encode(ct) })
}

pub fn seal(key: &[u8; 32], plain: &[u8], aad: &str) -> Result<EncBlob, String> {
    let mut nonce = [0u8; NONCE_BYTES];
    OsRng.fill_bytes(&mut nonce);
    seal_with_nonce(key, plain, aad, &nonce)
}

pub fn open(key: &[u8; 32], blob: &EncBlob, aad: &str) -> Result<Zeroizing<Vec<u8>>, String> {
    let nonce = B64.decode(&blob.nonce).map_err(|_| "decrypt_failed".to_string())?;
    let ct = B64.decode(&blob.ciphertext).map_err(|_| "decrypt_failed".to_string())?;
    decrypt(key, &nonce, &ct, aad)
}

/// Deterministic file sealing; for test vectors only. Production code uses [`seal_file`].
pub fn seal_file_with_nonce(file_key: &[u8; 32], id: &str, plain: &[u8], nonce: &[u8; 24]) -> Result<Vec<u8>, String> {
    let ct = encrypt(file_key, nonce, plain, &attachment_aad(id))?;
    Ok([nonce.as_slice(), &ct].concat())
}

/// Returns `nonce(24) || ciphertext+tag`.
pub fn seal_file(file_key: &[u8; 32], id: &str, plain: &[u8]) -> Result<Vec<u8>, String> {
    let mut nonce = [0u8; NONCE_BYTES];
    OsRng.fill_bytes(&mut nonce);
    seal_file_with_nonce(file_key, id, plain, &nonce)
}

pub fn open_file(file_key: &[u8; 32], id: &str, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    if blob.len() < NONCE_BYTES {
        return Err("decrypt_failed".into());
    }
    decrypt(file_key, &blob[..NONCE_BYTES], &blob[NONCE_BYTES..], &attachment_aad(id))
}

/// 16 bytes -> 26 Crockford base32 symbols, grouped by 4 with `-`.
pub fn format_recovery_code(bytes: &[u8; 16]) -> String {
    let mut out = String::with_capacity(32);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &byte in bytes {
        acc = (acc << 8) | byte as u32;
        bits += 8;
        while bits >= 5 {
            out.push(ALPHABET[((acc >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
        acc &= (1 << bits) - 1;
    }
    if bits > 0 {
        out.push(ALPHABET[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out.as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect::<Vec<_>>()
        .join("-")
}

pub fn parse_recovery_code(text: &str) -> Result<[u8; 16], String> {
    let bad = || "invalid_recovery_code".to_string();
    let cleaned: Vec<char> = text
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .flat_map(|c| c.to_uppercase())
        .map(|c| match c {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect();
    if cleaned.len() != 26 {
        return Err(bad());
    }
    let mut out = [0u8; 16];
    let (mut acc, mut bits, mut n) = (0u32, 0u32, 0usize);
    for ch in cleaned {
        let v = ALPHABET.iter().position(|&a| a as char == ch).ok_or_else(bad)? as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            out[n] = ((acc >> (bits - 8)) & 255) as u8;
            n += 1;
            bits -= 8;
            acc &= (1 << bits) - 1;
        }
    }
    if acc != 0 {
        return Err(bad());
    }
    Ok(out)
}

/// Lowercase hyphenated UUID shape (8-4-4-4-12), as the server requires.
pub fn is_uuid(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(&c),
        })
}

/// Legacy attachment ids are 32 lowercase hex chars; insert hyphens 8-4-4-4-12.
pub fn hyphenate_legacy_id(hex32: &str) -> Option<String> {
    let ok = hex32.len() == 32 && hex32.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
    ok.then(|| {
        format!("{}-{}-{}-{}-{}", &hex32[0..8], &hex32[8..12], &hex32[12..16], &hex32[16..20], &hex32[20..32])
    })
}
