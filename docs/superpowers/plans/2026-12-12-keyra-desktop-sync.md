# Keyra Desktop Account + Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Keyra desktop app (Tauri 2 + React) create or sign in to a `keyra-server` account and keep its vault in sync, while existing local-only vaults keep working unchanged.

**Architecture:** Rust owns everything secret: protocol crypto (Argon2id p=1, HKDF, XChaCha20-Poly1305), the encrypted account cache file, the HTTP client and the tokens (access token in memory, refresh token inside the encrypted cache). TypeScript owns the data logic: splitting `VaultData` into records and joining them back, the conflict rule, and the sync loop, talking to Rust through a small set of batch commands. Local mode (`vault.keyra`, format v1) is untouched; account mode uses a separate file `account.keyra` (format v2).

**Tech Stack:** Rust (tauri 2, argon2 0.5, chacha20poly1305 0.10, `hkdf` 0.12, `sha2`, `unicode-normalization`, `reqwest` with `rustls-tls` + `json`, `tokio` via tauri), React 19 + TypeScript, Vitest (new, for TS logic), `qrcode` (2FA QR), `jspdf` (recovery kit PDF).

**Spec:** `docs/superpowers/specs/2026-12-12-keyra-sync-foundation-design.md` (Turkish; sections "Masaüstü uygulaması", "Senkronizasyon", "Kayıt şifrelemesi", "Hesap ve oturumlar", "Ekler", "Kurtarma").
**Protocol (normative, server repo):** `C:\Users\no1\Desktop\Projects\keyra-server\protocol\PROTOCOL.md`, `API.md`, `vectors.json`.

**Repository:** `C:\Users\no1\Desktop\Projects\keyra-app`, branch `feat/desktop-sync`. Paths below are relative to it.

## Global Constraints

- Default server `https://api.keyra.app`; overridable per account at sign-in/sign-up ("Advanced: server address") for self-hosters and for development (`http://localhost:8787`). Plain `http://` only allowed for `localhost`/`127.0.0.1`.
- Protocol values exactly as PROTOCOL.md: Argon2id with the server-returned `{m,t,p}` (default `m=65536,t=3,p=1`), password NFC-normalised then UTF-8; HKDF-SHA256 empty salt, infos `keyra-auth-v1`, `keyra-wrap-v1`, `keyra-recovery-auth-v1`, `keyra-recovery-wrap-v1`; AAD `keyra-vaultkey-v1`, `keyra-rec-v1|<type>|<id>`, `keyra-att-v1|<attachmentId>`; standard base64 with padding.
- Rust output must reproduce `keyra-server/protocol/vectors.json` byte for byte (copied to `src-tauri/tests/fixtures/vectors.json`).
- Ids sent to the server are lowercase hyphenated UUIDs. Existing ids from `crypto.randomUUID()` already are. Legacy attachment ids (32 hex chars) are converted by inserting hyphens 8-4-4-4-12.
- `prefs` record id `00000000-0000-4000-8000-000000000000`; plaintext `{ categories, breaches, settings, updatedAt }` with `settings` limited to `baseCurrency, rates, dateFormat, notifications, notifyTrials, notifyCardExpiry, clipboardClearSeconds`. Every other setting plus `notified`, `lastAutoBackup`, `ratesUpdatedAt` stays device-local.
- Conflict rule exactly as PROTOCOL.md "Conflict rule" (later `updatedAt` wins, equal → server wins, loser's login password into `passwordHistory`, edit beats tombstone; trash `deletedAt` is an ordinary edit).
- Push batches: at most 500 changes and at most 3.5 MB of JSON per request; a single record ciphertext at most 1 MB (records over the limit are reported, not pushed).
- Sync triggers: unlock, window focus, 2 s after each local save, every 60 s while focused, the toolbar sync button.
- Nothing is ever silently lost: the local file is never deleted before a migration/upload has fully succeeded; sign-out is refused while unsynced changes exist (offer export instead).
- No secret (password, keys, tokens, recovery code) is logged, sent to Sentry, or stored in localStorage.
- UI copy in both `src/i18n/tr.ts` (correct Turkish diacritics) and `src/i18n/en.ts`; error codes from the server are translated, never shown raw.
- `pnpm exec tsc --noEmit`, `pnpm exec vitest run`, `cargo test` (in `src-tauri`) and `pnpm build` must pass at the end of every task.

## Review Focus

1. **Linking a local vault with attachments** — every item, folder, collection, subscription and attachment survives the upload, attachments are re-encrypted to the new format, and the local file stays until the server confirmed everything. Pinned in Tasks 4 and 9.
2. **Offline edits on two devices of the same login** — after both sync, one version wins by `updatedAt` and the other password is in `passwordHistory`; nothing disappears. Pinned in Tasks 6 and 7.
3. **Edit on one device, delete on the other** — the edited item comes back on both. Pinned in Tasks 6 and 7.
4. **Session revoked or password changed elsewhere** — the app shows a re-login prompt (cache stays usable offline), never loops or wipes data. Pinned in Tasks 3 and 8.
5. **Device unsynced for > 90 days** — full resync replaces synced state but keeps local unsynced edits and pushes them. Pinned in Task 7.

---

### Task 1: Rust protocol crypto

**Files:**
- Create: `src-tauri/src/account/mod.rs`, `src-tauri/src/account/crypto.rs`, `src-tauri/tests/fixtures/vectors.json` (copy of the server file), `src-tauri/tests/protocol_vectors.rs`
- Modify: `src-tauri/Cargo.toml` (add `hkdf = "0.12"`, `unicode-normalization = "0.1"`), `src-tauri/src/lib.rs` (`mod account;`)

**Interfaces (Produces, `account::crypto`, `pub(crate)` + re-exported for the integration test via `keyra_app_lib::account::crypto`):**
- `struct Kdf { m: u32, t: u32, p: u32 }` (serde, fields `m,t,p`)
- `fn master_key(password: &str, salt: &[u8; 16], kdf: Kdf) -> Result<Zeroizing<[u8;32]>, String>` (NFC first; `p` must be 1 else `"unsupported_kdf"`)
- `fn hkdf32(ikm: &[u8], info: &str) -> Zeroizing<[u8;32]>`; `auth_key`, `wrap_key`, `recovery_auth_key`, `recovery_wrap_key`
- `struct EncBlob { nonce: String, ciphertext: String }` (serde)
- `fn seal(key: &[u8;32], plain: &[u8], aad: &str) -> Result<EncBlob, String>`, `fn seal_with_nonce(...)` (tests only), `fn open(key, &EncBlob, aad) -> Result<Zeroizing<Vec<u8>>, String>` (`"decrypt_failed"`)
- `fn record_aad(kind: &str, id: &str) -> String`, `fn attachment_aad(id: &str) -> String`
- `fn seal_file(file_key: &[u8;32], id: &str, plain: &[u8]) -> Result<Vec<u8>, String>` → `nonce(24) || ct+tag`; `fn open_file(...)`
- `fn format_recovery_code(bytes: &[u8;16]) -> String`, `fn parse_recovery_code(text: &str) -> Result<[u8;16], String>` (`"invalid_recovery_code"`, rules of PROTOCOL.md §3)
- `fn is_uuid(id: &str) -> bool`, `fn hyphenate_legacy_id(hex32: &str) -> Option<String>`

- [ ] **Step 1: Write failing tests** in `src-tauri/tests/protocol_vectors.rs`: every output in `vectors.json` (master, authKey, wrapKey, wrappedVaultKey, recoveryCode string, recoveryAuthKey, recoveryWrapKey, recoveryWrappedVaultKey, unicode NFD entry, sealed item blob) reproduced byte for byte; opening each blob yields its input; recovery code parse accepts lowercase, `O`/`I`/`L` substitutions and spaces, rejects 25/27 symbols and non-zero pad bits; `hyphenate_legacy_id("0123456789abcdef0123456789abcdef") == Some("01234567-89ab-cdef-0123-456789abcdef")`.
- [ ] **Step 2: Run** `cargo test --test protocol_vectors` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** `argon2` with `Params::new(m, t, 1, Some(32))`, Argon2id v0x13. HKDF via `hkdf::Hkdf::<Sha256>::new(None, ikm)`.
- [ ] **Step 4: Run** — Expected: PASS. Also `cargo test` (existing tests stay green).
- [ ] **Step 5: Commit** — `feat(desktop): protocol crypto matching server vectors`

### Task 2: Account cache file and vault session modes

**Files:**
- Create: `src-tauri/src/account/cache.rs`
- Modify: `src-tauri/src/vault.rs` (session gains a mode), `src-tauri/src/hello.rs` (works in both modes), `src-tauri/src/lib.rs` (register commands), `src/lib/api.ts`

**Interfaces:**
- File `account.keyra` in the app data dir, JSON `{ version: 2, server, email, kdf, salt, wrappedVaultKey: EncBlob, nonce, ciphertext }`. `ciphertext` = XChaCha20-Poly1305 of the **cache JSON** (opaque string owned by TS) under `cacheKey = HKDF(vaultKey, "keyra-cache-v1")`, AAD `keyra-cache-v2`. A sibling sealed blob `refresh` (EncBlob under cacheKey, AAD `keyra-refresh-v1`) holds the refresh token so TS never sees it. Atomic writes (tmp + rename) as in `vault.rs`.
- `VaultState` session becomes `enum Mode { Local, Account { vault_key, server, email, session_id, access: Option<(String, Instant)> } }`; `key` stays the file key (vault key for local, cacheKey for account). Existing local commands refuse in account mode with `"wrong_mode"` where they would touch `vault.keyra`.
- Commands: `account_status() -> { exists, unlocked, email, server }`; `account_unlock(password) -> String` (offline: prelogin values are in the file; derive master → wrapKey → unwrap vault key → open cache; `"wrong_password"`); `account_save(cache: String)`; `account_forget()` (deletes `account.keyra`, account attachment dir, Hello key; used by sign-out/delete); `vault_status` gains `mode: "none" | "local" | "account"` (account wins if both files exist — cannot happen after Task 9, but be defined).
- Hello: in account mode `hello_enable` wraps the **vault key**; `hello_unlock` returns the cache JSON. Changing the account password re-wraps (call `hello::rewrap`).
- `KEYRA_DATA_DIR` env var, when set, replaces the app data dir (used to run two app instances side by side for manual sync testing); `vault::data_dir` honours it.
- TS (`src/lib/api.ts`): `api.account.status()`, `.unlock(password)`, `.save(cache)`, `.forget()`; browser mock keeps an in-memory account so `pnpm dev` works.

- [ ] **Step 1: Write failing Rust unit tests** (`cache.rs`): write + read round trip with a known vault key; wrong password → `wrong_password`; tampered ciphertext → error; refresh token round trip; version 1 file rejected by the v2 reader and vice versa.
- [ ] **Step 2: Run** `cargo test account::cache` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo test` — PASS; `pnpm exec tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): encrypted account cache and session modes`

### Task 3: HTTP client, tokens and auth commands

**Files:**
- Create: `src-tauri/src/account/http.rs`, `src-tauri/src/account/commands.rs`
- Modify: `src-tauri/Cargo.toml` (`reqwest = { version = "0.12", default-features = false, features = ["json", "rustls-tls"] }`), `src-tauri/src/lib.rs`, `src/lib/api.ts`

**Interfaces:**
- `Client { base: Url }` with `call(method, path, body: Option<Value>, auth: bool) -> Result<Value, ApiError>`. Server errors map to `Err("api:<code>")` (e.g. `api:invalid_credentials`); network failures to `"offline"`; 429 to `"api:rate_limited"`. Authenticated calls use the in-memory access token, refresh it when < 60 s left or on a 401, store the rotated refresh token via `cache::write_refresh`, retry once. `invalid_refresh_token` / `session_revoked` → `"session_expired"` (cache kept; TS shows re-login).
- Commands (all async; inputs/outputs serde camelCase):
  - `account_signup_start(server, email, lang)`.
  - `account_signup_finish(server, email, code, password, deviceName, lang, cache) -> { recoveryCode }`: generates salt, vault key, recovery code; derives keys; posts `signup/finish`; on success writes `account.keyra` with `cache` and the refresh token, sets the session. Password < 8 chars → `"password_too_short"`.
  - `account_login(server, email, password, deviceName) -> { status: "ok" } | { status: "2fa", challenge }`. On `ok` it unwraps the vault key, creates a fresh `account.keyra` with cache `""` (TS fills it after the first pull) and sets the session. Keeps the derived wrap key in memory only until 2FA finishes or 5 minutes pass.
  - `account_login_2fa(challenge, code) -> { status: "ok" }`.
  - `account_relogin(password)` for `session_expired`: prelogin + login with the stored email/server, updates salt/kdf/wrappedVaultKey in the file if they changed (password changed on another device — the new password is required then, the old one gives `api:invalid_credentials`).
  - `account_request(method, path, body) -> Value` (authenticated passthrough for `/v1/sync`, `/v1/account*` reads, session revoke).
  - `account_logout()` (POST logout best-effort, then `account_forget`).
  - `account_change_password(current, next)`: re-derives, posts `/v1/account/password`, rewrites file + Hello.
  - `account_rotate_kit(password) -> { recoveryCode }`.
  - `account_2fa_setup(password) -> { secret, uri }`, `account_2fa_enable(code)`, `account_2fa_disable(password, code)`.
  - `account_delete_start()`, `account_delete(password, code)` (then `account_forget`).
  - `account_recover_start(server, email, lang)`, `account_recover_finish(server, email, code, recoveryCode, newPassword, deviceName) -> { recoveryCode }` (verify → unwrap with recovery wrap key → new salt/keys + **new kit** → finish → file + session). Wrong kit or code → `api:invalid_recovery`.
  - `account_delete_request(server, email, code)` (email-only 7-day path).
  - `account_export(path)`: writes a backup = the current `account.keyra` (v2, opens offline with the master password valid at backup time) plus the account attachment files bundled as base64, same container idea as `vault_export`. `vault_import` (local mode) learns to read a v2 backup: password → master → wrap key → vault key → cache key → `data`, then saves it as a normal local v1 vault with converted attachments. This is the spec's "export, sign out, open the export as a local vault" path.
- TS wrappers in `api.account.*` with the same names; mock implementations for `pnpm dev` behave like a tiny in-memory server.

- [ ] **Step 1: Write failing tests.** Rust: `http.rs` unit tests against a local `tiny_http` mock server (already a dependency) covering token refresh on 401 and on expiry, rotated refresh token persisted, `session_revoked` → `session_expired`, error code mapping, `offline` on connection refused, `http://` refused for non-localhost hosts.
- [ ] **Step 2: Run** `cargo test account::http` — FAIL.
- [ ] **Step 3: Implement.** Use one `reqwest::Client` (timeout 30 s, rustls). Device name default: hostname (`std::env::var("COMPUTERNAME")`), max 64 chars.
- [ ] **Step 4: Run** `cargo test` — PASS; `cargo build` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): account HTTP client and auth commands`

### Task 4: Record crypto and attachment commands

**Files:**
- Create: `src-tauri/src/account/records.rs`, `src-tauri/src/account/files.rs`
- Modify: `src-tauri/src/attachments.rs` (local-mode code unchanged; shared helpers only), `src-tauri/src/lib.rs`, `src/lib/api.ts`

**Interfaces:**
- `account_seal_records(records: [{ kind, id, plain }]) -> [{ nonce, ciphertext }]`, `account_open_records(records: [{ kind, id, nonce, ciphertext }]) -> [{ plain } | { error }]` (vault key from the session, AAD `keyra-rec-v1|kind|id`, ids validated with `is_uuid`).
- Account-mode attachment files live in `attachments-account/<uuid>.bin` and are already in wire form (`nonce || ct`, AAD `keyra-att-v1|<id>`, per-file `fileKey`).
  - `account_attachment_add(path) -> { id, name, size, fileKey }` (new uuid, random fileKey, 50 MB limit `file_too_large`).
  - `account_attachment_save(id, fileKey, path)` (downloads first if the file is missing locally).
  - `account_attachment_upload(id)` (reserve with the encrypted size → PUT per API.md, adding the bearer only for the disk target → complete; `api:attachment_exists` on reserve is treated as already uploaded → just complete).
  - `account_attachment_download(id)`, `account_attachment_remove(id, remote: bool)`.
  - `attachments_convert_legacy(ids: [legacyId]) -> [{ legacyId, id, fileKey }]`: in local mode, opens each legacy file with the vault key + legacy AAD and writes the new-format file under the hyphenated id; legacy files are left in place (removed with the local vault in Task 9 only after success).

- [ ] **Step 1: Write failing tests** (Rust units): record seal/open round trip, wrong kind/id → error; file seal matches `seal_file` from Task 1; legacy conversion round trip (seal with legacy format, convert, open with fileKey + new id); upload flow against the `tiny_http` mock (disk target gets bearer, Vercel-style absolute URL does not; reserve → put → complete order; `attachment_exists` path).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Stream the PUT body from the file; never hold more than one attachment in memory.
- [ ] **Step 4: Run** `cargo test` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): record and attachment crypto commands`

### Task 5: Records model (split and join)

**Files:**
- Create: `vitest.config.ts`, `src/lib/sync/records.ts`, `src/lib/sync/records.test.ts`
- Modify: `package.json` (`vitest` dev dependency, `"test": "vitest run"`), `src/lib/types.ts` (`Folder.updatedAt?: string`, `Attachment.fileKey?: string`), `src/lib/defaults.ts` (`migrate` fills `updatedAt` on folders/collections with `createdAt`-like fallback `nowIso()`), `src/lib/store.tsx` + editors that rename folders/collections (set `updatedAt`)

**Interfaces:**
- `type RecordKind = "item" | "folder" | "collection" | "subscription" | "prefs"`; `const PREFS_ID = "00000000-0000-4000-8000-000000000000"`.
- `type PlainRecord = { kind: RecordKind; id: string; plain: string /* JSON */ }`.
- `split(data: VaultData): Map<string, PlainRecord>` keyed `kind:id`. Items and trash both become `item` records (trash entries keep `deletedAt`). `prefs` = `{ categories, breaches, settings: pick(SYNCED_SETTINGS), updatedAt }`. JSON serialisation is canonical (stable key order) so equal content gives equal strings.
- `join(records: Iterable<PlainRecord>, local: VaultData): VaultData` — rebuilds items/trash/folders/collections/subscriptions/categories/breaches/synced settings from records; keeps device-local fields from `local`; runs `migrate` on the result.
- `prefsUpdatedAt` handling: `split` takes `prev: Map<string,string> /* last synced canonical plain */` and gives prefs a new `updatedAt` only when its content (without `updatedAt`) changed.

- [ ] **Step 1: Write failing tests:** split→join round trip equals input for a demo vault (`demoVault()`); device-local settings (`theme`, `font`, `autoBackupDir`, `browserIntegration`, `closeToTray`, `globalShortcut`, `autoUpdate`, `autoBackupDays`, `autoBackupKeep`, `sidebarCollapsed`, `language`, `showIcons`, `autoLockMinutes`, `autoRates`) never appear in any record; trash item round trips with `deletedAt`; canonical JSON identical for objects with different key order; prefs `updatedAt` unchanged when content unchanged, refreshed when a category is added.
- [ ] **Step 2: Run** `pnpm exec vitest run src/lib/sync` — FAIL.
- [ ] **Step 3: Implement.** Decide explicitly (comment in the code) for `language`, `autoLockMinutes`, `showIcons`, `autoRates`: device-local (they are not in PROTOCOL.md's synced list).
- [ ] **Step 4: Run** — PASS; `pnpm exec tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): vault to record mapping`

### Task 6: Conflict resolution

**Files:**
- Create: `src/lib/sync/merge.ts`, `src/lib/sync/merge.test.ts`

**Interfaces:**
- `type Side = { deleted: true } | { deleted: false; plain: string }`.
- `resolve(kind: RecordKind, local: Side, server: Side): { winner: "local" | "server"; plain?: string /* resolved content when not a tombstone */ }` implementing PROTOCOL.md "Conflict rule": tombstone vs edit → edit; both edits → later `updatedAt` instant, equal → server; for `item` logins whose passwords differ, append the loser's password to the winner's `passwordHistory` as `{ password, date: loser.updatedAt }` unless that exact entry already exists; both tombstones → server.
- Unparseable or missing `updatedAt` counts as the epoch.

- [ ] **Step 1: Write failing tests:** later wins (both directions); equal → server; history append and no duplicate on re-resolve; local tombstone vs server edit → server edit; local edit vs server tombstone → local edit (winner `"local"`); trash `deletedAt` treated as an ordinary edit; different-precision timestamps compared as instants.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): conflict rule`

### Task 7: Sync engine

**Files:**
- Create: `src/lib/sync/engine.ts`, `src/lib/sync/engine.test.ts`, `src/lib/sync/fakeServer.ts` (test helper implementing API.md sync semantics in memory: seq, revisions, tombstones, paging 1000, `fullResync`/`resume`, synthetic revision-0 conflicts, 500-change limit)

**Interfaces:**
- Cache JSON (stored via `api.account.save`): `{ v: 1, data: VaultData, cursor: number, synced: Record<key, { revision: number; plain: string | null /* null = tombstone */ }>, pendingUploads: string[] /* attachment ids */ }`.
- `interface Transport { pull(since: number, resume: boolean): Promise<PullResponse>; push(changes: Change[]): Promise<PushResponse>; seal(recs: PlainRecord[]): Promise<EncBlob[]>; open(recs: WireRecord[]): Promise<(string | Error)[]>; uploadAttachment(id: string): Promise<void>; removeAttachment(id: string): Promise<void> }` — production implementation wraps `api.account.*`; tests use `fakeServer` with identity "crypto".
- `sync(state: CacheState, local: VaultData, t: Transport): Promise<{ state: CacheState; data: VaultData; report: { pulled: number; pushed: number; conflicts: number; skipped: string[] } }>`:
  1. Pull pages until `hasMore` false (continuations with `resume=1`); on `fullResync` collect the union and replace `synced` for ids not dirty locally; drop local synced-but-unlisted records unless dirty.
  2. Apply remote records: not dirty locally → take server; dirty → `resolve`.
  3. Diff `split(local)` against `synced` → changes (new: base 0, modified: base = synced revision, removed: tombstone).
  4. Upload pending attachments referenced by changed items before pushing those items; skip (report) items whose attachments failed.
  5. Push in batches (≤ 500 changes, ≤ 3.5 MB JSON); accepted → update `synced`; conflicts → `resolve` and re-push (revision-0 synthetic tombstone → re-push as base 0 when local still has the record); loop until pull and push are both empty or 5 rounds (then report).
  6. Records whose ciphertext would exceed 1 MB are skipped and listed in `report.skipped`.
  7. Attachments removed from items (or items purged from trash) → `removeAttachment` after the item push succeeds.
- Single-flight: concurrent `sync` calls join the running one.

- [ ] **Step 1: Write failing tests** with two simulated devices sharing one `fakeServer`: first sync of a demo vault pushes everything (subscriptions, folders, collections, prefs included); device B pulls and joins to an equal vault; concurrent offline edits of the same login → one winner + history entry on both after two rounds; edit vs delete → item revived on both; 1001-record vault pages correctly; full resync (server `purgedSeq` above cursor) keeps a local unsynced edit and pushes it; 600 changes → two push batches; an oversize record is skipped and reported, others pushed; synthetic revision-0 conflict re-pushed as base 0.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): sync engine`

### Task 8: App and store integration

**Files:**
- Modify: `src/App.tsx` (phases gain account mode), `src/lib/store.tsx` (save path chooses `api.save` vs account cache; exposes `sync: { status: "idle" | "syncing" | "offline" | "error" | "relogin"; lastSyncedAt: number; run(): Promise<void> }`), `src/components/Sidebar.tsx` (footer status line: "Senkronize edildi 2 dk önce" / "Çevrimdışı" / "Senkronizasyon hatası" / "Yeniden giriş gerekli"), `src/pages/vault/VaultPage.tsx` (toolbar sync button calls `sync.run()` and spins), `src/lib/sync/transport.ts` (production Transport)
- Create: `src/components/ReloginDialog.tsx`

**Interfaces / behaviour:**
- In account mode `update` saves the cache (debounced 350 ms as today) and schedules a sync 2 s later; triggers per Global Constraints; 60 s timer only while `document.hasFocus()`.
- `session_expired` → status `relogin` and `ReloginDialog` (password, and 2FA code when asked); data stays editable offline meanwhile.
- `offline` → status `offline`, retry with backoff 15 s → 5 min; no toasts spam (one toast per transition).
- Lock flushes the cache and stops timers; unlock runs a sync.
- Auto backup and manual export keep working in account mode through `account_export` (Task 3); no password is needed because the backup is the already-encrypted cache file.

- [ ] **Step 1: Write failing vitest tests** for the scheduler (`src/lib/sync/schedule.ts`: debounce, focus trigger, backoff sequence, single-flight) using fake timers.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** scheduler + wiring. **Step 4: Run** tests, `tsc`, `pnpm build` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): sync wiring, status and re-login`

### Task 9: Onboarding flows

**Files:**
- Modify: `src/pages/LockScreen.tsx` (first run: "Yerel kasa oluştur" / "Hesapla giriş yap" / "Hesap oluştur"; account unlock screen shows the email and "Parolamı unuttum")
- Create: `src/pages/account/SignUpFlow.tsx` (email → code → master password → recovery kit), `src/pages/account/SignInFlow.tsx` (email + password → optional 2FA → first pull with progress), `src/pages/account/RecoveryFlow.tsx` (email → code + kit → new password → new kit), `src/pages/account/RecoveryKit.tsx` (shows the code, "PDF indir" via `jspdf`, "Kaydettim" checkbox required to continue), `src/lib/account/link.ts` (+ tests)

**Interfaces / behaviour:**
- **Link (local vault → new account)** from Settings or the sign-up flow while a local vault is unlocked: `linkLocalVault(data)` = convert legacy attachments (`attachments_convert_legacy`) → rewrite item attachment entries (`id`, `fileKey`) → `account_signup_finish` with the cache → initial `sync` (uploads attachments and pushes all records) → only then `vault_delete`-equivalent removal of `vault.keyra` and legacy attachment files (new command `vault_retire()` that skips the password check but requires an unlocked account session and a successful sync report with no skipped records). On any failure the local vault stays and the account mode is rolled back (`account_forget`) unless the sync merely partially succeeded — then keep both and show "Aktarım tamamlanmadı, tekrar dene".
- **Join (local vault + existing account)**: after `account_login` with a local vault present, ask: "Bu bilgisayardaki kasayı hesaba aktar" / "Yerel kasayı bırak". Aktar: `importIntoAccount(local, remote)` gives every local item/subscription/collection a new uuid (remapping `folderId`, `collectionIds`, `cardId`, `loginId`), merges folders and collections by name (case-insensitive, trimmed), keeps account prefs (local categories are unioned), converts attachments, then syncs; local file removed only after success. Bırak: local file kept as an export in the app data dir (`vault-left-<stamp>.keyra`) until the user deletes it — never destroyed silently.
- Lock screen in account mode uses `account_unlock`; Hello button works as before.

- [ ] **Step 1: Write failing tests** (`src/lib/account/link.test.ts`): `importIntoAccount` remaps every reference (subscription `cardId`/`loginId`, item `folderId`/`collectionIds`), merges same-name folders, unions categories, creates no duplicate ids, drops nothing; `rewriteAttachments` maps legacy ids to new ids/fileKeys.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** logic + screens. **Step 4: Run** tests, `tsc`, `pnpm build` — PASS.
- [ ] **Step 5: Commit** — `feat(desktop): sign up, sign in, link and recovery flows`

### Task 10: Account settings, sign-out, deletion, copy

**Files:**
- Modify: `src/pages/SettingsPage.tsx` (new `account` section, first in the list), `src/i18n/tr.ts`, `src/i18n/en.ts`, `src/components/Sidebar.tsx` (footer avatar menu: account email, "Çıkış yap")
- Create: `src/pages/account/AccountSection.tsx`, `src/pages/account/TwoFactorDialog.tsx` (QR via `qrcode` + secret text + code confirm), `src/pages/account/DevicesList.tsx`

**Behaviour:**
- Local mode: card "Keyra hesabına bağla" (starts the link flow) with a one-line explanation of sync and the free service.
- Account mode: email, storage used / 100 MB, devices list with "Oturumu kapat" (current device marked), 2FA on/off, "Kurtarma kitini yenile" (password → new kit screen), "Ana parolayı değiştir" (uses `account_change_password`; the old Settings→Security change-password control routes here in account mode), "Çıkış yap" (refused with a dialog when the engine has unsynced changes or pending uploads; offers "Şimdi senkronize et" and "Dışa aktar"), "Hesabı sil" (password + emailed code; explains it is immediate and irreversible).
- Pending deletion banner when `GET /v1/account` returns `deletionScheduledFor`.
- "Kahve ısmarla" link (Buy Me a Coffee, URL constant `BUY_ME_A_COFFEE_URL` in `src/lib/links.ts` with a placeholder value and a TODO for the owner) in Settings and in the About area.
- Every server error code the flows can receive has TR + EN copy (`errors.api.<code>`), plus `offline`, `session_expired`, `password_too_short`, `invalid_recovery_code`, `file_too_large`.

- [ ] **Step 1: Write a failing vitest test** asserting every `api:<code>` listed in a shared `API_ERROR_CODES` array (all codes from `keyra-server/protocol/API.md`) has a TR and an EN message, and that `errorMessage("api:quota_exceeded")` is translated.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** all checks — PASS.
- [ ] **Step 5: Manual verification** (if a keyra-server is reachable locally): sign up against `http://localhost:8787`, add items + an attachment, sign in on a second app data dir (`KEYRA_DATA_DIR` env override added in Task 2 for this purpose), edit on both, sync, verify the conflict outcome. If no server is available, record that in the report.
- [ ] **Step 6: Commit** — `feat(desktop): account settings, sign-out and deletion`
