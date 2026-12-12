# Keyra Server (Protocol + API) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `keyra-server`, a zero-knowledge sync API for Keyra (accounts, recovery, per-record encrypted sync, attachments), plus the written protocol and cross-client test vectors.

**Architecture:** A Hono app is built by `createApp(deps)`; all I/O (database, mail, blobs, rate limiting, clock) arrives through `Deps`, so the same app runs on Vercel (Neon Postgres, Vercel Blob, Upstash, Resend) and in Docker (Postgres, disk, Postgres rate limiting, SMTP/Resend). A TypeScript reference implementation of the client-side crypto (`src/protocol/`) produces `protocol/vectors.json`, which the desktop, Android and iOS clients must reproduce. The server never sees plaintext: it stores opaque ciphertexts plus an Argon2id hash of the client's `authKey`.

**Tech Stack:** Node ≥ 22, pnpm, TypeScript (strict, ESM), Hono + `@hono/node-server`, Drizzle ORM + drizzle-kit, `postgres` (postgres.js), `@electric-sql/pglite` (tests), Vitest, `libsodium-wrappers-sumo` (reference crypto), `@node-rs/argon2` (server-side hashing), `otpauth` (TOTP), `zod` (validation), `@vercel/blob`, `@upstash/redis`, `nodemailer`.

**Spec:** `C:\Users\no1\Desktop\Projects\keyra-app\docs\superpowers\specs\2026-12-12-keyra-sync-foundation-design.md` (Turkish). Read it before starting; this plan argues from it.

**Repository:** new git repo at `C:\Users\no1\Desktop\Projects\keyra-server` (sibling of `keyra-app`). All paths below are relative to it.

## Global Constraints

- Base URL `https://api.keyra.app`; every route is under `/v1`.
- Server never receives the master password, the vault key, or any plaintext record. Request bodies are never logged.
- Account KDF: Argon2id, 64 MiB (`m=65536` KiB), `t=3`, `p=1`, 32-byte output, 16-byte salt. Params stored per account.
- HKDF-SHA256, empty salt, 32-byte output. Info strings exactly: `keyra-auth-v1`, `keyra-wrap-v1`, `keyra-recovery-auth-v1`, `keyra-recovery-wrap-v1`.
- AEAD: XChaCha20-Poly1305 (IETF), 24-byte random nonce. AAD exactly: vault-key wrap `keyra-vaultkey-v1`; record `keyra-rec-v1|<type>|<id>`; attachment `keyra-att-v1|<attachmentId>`.
- Record types: `item | folder | collection | subscription | prefs`. Records carry `keyId` (always `null` in this phase).
- Recovery code: 16 random bytes, shown as Crockford base32 (26 chars) in groups of 4 separated by `-`.
- Email codes: 6 digits, valid 15 minutes, max 5 attempts.
- Access token 15 min (HS256 JWT); refresh token 30 days, rotated on every use, stored as SHA-256 hash.
- Tombstones kept 90 days; IP addresses kept at most 30 days.
- Attachment quota 100 MB per account; single attachment max 50 MB; single record ciphertext max 1 MB; push request body max 4 MB (Vercel limit is 4.5 MB).
- Unknown emails must be indistinguishable from known ones on `prelogin`, `signup/start`, `recovery/start` (same status, same shape; fake salt = HMAC-SHA256(`FAKE_SALT_SECRET`, lowercase email) truncated to 16 bytes).
- Email-only account deletion waits 7 days; mail at request time and 1 day before; any successful login cancels it.
- Errors: JSON `{ "error": "<stable_code>" }` with codes in snake_case; clients translate them.

## Review Focus

1. **Email case and whitespace** — `Alex@Mail.com ` and `alex@mail.com` are the same account everywhere (signup, prelogin fake salt, login, recovery). Pinned in Task 5.
2. **Two devices pushing the same record at once** — exactly one wins its `baseRevision` check; the other gets a conflict with the winner's record, never a silent overwrite. Pinned in Task 7.
3. **Device offline longer than 90 days** — `since` older than purged tombstones returns `fullResync: true` with all live records, so deletions are not missed. Pinned in Task 7.
4. **Refresh token replay** — reusing an already-rotated refresh token revokes that session (theft signal) instead of issuing new tokens. Pinned in Task 5.
5. **Quota race and abandoned uploads** — reserving attachment space counts pending uploads, so parallel uploads cannot exceed 100 MB; reservations never completed are freed by cleanup. Pinned in Tasks 8 and 9.

---

### Task 1: Repository, protocol reference crypto and test vectors

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.editorconfig`
- Create: `src/protocol/crypto.ts`, `src/protocol/recoveryCode.ts`, `src/protocol/vectors.ts`
- Create: `scripts/gen-vectors.ts`, `protocol/vectors.json`, `protocol/PROTOCOL.md`
- Test: `test/protocol/crypto.test.ts`, `test/protocol/vectors.test.ts`

**Interfaces:**
- Produces (`src/protocol/crypto.ts`, all byte values `Uint8Array`, all async because libsodium init is async):
  - `type KdfParams = { m: number; t: number; p: 1 }` and `const DEFAULT_KDF: KdfParams = { m: 65536, t: 3, p: 1 }`
  - `type EncBlob = { nonce: string; ciphertext: string }` (standard base64, with padding)
  - `deriveMasterKey(password: string, salt: Uint8Array, kdf: KdfParams): Promise<Uint8Array>`
  - `hkdf(ikm: Uint8Array, info: string): Uint8Array`
  - `deriveAuthKey(master)`, `deriveWrapKey(master)`, `deriveRecoveryAuthKey(code16)`, `deriveRecoveryWrapKey(code16)` → `Uint8Array`
  - `seal(key, plaintext: Uint8Array, aad: string, nonce?: Uint8Array): Promise<EncBlob>` / `open(key, blob: EncBlob, aad: string): Promise<Uint8Array>` (throws `Error("decrypt_failed")`)
  - `recordAad(type: RecordType, id: string): string`; `type RecordType = "item" | "folder" | "collection" | "subscription" | "prefs"`
- Produces (`src/protocol/recoveryCode.ts`): `formatRecoveryCode(bytes16): string`, `parseRecoveryCode(text): Uint8Array` (case-insensitive, ignores `-` and spaces, maps `O→0`, `I/L→1`; throws `Error("invalid_recovery_code")`).

- [ ] **Step 1: Scaffold**

`git init`, `pnpm init`; `"type": "module"`, `"engines": { "node": ">=22" }`; scripts `test` (`vitest run`), `typecheck` (`tsc --noEmit`), `gen:vectors` (`tsx scripts/gen-vectors.ts`). Install the Tech Stack deps plus dev deps `typescript`, `tsx`, `vitest`, `@types/node`, `@types/nodemailer`, `@types/libsodium-wrappers-sumo`. `tsconfig`: `strict`, `module`/`moduleResolution` `NodeNext`, `target` `ES2023`.

- [ ] **Step 2: Write the failing crypto tests** in `test/protocol/crypto.test.ts`

```ts
test("hkdf matches RFC 5869 shape: 32 bytes, distinct per info", () => {
  const ikm = new Uint8Array(32).fill(7);
  expect(hkdf(ikm, "keyra-auth-v1")).toHaveLength(32);
  expect(Buffer.from(hkdf(ikm, "keyra-auth-v1"))).not.toEqual(Buffer.from(hkdf(ikm, "keyra-wrap-v1")));
});
test("auth key and wrap key differ from each other and from master", async () => {
  const mk = await deriveMasterKey("correct horse", new Uint8Array(16), { m: 8192, t: 1, p: 1 });
  const a = deriveAuthKey(mk), w = deriveWrapKey(mk);
  expect(Buffer.from(a)).not.toEqual(Buffer.from(w));
  expect(Buffer.from(a)).not.toEqual(Buffer.from(mk));
});
test("seal/open roundtrip and AAD binding", async () => {
  const key = new Uint8Array(32).fill(1);
  const blob = await seal(key, new TextEncoder().encode("hi"), recordAad("item", "a"));
  expect(new TextDecoder().decode(await open(key, blob, recordAad("item", "a")))).toBe("hi");
  await expect(open(key, blob, recordAad("item", "b"))).rejects.toThrow("decrypt_failed");
  await expect(open(key, blob, recordAad("folder", "a"))).rejects.toThrow("decrypt_failed");
});
test("recovery code format roundtrip", () => {
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
  const text = formatRecoveryCode(bytes);
  expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{2}$/);
  expect(Buffer.from(parseRecoveryCode(text.toLowerCase().replaceAll("-", " ")))).toEqual(Buffer.from(bytes));
  expect(() => parseRecoveryCode("ABCD")).toThrow("invalid_recovery_code");
});
```

- [ ] **Step 3: Run** `pnpm test test/protocol/crypto.test.ts` — Expected: FAIL (modules missing).

- [ ] **Step 4: Implement `src/protocol/crypto.ts` and `src/protocol/recoveryCode.ts`**

Argon2id via `sodium.crypto_pwhash(32, password, salt, t, m * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13)`. HKDF via `node:crypto` `hkdfSync("sha256", ikm, new Uint8Array(0), info, 32)`. AEAD via `crypto_aead_xchacha20poly1305_ietf_encrypt/decrypt`. Crockford alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, 128 bits → 26 symbols (the last symbol carries 3 bits, zero-padded).

- [ ] **Step 5: Run** the tests — Expected: PASS.

- [ ] **Step 6: Write `scripts/gen-vectors.ts` and `src/protocol/vectors.ts`**

`buildVectors(): Promise<Vectors>` uses fixed inputs (password `"correct horse battery staple"`, salt `00..0f`, `DEFAULT_KDF`, vault key `20..3f`, recovery code bytes `40..4f`, fixed nonces `50..67`, `68..7f`) and outputs every intermediate value in base64: master, authKey, wrapKey, wrappedVaultKey, recoveryCode text, recoveryAuthKey, recoveryWrapKey, recoveryWrappedVaultKey, and one sealed `item` record (id `"11111111-1111-4111-8111-111111111111"`, plaintext `{"id":"11111111-1111-4111-8111-111111111111","type":"login","name":"GitHub"}`). The script writes `protocol/vectors.json` (pretty, stable key order).

- [ ] **Step 7: Write the failing vectors test** in `test/protocol/vectors.test.ts`

```ts
test("committed vectors match the reference implementation", async () => {
  const committed = JSON.parse(readFileSync("protocol/vectors.json", "utf8"));
  expect(await buildVectors()).toEqual(committed);
});
```

- [ ] **Step 8: Run** `pnpm gen:vectors && pnpm test` — Expected: PASS.

- [ ] **Step 9: Write `protocol/PROTOCOL.md`**

The normative description other clients implement from: key hierarchy, exact KDF/HKDF/AEAD parameters and AAD strings (Global Constraints), base64 encoding, recovery code format, record envelope fields, plaintext JSON shape per record type (item = Keyra `VaultItem` + optional `deletedAt`, attachments carry `fileKey`; folder/collection = `{ id, name, updatedAt }`; subscription = `Subscription`; prefs = `{ categories, breaches, settings, updatedAt }` with the synced settings list from the spec), conflict rule (newer plaintext `updatedAt` wins; losing login password appended to `passwordHistory`; edit beats delete), sync loop, attachment encryption (per-file 32-byte key in the item, AAD `keyra-att-v1|<id>`), and "verify against `vectors.json`". Link every endpoint to the API section written in Task 10.

- [ ] **Step 10: Commit** — `git add -A && git commit -m "feat: protocol reference crypto and test vectors"`

---

### Task 2: Config, database schema and test harness

**Files:**
- Create: `src/config.ts`, `src/db/schema.ts`, `src/db/client.ts`, `drizzle.config.ts`, `drizzle/` (generated), `src/deps.ts`, `src/app.ts`, `test/helpers.ts`
- Test: `test/app.test.ts`

**Interfaces:**
- Produces `loadConfig(env: Record<string, string | undefined>): Config` (zod). Keys: `DATABASE_URL`, `JWT_SECRET` (≥32 chars), `FAKE_SALT_SECRET` (≥32), `CRON_SECRET`, `MAIL_PROVIDER` (`resend|smtp|console`), `RESEND_API_KEY`, `MAIL_FROM`, `SMTP_URL`, `BLOB_PROVIDER` (`vercel|disk`), `BLOB_DIR`, `BLOB_READ_WRITE_TOKEN`, `RATE_LIMIT_PROVIDER` (`upstash|postgres|memory`), `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `PUBLIC_URL` (default `https://api.keyra.app`).
- Produces `type Db` (Drizzle instance) and `createDb(url): Db`; tests use `createTestDb(): Promise<Db>` (PGlite + migrations).
- Produces `interface Deps { config: Config; db: Db; mailer: Mailer; blobs: BlobStore; limiter: RateLimiter; now: () => Date }` and `createApp(deps: Deps): Hono`. `GET /v1/health` → `{ ok: true }`.
- Produces `test/helpers.ts`: `makeTestApp(overrides?): Promise<{ app: Hono; deps: Deps; mail: CapturedMail[]; clock: { set(d: Date): void } }>`.
- Schema (snake_case columns):
  - `users`: `id uuid pk`, `email text unique` (stored lowercase, trimmed), `kdf_salt text`, `kdf_m int`, `kdf_t int`, `kdf_p int`, `auth_hash text`, `wrapped_vault_key jsonb`, `recovery_auth_hash text`, `recovery_wrapped_vault_key jsonb`, `totp_secret text null`, `totp_pending_secret text null`, `seq bigint default 0`, `purged_seq bigint default 0`, `storage_used bigint default 0`, `deletion_requested_at timestamptz null`, `created_at timestamptz`.
  - `email_codes`: `id uuid pk`, `email text`, `purpose text` (`signup|recovery|delete`), `code_hash text`, `expires_at`, `attempts int default 0`, `used_at null`.
  - `sessions`: `id uuid pk`, `user_id fk cascade`, `device_name text`, `refresh_hash text unique`, `prev_refresh_hash text null`, `last_ip text null`, `created_at`, `last_used_at`, `expires_at`.
  - `login_challenges`: `id uuid pk`, `user_id fk cascade`, `device_name`, `expires_at` (5 min), `attempts int default 0`.
  - `recovery_tokens`: `id uuid pk`, `user_id fk cascade`, `expires_at` (15 min), `used_at null`.
  - `records`: pk(`user_id`, `id`), `type text`, `revision int`, `seq bigint`, `deleted bool`, `key_id text null`, `nonce text`, `ciphertext text`, `size int`, `updated_at`; index (`user_id`, `seq`).
  - `attachments`: pk(`user_id`, `id`), `size bigint`, `status text` (`pending|complete`), `created_at`.
  - `rate_limits`: pk(`key`, `window_start`), `count int`.

- [ ] **Step 1: Write the failing test** `test/app.test.ts`: `GET /v1/health` returns 200 `{ ok: true }`; `loadConfig({})` throws; unknown route returns 404 `{ error: "not_found" }`.
- [ ] **Step 2: Run** `pnpm test test/app.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** config, schema, `drizzle-kit generate` into `drizzle/`, `createTestDb` (PGlite + `migrate` from `drizzle-orm/pglite/migrator`), `createApp` with a global error handler mapping `HTTPException`/zod errors to `{ error }` (zod → 400 `invalid_request`), and never logging bodies.
- [ ] **Step 4: Run** — Expected: PASS. `pnpm typecheck` clean.
- [ ] **Step 5: Commit** — `feat: config, schema and app skeleton`

---

### Task 3: Adapters — mail, rate limiting, blob storage

**Files:**
- Create: `src/mail/{types.ts,console.ts,resend.ts,smtp.ts,templates.ts,index.ts}`, `src/ratelimit/{types.ts,memory.ts,postgres.ts,upstash.ts,index.ts}`, `src/blobs/{types.ts,disk.ts,vercel.ts,index.ts}`
- Test: `test/adapters/ratelimit.test.ts`, `test/adapters/blobs.test.ts`, `test/adapters/mail.test.ts`

**Interfaces:**
- `interface Mailer { send(msg: { to: string; subject: string; text: string; html: string }): Promise<void> }`; `createMailer(config): Mailer`. Templates in `templates.ts` (TR and EN, chosen by a `lang: "tr" | "en"` argument): `signupCode(code)`, `alreadyRegistered()`, `recoveryCode(code)`, `noAccount()`, `deleteCode(code)`, `deletionScheduled(date)`, `deletionReminder(date)`, `deletionCancelled()`, `newDeviceLogin(deviceName)`.
- `interface RateLimiter { hit(key: string, limit: number, windowSec: number): Promise<boolean> }` — `true` = allowed. Fixed window.
- `interface BlobStore { uploadTarget(key: string, size: number): Promise<{ url: string; method: "PUT"; headers: Record<string, string> }>; downloadUrl(key: string): Promise<string>; head(key: string): Promise<{ size: number } | null>; remove(key: string): Promise<void>; put?(key: string, body: ReadableStream, size: number): Promise<void> }`. Blob key = `<userId>/<attachmentId>`.
  - Disk: `uploadTarget` returns `${PUBLIC_URL}/v1/attachments/<id>/content` (handled by Task 8); `put` streams to `BLOB_DIR`, rejecting bodies larger than the declared size.
  - Vercel: client token from `@vercel/blob/client` `generateClientTokenFromReadWriteToken({ pathname: key, maximumSizeInBytes: size, allowedContentTypes: ["application/octet-stream"], addRandomSuffix: false })`; target `PUT https://blob.vercel-storage.com/<key>` with `authorization: Bearer <token>`, `x-api-version`, `x-content-type`. Verify the exact upload headers against the `@vercel/blob` source at install time and record them in a comment.

- [ ] **Step 1: Write failing tests** — memory and Postgres limiter: limit 2 in a 60 s window allows 2 hits then denies, and allows again after the clock passes the window. Disk blobs: `put` then `head` gives the size; `put` with more bytes than declared rejects with `Error("too_large")`; `remove` makes `head` return `null`. Console mailer records messages; TR and EN templates contain the code.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the adapters and the `create*` factories selecting by config. Upstash: `INCR` + `EXPIRE` on `rl:<key>:<window>`. Resend: `fetch("https://api.resend.com/emails")`. SMTP: nodemailer `createTransport(SMTP_URL)`.
- [ ] **Step 4: Run** — Expected: PASS. Upstash, Resend and Vercel Blob are not exercised against the network; cover them by typecheck only.
- [ ] **Step 5: Commit** — `feat: mail, rate limit and blob adapters`

---

### Task 4: Auth primitives

**Files:**
- Create: `src/auth/hash.ts`, `src/auth/fakeSalt.ts`, `src/auth/tokens.ts`, `src/auth/totp.ts`, `src/auth/codes.ts`, `src/auth/email.ts`, `src/auth/middleware.ts`
- Test: `test/auth/primitives.test.ts`

**Interfaces:**
- `normalizeEmail(raw: string): string` (trim + lowercase; rejects strings that are not emails with `HTTPException(400, invalid_email)`).
- `hashSecret(keyB64: string): Promise<string>` / `verifySecret(hash, keyB64): Promise<boolean>` — `@node-rs/argon2` Argon2id `m=19456, t=2, p=1` (OWASP minimum; fits Vercel functions). Used for both `authKey` and `recoveryAuthKey`.
- `fakeSalt(secret: string, email: string): string` — base64 of the first 16 bytes of HMAC-SHA256(secret, normalized email).
- `issueAccessToken(cfg, userId, sessionId, now): Promise<string>`; `verifyAccessToken(cfg, token, now): Promise<{ userId; sessionId }>`; `newRefreshToken(): { token: string; hash: string }` (32 random bytes base64url; hash = SHA-256 hex).
- `generateTotpSecret(): string`, `totpUri(secret, email): string` (issuer `Keyra`), `checkTotp(secret, code, now): boolean` (±1 step window).
- `createEmailCode(db, email, purpose, now): Promise<string>` (invalidates earlier unused codes of the same purpose); `consumeEmailCode(db, email, purpose, code, now): Promise<boolean>` (increments `attempts`; false after 5 attempts or expiry; marks used).
- `requireAuth` Hono middleware: verifies the bearer token **and** that the session row still exists (revoked sessions fail immediately); sets `c.var.userId`, `c.var.sessionId`; else 401 `unauthorized`.

- [ ] **Step 1: Write failing tests**: `normalizeEmail(" Alex@Mail.COM ") === "alex@mail.com"`; `fakeSalt` is stable for an email, differs between emails, and decodes to 16 bytes; `verifySecret` true for the right key and false for another; an access token expires after 15 min (clock advanced 901 s → throws); `checkTotp` accepts the current and previous step and rejects 2 steps back; an email code fails on the 6th attempt even if correct, and after 15 min.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: auth primitives`

---

### Task 5: Signup, prelogin, login, 2FA, refresh, logout

**Files:**
- Create: `src/routes/auth.ts`, `src/schemas.ts` (shared zod schemas: `b64_32` = base64 decoding to 32 bytes, `EncBlob`, `KdfParams` (`m` 65536–1048576, `t` 3–10, `p` 1), device name ≤ 64 chars)
- Test: `test/routes/auth.test.ts`; `test/clientSim.ts` (helper that uses `src/protocol/crypto.ts` with a fast KDF `{ m: 8192, t: 1, p: 1 }` — allowed in tests only via `deps.config.allowWeakKdf`, never in production — to produce real signup payloads)

**Interfaces (all JSON, under `/v1/auth`):**
- `POST /signup/start { email, lang }` → 202 `{}` always. New email: `signupCode`; existing account: `alreadyRegistered` mail. Rate limit 5/h per email, 20/h per IP.
- `POST /signup/finish { email, code, kdf, kdfSalt, authKey, wrappedVaultKey, recoveryAuthKey, recoveryWrappedVaultKey, deviceName }` → 201 `Tokens`. Bad code → 400 `invalid_code`; email taken → 409 `email_taken`.
- `POST /prelogin { email }` → 200 `{ kdfSalt, kdf }`; unknown email → fake salt with `DEFAULT_KDF`. Rate limit 30/h per IP.
- `POST /login { email, authKey, deviceName }` → 200 `Tokens & { wrappedVaultKey }`, or 200 `{ twoFactorRequired: true, challenge }` when TOTP is on. Wrong key or unknown email → 401 `invalid_credentials` (same body, and `verifySecret` runs against a dummy hash for unknown emails to keep timing similar). Rate limit 10 per 15 min per email and 50 per 15 min per IP → 429 `rate_limited`. Success clears `deletion_requested_at` and sends `deletionCancelled` if it was set. New device sends `newDeviceLogin`.
- `POST /login/2fa { challenge, code }` → `Tokens & { wrappedVaultKey }`; 5 attempts per challenge.
- `POST /refresh { refreshToken }` → new `Tokens` (rotation; stores the old hash in `prev_refresh_hash`). Presenting a `prev_refresh_hash` value deletes the session → 401 `session_revoked`.
- `POST /logout` (auth) → deletes the current session.
- `type Tokens = { accessToken: string; refreshToken: string; expiresIn: 900; sessionId: string }`.

- [ ] **Step 1: Write failing tests**, including:
  - Full signup → login → access `GET /v1/account` (stub returning 200 until Task 6) with the returned token.
  - `signup/start` with ` Alex@Mail.com ` and `alex@mail.com` sends both mails to `alex@mail.com`; `prelogin` returns the same salt for both spellings.
  - `prelogin` for an unknown email returns 200 with the same keys and a 16-byte salt, stable across calls.
  - `login` with a wrong key and with an unknown email both return 401 `{ error: "invalid_credentials" }`.
  - 11th login attempt within 15 min → 429.
  - TOTP-enabled account: login returns `twoFactorRequired`; a wrong code 5× kills the challenge.
  - Refresh rotation: old refresh token reused after rotation → 401 `session_revoked`, and the new one also stops working.
  - A login while `deletion_requested_at` is set clears it.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement `src/routes/auth.ts`.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: signup, login, 2fa and sessions`

---

### Task 6: Account management and recovery

**Files:**
- Create: `src/routes/account.ts`, `src/routes/recovery.ts`
- Test: `test/routes/account.test.ts`, `test/routes/recovery.test.ts`

**Interfaces:**
- `/v1/account` (auth):
  - `GET /` → `{ email, totpEnabled, storageUsed, storageQuota: 104857600, deletionScheduledFor: string | null }`
  - `GET /sessions` → `[{ id, deviceName, createdAt, lastUsedAt, current }]`; `DELETE /sessions/:id`
  - `POST /password { currentAuthKey, kdf, kdfSalt, authKey, wrappedVaultKey }` → 200 `{}`; deletes all other sessions; wrong current key → 401 `invalid_credentials`
  - `POST /recovery { authKey, recoveryAuthKey, recoveryWrappedVaultKey }` → rotates the kit
  - `POST /2fa/setup { authKey }` → `{ secret, uri }` (stored as `totp_pending_secret`); `POST /2fa/enable { code }`; `POST /2fa/disable { authKey, code }`
  - `POST /delete/start` → emails a `delete` code; `POST /delete { authKey, code }` → immediate deletion (records, attachments via `blobs.remove`, sessions, user)
- `/v1/recovery` (no auth):
  - `POST /start { email, lang }` → 202 always (`recoveryCode` mail or `noAccount` mail)
  - `POST /verify { email, code, recoveryAuthKey }` → `{ recoveryToken, recoveryWrappedVaultKey }`; any mismatch → 400 `invalid_recovery`; rate limited like login
  - `POST /finish { recoveryToken, kdf, kdfSalt, authKey, wrappedVaultKey, recoveryAuthKey, recoveryWrappedVaultKey, deviceName }` → `Tokens`; deletes all sessions, clears `totp_secret`, invalidates the token
  - `POST /delete-request { email, code }` (the email code from `/start`) → 202; sets `deletion_requested_at`, sends `deletionScheduled(now + 7 days)`

- [ ] **Step 1: Write failing tests**, including: a password change keeps the current session and kills another device's session; the old auth key then fails login and the new one works; recovery with a correct email code but wrong recovery key fails; a full recovery disables TOTP, kills all sessions, and the old recovery key no longer verifies; a recovery token cannot be used twice; immediate delete removes records and blob objects; `delete-request` sets the date and sends mail.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: account management and kit recovery`

---

### Task 7: Sync

**Files:**
- Create: `src/routes/sync.ts`, `src/sync/apply.ts`
- Test: `test/routes/sync.test.ts`

**Interfaces:**
- `type WireRecord = { id: string (uuid); type: RecordType; revision: number; seq: number; deleted: boolean; keyId: null; nonce: string; ciphertext: string }` (`nonce`/`ciphertext` empty strings when `deleted`).
- `GET /v1/sync?since=<seq>` (auth) → `{ seq: number; fullResync: boolean; records: WireRecord[] }`. `since < purged_seq` (or `since` = 0) → `fullResync: true` and all **non-deleted** records. Otherwise records with `seq > since`, ordered by `seq`, max 1000 per page plus `hasMore: boolean` (client repeats with the returned `seq`).
- `POST /v1/sync` (auth) body `{ changes: Array<{ id; type; baseRevision: number /* 0 = new */; deleted: boolean; keyId: null; nonce; ciphertext }> }` (≤ 500 changes, body ≤ 4 MB, ciphertext ≤ 1 MB) → `{ seq; accepted: Array<{ id; revision; seq }>; conflicts: WireRecord[] }`.
- `applyChanges(db, userId, changes, now): Promise<PushResult>` — one transaction: lock the user row (`SELECT … FOR UPDATE`), and for each change compare `baseRevision` with the stored revision (missing row = 0). Match → bump `users.seq`, write the record with `revision + 1`. Mismatch → push the stored row to `conflicts`. A `prefs` record must use the fixed id `00000000-0000-4000-8000-000000000000` (only one per account); other ids → 400 `invalid_prefs_id`.

- [ ] **Step 1: Write failing tests**, including:
  - A new record (base 0) is accepted with revision 1; pulling `since=0` returns it with `fullResync: true`.
  - Two pushes of the same id with `baseRevision: 1` issued concurrently (`Promise.all`): exactly one accepted and one conflict carrying revision 2.
  - A delete push stores a tombstone with empty ciphertext; a pull since the previous seq shows `deleted: true`.
  - Account A cannot read or overwrite account B's record with the same id (separate rows; pull is user-scoped).
  - With `purged_seq = 50`, `since=10` returns `fullResync: true` and no tombstones.
  - 1001 records → the first pull has `hasMore: true`; the second returns the rest.
  - Body over 4 MB → 413 `payload_too_large`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** PGlite supports `FOR UPDATE`; if the concurrency test is flaky on PGlite's single connection, also run it in CI against real Postgres (`TEST_DATABASE_URL`).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: per-record sync with optimistic concurrency`

---

### Task 8: Attachments

**Files:**
- Create: `src/routes/attachments.ts`
- Test: `test/routes/attachments.test.ts`

**Interfaces (auth, `/v1/attachments`):**
- `POST / { id: uuid, size: number }` → `{ upload: { url, method: "PUT", headers } }`. `size > 52428800` → 413 `attachment_too_large`. Reservation: insert `pending` with `size` inside a transaction that checks `storage_used + sum(pending sizes) + size ≤ 104857600`, else 409 `quota_exceeded`.
- `PUT /:id/content` (disk provider only; Vercel uploads go straight to Blob) → streams via `blobs.put`.
- `POST /:id/complete` → `blobs.head` must exist with the reserved size (else 409 `upload_incomplete`); marks `complete` and adds to `storage_used`.
- `GET /:id` → 302 to `blobs.downloadUrl` (disk: a short-lived signed URL to `GET /:id/content?sig=…`, an HMAC with `JWT_SECRET` and a 5 min expiry).
- `DELETE /:id` → removes the blob, subtracts the size if complete.

- [ ] **Step 1: Write failing tests** (disk provider): the reserve → put → complete → download flow returns the same bytes; reserving a second 60 MB file after one 50 MB file → 409; two parallel 60 MB reservations → only one succeeds; complete without upload → 409; delete frees `storage_used`; another user's attachment id → 404.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: encrypted attachment storage with quota`

---

### Task 9: Cleanup job

**Files:**
- Create: `src/jobs/cleanup.ts`, route `POST /v1/internal/cleanup` (header `authorization: Bearer <CRON_SECRET>`) in `src/routes/internal.ts`
- Test: `test/jobs/cleanup.test.ts`

**Interfaces:**
- `runCleanup(deps): Promise<CleanupReport>` where `CleanupReport = { tombstones: number; attachments: number; sessions: number; codes: number; deletions: number; reminders: number }`. It:
  - deletes tombstones whose `updated_at` is older than 90 days and raises `users.purged_seq` to the highest purged `seq`;
  - deletes `pending` attachments older than 24 h, and their blobs;
  - deletes expired sessions, challenges, recovery tokens and email codes;
  - nulls `sessions.last_ip` older than 30 days and deletes `rate_limits` rows older than a day;
  - sends `deletionReminder` once, when 6 days have passed since `deletion_requested_at` (track with a `deletion_reminded_at` column added here);
  - deletes accounts at 7 days (same path as immediate delete).

- [ ] **Step 1: Write failing tests** with a controllable clock covering each rule. Include: an account requested 7 days + 1 min ago is deleted; one at 6 days gets exactly one reminder across two runs; a login in between (Task 5 behaviour) means nothing is deleted.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** Factor the account deletion used by Task 6 into `deleteAccount(deps, userId)` in `src/jobs/deleteAccount.ts`; Task 6's route calls it.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: retention and deletion cleanup job`

---

### Task 10: Deployment targets, API docs, legal drafts

**Files:**
- Create: `src/server.ts` (Node entry: `serve({ fetch: createApp(deps).fetch, port: Number(PORT ?? 8787) })`, runs migrations on start), `api/index.ts` (Vercel entry via `hono/vercel` `handle`), `vercel.json` (all paths → `api/index.ts`; cron `0 3 * * *` → `/v1/internal/cleanup`), `Dockerfile` (node:22-slim, `pnpm install --prod`), `docker-compose.yml` (api + postgres:17 + caddy), `Caddyfile` (`api.keyra.app { reverse_proxy api:8787 }`), `.env.example`
- Create: `protocol/API.md` (every endpoint: method, path, auth, request/response JSON, error codes, rate limits), `legal/PRIVACY.tr.md`, `legal/PRIVACY.en.md`, `legal/TERMS.tr.md`, `legal/TERMS.en.md`, `README.md` (local dev, env vars, Vercel and Docker deploy steps, Buy Me a Coffee link placeholder)
- Test: `test/e2e.test.ts`

- [ ] **Step 1: Write the failing end-to-end test** using `clientSim`: signup → push 3 items → second device logs in, pulls, and decrypts all 3 with the unwrapped vault key → device 2 edits one, device 1 edits the same one from a stale revision → conflict returned → recovery with the kit → old password fails, the new one decrypts the same records.
- [ ] **Step 2: Run** — Expected: FAIL only where wiring is missing; fix the wiring.
- [ ] **Step 3: Write deployment files and docs.** The legal drafts state what is stored (email, KDF salt and params, hashes, ciphertexts, sizes, IP for at most 30 days), what is never stored, the retention periods, the processors (Vercel, Neon, Resend, Upstash), the KVKK contact placeholder, and that the kit is the only way to recover. Mark them as drafts to be reviewed by a lawyer before launch.
- [ ] **Step 4: Verify the Docker build**: `docker compose up -d --build`, then `curl -s localhost:8787/v1/health` → `{"ok":true}`; `docker compose down`.
- [ ] **Step 5: Run** `pnpm test && pnpm typecheck` — Expected: all PASS.
- [ ] **Step 6: Commit** — `feat: deploy targets, API reference and legal drafts`

---

## Out of this plan

The desktop side (account UI, sync engine, linking, sign-out rules, Rust record crypto checked against `protocol/vectors.json`) is the next plan, `2026-12-xx-keyra-desktop-sync.md`. It is written once this server's API exists. Android and iOS are phases 2 and 3.
