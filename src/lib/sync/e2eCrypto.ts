/**
 * Test-only port of the account crypto (PROTOCOL.md; the app's real code is Rust, `crypto.rs`),
 * so a vitest client can share an account with another real client (the iOS e2e,
 * `desktopAndIOSShareAccount` in server.e2e.test.ts). Node built-ins only:
 * Argon2id (`crypto.argon2Sync`), HKDF-SHA256, and XChaCha20-Poly1305 as HChaCha20 + Node's
 * ChaCha20-Poly1305 (draft-irtf-cfrg-xchacha-03). Never imported by the app.
 */
import { argon2Sync, createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export interface Kdf {
  m: number;
  t: number;
  p: number;
}
export interface Blob {
  nonce: string;
  ciphertext: string;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

function hchacha20(key: Uint8Array, nonce16: Uint8Array): Uint8Array {
  const le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const s = new Uint32Array(16);
  s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) s[4 + i] = le(key, 4 * i);
  for (let i = 0; i < 4; i++) s[12 + i] = le(nonce16, 4 * i);
  const rotl = (v: number, n: number) => ((v << n) | (v >>> (32 - n))) >>> 0;
  const qr = (a: number, b: number, c: number, d: number) => {
    s[a] += s[b]; s[d] = rotl(s[d] ^ s[a], 16);
    s[c] += s[d]; s[b] = rotl(s[b] ^ s[c], 12);
    s[a] += s[b]; s[d] = rotl(s[d] ^ s[a], 8);
    s[c] += s[d]; s[b] = rotl(s[b] ^ s[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  const out = new Uint8Array(32);
  [0, 1, 2, 3, 12, 13, 14, 15].forEach((w, j) => {
    for (let k = 0; k < 4; k++) out[4 * j + k] = (s[w] >>> (8 * k)) & 0xff;
  });
  return out;
}

function inner(key: Uint8Array, nonce: Uint8Array): [Uint8Array, Uint8Array] {
  if (key.length !== 32 || nonce.length !== 24) throw new Error("invalid_length");
  const iv = new Uint8Array(12);
  iv.set(nonce.subarray(16), 4);
  return [hchacha20(key, nonce.subarray(0, 16)), iv];
}

/** XChaCha20-Poly1305: ciphertext || tag. */
export function xseal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array, aad: string): Uint8Array {
  const [sub, iv] = inner(key, nonce);
  const c = createCipheriv("chacha20-poly1305", sub, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad, "utf8"), { plaintextLength: plain.length });
  return new Uint8Array(Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]));
}

/** Throws on a wrong key, AAD or a tampered blob. */
export function xopen(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: string): Uint8Array {
  if (sealed.length < 16) throw new Error("decrypt_failed");
  const [sub, iv] = inner(key, nonce);
  const d = createDecipheriv("chacha20-poly1305", sub, iv, { authTagLength: 16 });
  d.setAAD(Buffer.from(aad, "utf8"), { plaintextLength: sealed.length - 16 });
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return new Uint8Array(Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]));
}

export const sealBlob = (key: Uint8Array, plain: Uint8Array, aad: string): Blob => {
  const nonce = new Uint8Array(randomBytes(24));
  return { nonce: b64(nonce), ciphertext: b64(xseal(key, nonce, plain, aad)) };
};
export const openBlob = (key: Uint8Array, b: Blob, aad: string) => xopen(key, unb64(b.nonce), unb64(b.ciphertext), aad);

/** Argon2id over UTF-8(NFC(password)), 32 bytes. */
export function masterKey(password: string, salt: Uint8Array, kdf: Kdf): Uint8Array {
  const message = Buffer.from(password.normalize("NFC"), "utf8");
  return new Uint8Array(argon2Sync("argon2id", { message, nonce: salt, parallelism: kdf.p, tagLength: 32, memory: kdf.m, passes: kdf.t }));
}

export const hkdf = (ikm: Uint8Array, info: string) => new Uint8Array(hkdfSync("sha256", ikm, new Uint8Array(0), info, 32));
export const authKey = (master: Uint8Array) => hkdf(master, "keyra-auth-v1");
export const wrapKey = (master: Uint8Array) => hkdf(master, "keyra-wrap-v1");

export const VAULT_KEY_AAD = "keyra-vaultkey-v1";
export const recordAad = (type: string, id: string) => `keyra-rec-v1|${type}|${id}`;
export const attachmentAad = (id: string) => `keyra-att-v1|${id}`;

/** An account attachment file in wire form: nonce(24) || ciphertext+tag under `fileKey`. */
export function sealFile(fileKey: Uint8Array, id: string, plain: Uint8Array): Uint8Array {
  const nonce = new Uint8Array(randomBytes(24));
  const ct = xseal(fileKey, nonce, plain, attachmentAad(id));
  const out = new Uint8Array(24 + ct.length);
  out.set(nonce);
  out.set(ct, 24);
  return out;
}
export const openFile = (fileKey: Uint8Array, id: string, wire: Uint8Array) => xopen(fileKey, wire.subarray(0, 24), wire.subarray(24), attachmentAad(id));
