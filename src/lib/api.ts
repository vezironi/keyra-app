import { invoke } from "@tauri-apps/api/core";
import { disable as autostartDisable, enable as autostartEnable, isEnabled as autostartEnabled } from "@tauri-apps/plugin-autostart";
import { DEMO_PASSWORD, DEMO_STORAGE_KEY, demoVault, isDemo } from "./demo";

export type VaultMode = "none" | "local" | "account";

export interface VaultStatus {
  /** Whether the local vault file (`vault.keyra`) exists. */
  exists: boolean;
  /** Whether a session of either mode is open. */
  unlocked: boolean;
  path: string;
  /** `account` when an account file exists (it wins over a local vault). */
  mode: VaultMode;
  /** Size and modification time (ms) of `vault.keyra` (identifies an imported file); null without it. */
  size?: number | null;
  modifiedMs?: number | null;
}

/** The account cached on this device (`account.keyra`, src-tauri/src/account/cache.rs). */
export interface AccountStatus {
  exists: boolean;
  unlocked: boolean;
  email: string | null;
  server: string | null;
  /** This device's server session id once signed in (marks the current device). */
  sessionId: string | null;
}

/** The hosted Keyra server; self-hosters and development override it per account. */
export const DEFAULT_SERVER = "https://api.keyra.live";

/** Language of the server's mails. */
export type MailLang = "tr" | "en";

/** `account_login` / `account_relogin` / `account_login_2fa`. */
export type LoginResult = { status: "ok" } | { status: "2fa"; challenge: string };

/** A freshly generated recovery kit code (`XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX`); show it once. */
export interface RecoveryKitResult {
  recoveryCode: string;
  /**
   * `false` when the server accepted the kit but writing this device's account file
   * failed: show the kit anyway, then ask the user to sign in again.
   */
  localSaved: boolean;
}

export interface TotpSetup {
  /** Base32 TOTP secret. */
  secret: string;
  /** `otpauth://` URI for the QR code. */
  uri: string;
}

export interface SignupFinishArgs {
  server: string;
  email: string;
  /** The 6-digit code from the mail. */
  code: string;
  password: string;
  /** Defaults to the computer name. */
  deviceName?: string;
  lang?: MailLang;
  /** Initial cache JSON for `account.keyra`. */
  cache: string;
}

export interface RecoverFinishArgs {
  server: string;
  email: string;
  /** The 6-digit code from the mail. */
  code: string;
  /** The printed recovery kit code. */
  recoveryCode: string;
  newPassword: string;
  deviceName?: string;
}

/** Authenticated routes `api.account.request` may call (see src-tauri/src/account/commands.rs). */
export type AccountRequestMethod = "GET" | "POST" | "DELETE";

export interface HelloStatus {
  available: boolean;
  enabled: boolean;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  size: number;
}

/** The five record types of the sync protocol (PROTOCOL.md section 5). */
export type RecordKind = "item" | "folder" | "collection" | "subscription" | "prefs";

/** A record to seal for a push; `plain` is its plaintext JSON. At most 1000 per call. */
export interface RecordToSeal {
  kind: RecordKind;
  id: string;
  plain: string;
}

/** Standard base64; sealed under the vault key with AAD `keyra-rec-v1|<kind>|<id>`. */
export interface SealedRecord {
  nonce: string;
  ciphertext: string;
}

export interface RecordToOpen extends SealedRecord {
  kind: RecordKind;
  id: string;
}

/** One slot per input record; a record that does not open does not fail the batch. */
export type OpenedRecord = { plain: string } | { error: "decrypt_failed" };

/** An account-mode attachment just encrypted into `attachments-account/`; keep `fileKey` in the item's entry. */
export interface AccountAttachmentMeta extends AttachmentMeta {
  fileKey: string;
}

/** An entry of `GET /v1/attachments`. */
export interface RemoteAttachment {
  id: string;
  /** Encrypted bytes. */
  size: number;
  status: "pending" | "complete";
  /** ISO time. */
  createdAt: string;
}

/** A legacy attachment re-encrypted for an account (`attachmentsConvertLegacy`). */
export interface ConvertedAttachment {
  legacyId: string;
  /** A fresh random uuid on every run (never derived from `legacyId`). */
  id: string;
  fileKey: string;
}

/** A legacy attachment that was not converted: `attachment_missing`, `attachment_corrupt`, `file_too_large` or `write_failed:...`. */
export interface SkippedAttachment {
  legacyId: string;
  reason: string;
}

export interface LegacyConversion {
  converted: ConvertedAttachment[];
  skipped: SkippedAttachment[];
}

/** `account.exportTo`: referenced attachments that could not be fetched and are not in the backup. */
export interface AccountExportResult {
  missing: string[];
}

/** `account.backupAuto`: the file written, plus attachments that could not be bundled. */
export interface AccountBackupResult extends AccountExportResult {
  path: string;
}

/** A file an earlier flow left in the data dir (src-tauri/src/account/leftovers.rs). */
export interface Leftover {
  name: string;
  /** `vault-left-*.keyra` (a local vault kept aside) or `account-replaced-*.keyra` (another account's file). */
  kind: "vaultLeft" | "accountReplaced";
  size: number;
  modifiedMs: number | null;
}

/** `GET /v1/account`. */
export interface AccountInfo {
  email: string;
  totpEnabled: boolean;
  storageUsed: number;
  storageQuota: number;
  recordBytes: number;
  recordQuota: number;
  /** ISO time of the earliest deletion (an email-only deletion request), or null. */
  deletionScheduledFor: string | null;
}

/** An entry of `GET /v1/account/sessions`. */
export interface AccountSession {
  id: string;
  deviceName: string;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}

export interface ShellConfig {
  closeToTray: boolean;
  shortcut: string;
  labels: { open: string; search: string; lock: string; quit: string };
}

/** A browser paired with the extension bridge (src-tauri/src/browser.rs). */
export interface BrowserClient {
  id: string;
  name: string;
  createdAt: number;
  lastUsed: number;
}

export const BROWSER_PORT = 47390;

/** The published Chrome Web Store listing for the Keyra browser extension. */
export const CHROME_STORE_URL = "https://chromewebstore.google.com/detail/keyra/gjffghmmielhahajjgildpkpdpeikiha";

export type AutotypeStep = { kind: "text"; value: string } | { kind: "key"; value: "tab" | "enter" };

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * Browser-only stand-in for the Rust backend so the UI can be developed with plain
 * `pnpm dev`. It stores the vault UNENCRYPTED in localStorage and is never used
 * inside the Tauri app.
 */
const mock = {
  // The web demo keeps its sample vault per tab, so closing the tab resets it.
  key: isDemo ? DEMO_STORAGE_KEY : "keyra-dev-vault",
  storage: (): Storage => (isDemo ? sessionStorage : localStorage),
  status(): VaultStatus {
    if (isDemo && this.storage().getItem(this.key) === null) this.write(DEMO_PASSWORD, JSON.stringify(demoVault()));
    const exists = this.storage().getItem(this.key) !== null;
    const mode: VaultMode = !isDemo && mockAccount.read() ? "account" : exists ? "local" : "none";
    return { exists, unlocked: false, path: isDemo ? "sessionStorage (demo)" : "localStorage (dev)", mode };
  },
  read(password: string): string {
    const raw = JSON.parse(this.storage().getItem(this.key) ?? "null");
    if (!raw || raw.password !== password) throw "wrong_password";
    return raw.data;
  },
  write(password: string, data: string) {
    this.storage().setItem(this.key, JSON.stringify({ password, data }));
  },
  password: "",
};

/**
 * The account mock below (`mockAccount`, `mockServer`) exists only in `pnpm dev`
 * (`import.meta.env.DEV`): production and demo builds fold the dev branch away, so no
 * account password is ever written to storage outside dev. The web demo needs no account
 * mock (account flows are hidden there); it gets an inert stand-in with no account.
 */
const DEV_MOCK = import.meta.env.DEV;

/** Dev-only stand-in for `account.keyra`: kept UNENCRYPTED in localStorage, like the mock vault. */
interface MockAccount {
  server: string;
  email: string;
  password: string;
  cache: string;
}

const mockAccount = DEV_MOCK
  ? {
      key: "keyra-dev-account",
      unlocked: false,
      sessionId: null as string | null,
      read(): MockAccount | null {
        return JSON.parse(localStorage.getItem(this.key) ?? "null");
      },
      write(account: MockAccount) {
        localStorage.setItem(this.key, JSON.stringify(account));
      },
    }
  : {
      key: "",
      unlocked: false,
      sessionId: null as string | null,
      read: (): MockAccount | null => null,
      write(_account: MockAccount): void {
        throw "desktop_only";
      },
    };

/** Outside dev: any use of the server mock is `desktop_only`. */
function noMock(): never {
  return new Proxy(
    {},
    {
      get() {
        throw "desktop_only";
      },
    },
  ) as never;
}

/** A wire record as the server stores it (API.md "Sync"). */
interface MockWireRecord {
  id: string;
  type: string;
  revision: number;
  seq: number;
  deleted: boolean;
  keyId: null;
  nonce: string;
  ciphertext: string;
}

interface MockUser {
  password: string;
  kit: string;
  totp: "off" | "pending" | "on";
  seq: number;
  records: Map<string, MockWireRecord>;
}

const MOCK_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Dev-only stand-in for keyra-server, in memory (lost on reload): enough for sign-up,
 * sign-in (with 2FA), recovery and a basic sync in `pnpm dev`. Mailed codes are
 * printed to the console; any 6 digits pass as a TOTP code.
 */
const mockServer = DEV_MOCK
  ? {
      users: new Map<string, MockUser>(),
      codes: new Map<string, string>(),
      challenge: null as null | { id: string; email: string; server: string },

      checkServer(server: string): string {
        const s = server.trim().replace(/\/+$/, "");
        if (!/^https:\/\/[^/?#@]+/.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(s)) throw "invalid_server";
        return s;
      },
      email: (email: string) => email.trim().toLowerCase(),
      mail(email: string, purpose: string) {
        const code = String(Math.floor(100000 + Math.random() * 900000));
        this.codes.set(`${purpose}:${email}`, code);
        console.info(`[dev mock server] ${purpose} code for ${email}: ${code}`);
      },
      spendCode(email: string, purpose: string, code: string) {
        if (this.codes.get(`${purpose}:${email}`) !== code.trim()) return false;
        this.codes.delete(`${purpose}:${email}`);
        return true;
      },
      /** 26 Crockford symbols; the last carries 3 data bits and 2 zero pad bits, like a real kit. */
      newKit(): string {
        const bytes = crypto.getRandomValues(new Uint8Array(26));
        const symbols = Array.from(bytes, (b, i) => CROCKFORD[i === 25 ? (b % 8) * 4 : b % 32]);
        return (symbols.join("").match(/.{1,4}/g) ?? []).join("-");
      },
      sameKit: (a: string, b: string) => {
        const norm = (k: string) => k.toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
        return norm(a) === norm(b);
      },
      user(): MockUser {
        const a = mockAccount.read();
        if (!a || !mockAccount.unlocked) throw "vault_locked";
        // The fake server is in memory: after a page reload it no longer knows the account.
        const u = this.users.get(a.email);
        if (!u) throw "session_expired";
        return u;
      },
      signIn(server: string, email: string, password: string) {
        const prev = mockAccount.read();
        const cache = prev && prev.email === email && prev.server === server ? prev.cache : "";
        mockAccount.write({ server, email, password, cache });
        mockAccount.unlocked = true;
        mockAccount.sessionId = crypto.randomUUID();
      },
      request(method: string, path: string, body: unknown): unknown {
        const u = this.user();
        const [route, query = ""] = path.split("?");
        const params = new URLSearchParams(query);
        if (method === "GET" && route === "/v1/sync") {
          const since = Number(params.get("since") ?? "0");
          const all = [...u.records.values()].sort((x, y) => x.seq - y.seq);
          const full = since === 0 || since > u.seq;
          const records = full ? all.filter((r) => !r.deleted) : all.filter((r) => r.seq > since);
          return { seq: u.seq, fullResync: full, hasMore: false, records };
        }
        if (method === "POST" && route === "/v1/sync") {
          type Change = Omit<MockWireRecord, "revision" | "seq"> & { baseRevision: number };
          const changes = (body as { changes?: Change[] } | undefined)?.changes ?? [];
          const accepted: { id: string; revision: number; seq: number }[] = [];
          const conflicts: MockWireRecord[] = [];
          for (const { baseRevision, ...c } of changes) {
            const stored = u.records.get(c.id);
            if ((stored?.revision ?? 0) !== baseRevision) {
              // A base revision for a record the server lacks gets the synthetic revision-0 tombstone.
              conflicts.push(stored ?? { id: c.id, type: c.type, revision: 0, seq: 0, deleted: true, keyId: null, nonce: "", ciphertext: "" });
              continue;
            }
            const rec: MockWireRecord = { ...c, keyId: null, revision: baseRevision + 1, seq: ++u.seq };
            u.records.set(c.id, rec);
            accepted.push({ id: c.id, revision: rec.revision, seq: rec.seq });
          }
          return { seq: u.seq, accepted, conflicts };
        }
        if (method === "GET" && route === "/v1/account") {
          const a = mockAccount.read()!;
          return { email: a.email, totpEnabled: u.totp === "on", storageUsed: 0, storageQuota: 104857600, recordBytes: 0, recordQuota: 52428800, deletionScheduledFor: null };
        }
        if (method === "GET" && route === "/v1/account/sessions") {
          const now = new Date().toISOString();
          return [{ id: mockAccount.sessionId, deviceName: "Browser (dev)", createdAt: now, lastUsedAt: now, current: true }];
        }
        if (method === "DELETE" && route.startsWith("/v1/account/sessions/")) return {};
        if (method === "GET" && route === "/v1/attachments") return [];
        throw "invalid_request";
      },
      reauth(password: string): MockUser {
        const u = this.user();
        if (u.password !== password) throw "api:invalid_credentials";
        return u;
      },
    }
  : noMock();

/** Browser dev mock only: reversible "sealing" (base64 of UTF-8), never used in the app. */
function mockSeal(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function mockOpen(b64: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export const api = {
  status: (): Promise<VaultStatus> => (isTauri ? invoke("vault_status") : Promise.resolve(mock.status())),

  create: async (password: string, data: string): Promise<void> => {
    if (isTauri) return invoke("vault_create", { password, data });
    if (password.length < 8) throw "password_too_short";
    mock.password = password;
    mock.write(password, data);
  },

  unlock: async (password: string): Promise<string> => {
    if (isTauri) return invoke("vault_unlock", { password });
    const data = mock.read(password);
    mock.password = password;
    return data;
  },

  lock: async (): Promise<void> => {
    if (isTauri) return invoke("vault_lock");
    mock.password = "";
    mockAccount.unlocked = false;
  },

  save: async (data: string): Promise<void> => {
    if (isTauri) return invoke("vault_save", { data });
    mock.write(mock.password, data);
  },

  changePassword: async (current: string, next: string): Promise<void> => {
    if (isTauri) return invoke("vault_change_password", { current, next });
    const data = mock.read(current);
    if (next.length < 8) throw "password_too_short";
    mock.password = next;
    mock.write(next, data);
  },

  exportTo: async (path: string): Promise<void> => {
    if (isTauri) return invoke("vault_export", { path });
    throw "desktop_only";
  },

  /** Permanently deletes the vault after verifying the master password. */
  deleteVault: async (password: string): Promise<void> => {
    if (isTauri) return invoke("vault_delete", { password });
    if (isDemo) throw "demo_disabled";
    mock.read(password);
    localStorage.removeItem(mock.key);
    mock.password = "";
  },

  /**
   * After the local vault moved into an account and a sync reached the server with nothing
   * skipped: deletes `vault.keyra` and only the legacy attachment files of `legacyIds`
   * (32-hex). Needs an open account session; no password.
   */
  vaultRetire: async (legacyIds: string[]): Promise<void> => {
    if (isTauri) return invoke("vault_retire", { legacyIds });
    if (!mockAccount.unlocked) throw "vault_locked";
    localStorage.removeItem(mock.key);
  },

  /** Joining without importing: renames `vault.keyra` to `vault-left-<stamp>.keyra` (kept, never deleted). Returns the path. */
  vaultKeepAside: async (): Promise<string> => {
    if (isTauri) return invoke("vault_keep_aside");
    if (!mockAccount.unlocked) throw "vault_locked";
    const raw = localStorage.getItem(mock.key);
    if (raw === null) throw "read_failed";
    const name = `vault-left-${Math.floor(Date.now() / 1000)}`;
    localStorage.setItem(`${mock.key}:${name}`, raw);
    localStorage.removeItem(mock.key);
    return name;
  },

  /**
   * Clears the clipboard only if it still holds `expected`; the comparison happens in Rust,
   * so the webview never reads the clipboard. Returns whether it cleared.
   */
  clipboardClearIf: async (expected: string): Promise<boolean> => {
    if (isTauri) return invoke("clipboard_clear_if", { expected });
    return false;
  },

  /** Writes a PDF (the recovery kit) to a path from the save dialog. */
  writePdf: async (path: string, bytes: Uint8Array): Promise<void> => {
    if (isTauri) return invoke("write_pdf_file", { path, bytes: Array.from(bytes) });
    throw "desktop_only";
  },

  /** Writes a dated copy of the encrypted vault into `dir`, keeping the newest `keep` copies. */
  backupAuto: async (dir: string, stamp: string, keep: number): Promise<string> => {
    if (isTauri) return invoke("vault_backup_auto", { dir, stamp, keep });
    throw "desktop_only";
  },

  /** Reads a file the user picked, e.g. an export from another password manager. */
  readTextFile: async (path: string): Promise<string> => {
    if (isTauri) return invoke("read_text_file", { path });
    throw "desktop_only";
  },

  helloStatus: async (): Promise<HelloStatus> => (isTauri ? invoke("hello_status") : { available: false, enabled: false }),

  /** Shows a Windows Hello prompt, then stores the vault key for Hello unlock. */
  helloEnable: (message: string): Promise<void> => invoke("hello_enable", { message }),

  helloDisable: (): Promise<void> => invoke("hello_disable"),

  helloUnlock: (message: string): Promise<string> => invoke("hello_unlock", { message }),

  /** Encrypts the file at `path` into the vault's attachment store. */
  attachmentAdd: async (path: string): Promise<AttachmentMeta> => {
    if (isTauri) return invoke("attachment_add", { path });
    throw "desktop_only";
  },

  /** Decrypts an attachment to `path`. */
  attachmentSave: async (id: string, path: string): Promise<void> => {
    if (isTauri) return invoke("attachment_save", { id, path });
    throw "desktop_only";
  },

  attachmentDelete: async (id: string): Promise<void> => {
    if (isTauri) return invoke("attachment_delete", { id });
  },

  /**
   * Local mode: re-encrypts legacy attachments into the account store, each under a fresh id
   * and `fileKey` (legacy files stay). Each run yields new ids: use only the latest successful
   * run's ids and keys; earlier uploads become orphans that reconcile removes.
   */
  attachmentsConvertLegacy: async (ids: string[]): Promise<LegacyConversion> => {
    if (isTauri) return invoke("attachments_convert_legacy", { ids });
    throw "desktop_only";
  },

  /** Tray, close-to-tray and global shortcut preferences. */
  shellConfigure: async (config: ShellConfig): Promise<void> => {
    if (isTauri) return invoke("shell_configure", { config });
  },

  /** Whether Keyra starts (hidden, in the tray) when the user logs in. Kept by the OS, not the vault. */
  autostartStatus: async (): Promise<boolean> => (isTauri ? autostartEnabled() : false),

  autostartSet: async (on: boolean): Promise<void> => {
    if (!isTauri) throw "desktop_only";
    return on ? autostartEnable() : autostartDisable();
  },

  /** Types the steps into the previously active window. */
  autotype: async (steps: AutotypeStep[]): Promise<void> => {
    if (isTauri) return invoke("autotype", { steps });
    throw "desktop_only";
  },

  /** Starts or stops the local server the browser extension talks to. */
  browserConfigure: async (enabled: boolean): Promise<void> => {
    if (isTauri) return invoke("browser_configure", { enabled });
  },

  /** Answers a `browser://request` or `browser://pair` event. */
  browserReply: (id: string, response: { result?: unknown; error?: string }): Promise<void> => invoke("browser_reply", { id, response }),

  browserClients: async (): Promise<BrowserClient[]> => (isTauri ? invoke("browser_clients") : []),

  browserRevoke: (id: string): Promise<void> => invoke("browser_revoke", { id }),

  importFrom: async (path: string, password: string): Promise<string> => {
    if (isTauri) return invoke("vault_import", { path, password });
    throw "desktop_only";
  },

  /** Account mode: the encrypted account cache on this device. */
  account: {
    status: async (): Promise<AccountStatus> => {
      if (isTauri) return invoke("account_status");
      const a = mockAccount.read();
      const unlocked = !!a && mockAccount.unlocked;
      return { exists: !!a, unlocked, email: a?.email ?? null, server: a?.server ?? null, sessionId: unlocked ? mockAccount.sessionId : null };
    },

    /** Offline unlock with the master password; returns the cache JSON. */
    unlock: async (password: string): Promise<string> => {
      if (isTauri) return invoke("account_unlock", { password });
      const a = mockAccount.read();
      if (!a) throw "read_failed";
      if (a.password !== password) throw "wrong_password";
      mockAccount.unlocked = true;
      return a.cache;
    },

    /** Re-encrypts and writes the cache JSON. */
    save: async (cache: string): Promise<void> => {
      if (isTauri) return invoke("account_save", { cache });
      const a = mockAccount.read();
      if (!a || !mockAccount.unlocked) throw "vault_locked";
      mockAccount.write({ ...a, cache });
    },

    /** Removes the account from this device (sign-out / account deletion). */
    forget: async (): Promise<void> => {
      if (isTauri) return invoke("account_forget");
      localStorage.removeItem(mockAccount.key);
      mockAccount.unlocked = false;
      mockAccount.sessionId = null;
    },

    /** Mails a sign-up code. */
    signupStart: async (server: string, email: string, lang: MailLang): Promise<void> => {
      if (isTauri) return invoke("account_signup_start", { server, email, lang });
      mockServer.checkServer(server);
      mockServer.mail(mockServer.email(email), "signup");
    },

    /** Creates the account and signs this device in; returns the recovery kit code. */
    signupFinish: async (args: SignupFinishArgs): Promise<RecoveryKitResult> => {
      if (isTauri) return invoke("account_signup_finish", { ...args });
      if (args.password.length < 8) throw "password_too_short";
      const server = mockServer.checkServer(args.server);
      const email = mockServer.email(args.email);
      if (mockAccount.read()) throw "wrong_mode";
      if (!mockServer.spendCode(email, "signup", args.code)) throw "api:invalid_code";
      if (mockServer.users.has(email)) throw "api:email_taken";
      const kit = mockServer.newKit();
      mockServer.users.set(email, { password: args.password, kit, totp: "off", seq: 0, records: new Map() });
      mockAccount.write({ server, email, password: args.password, cache: args.cache });
      mockAccount.unlocked = true;
      mockAccount.sessionId = crypto.randomUUID();
      return { recoveryCode: kit, localSaved: true };
    },

    /** Signs in; `2fa` means `login2fa` must follow with the authenticator code. */
    login: async (server: string, email: string, password: string, deviceName?: string): Promise<LoginResult> => {
      if (isTauri) return invoke("account_login", { server, email, password, deviceName });
      server = mockServer.checkServer(server);
      email = mockServer.email(email);
      const u = mockServer.users.get(email);
      if (!u || u.password !== password) throw "api:invalid_credentials";
      if (u.totp === "on") {
        mockServer.challenge = { id: crypto.randomUUID(), email, server };
        return { status: "2fa", challenge: mockServer.challenge.id };
      }
      mockServer.signIn(server, email, password);
      return { status: "ok" };
    },

    login2fa: async (challenge: string, code: string): Promise<LoginResult> => {
      if (isTauri) return invoke("account_login_2fa", { challenge, code });
      const c = mockServer.challenge;
      if (!c || c.id !== challenge) throw "api:invalid_challenge";
      if (!/^\d{6}$/.test(code.trim())) throw "api:invalid_code";
      mockServer.challenge = null;
      mockServer.signIn(c.server, c.email, mockServer.users.get(c.email)!.password);
      return { status: "ok" };
    },

    /** Signs in again after `session_expired` (same server and email). */
    relogin: async (password: string): Promise<LoginResult> => {
      if (isTauri) return invoke("account_relogin", { password });
      const a = mockAccount.read();
      if (!a || !mockAccount.unlocked) throw "vault_locked";
      return api.account.login(a.server, a.email, password);
    },

    /** Authenticated passthrough: `/v1/sync`, `GET /v1/account`, `/v1/account/sessions`, `GET /v1/attachments`. */
    request: async <T = unknown>(method: AccountRequestMethod, path: string, body?: unknown): Promise<T> => {
      if (isTauri) return invoke("account_request", { method, path, body: body ?? null });
      return mockServer.request(method, path, body) as T;
    },

    /** Ends the server session (best effort) and removes the account from this device. */
    logout: async (): Promise<void> => {
      if (isTauri) return invoke("account_logout");
      return api.account.forget();
    },

    /** `password_changed_local_failed`: the server took the new password but the file was not updated; force a re-login. */
    changePassword: async (current: string, next: string): Promise<void> => {
      if (isTauri) return invoke("account_change_password", { current, next });
      if (next.length < 8) throw "password_too_short";
      const u = mockServer.reauth(current);
      u.password = next;
      mockAccount.write({ ...mockAccount.read()!, password: next });
    },

    /** Replaces the recovery kit; returns the new code. */
    rotateKit: async (password: string): Promise<RecoveryKitResult> => {
      if (isTauri) return invoke("account_rotate_kit", { password });
      const u = mockServer.reauth(password);
      u.kit = mockServer.newKit();
      return { recoveryCode: u.kit, localSaved: true };
    },

    twoFactorSetup: async (password: string): Promise<TotpSetup> => {
      if (isTauri) return invoke("account_2fa_setup", { password });
      const u = mockServer.reauth(password);
      if (u.totp === "on") throw "api:totp_already_enabled";
      u.totp = "pending";
      const email = mockAccount.read()!.email;
      return { secret: MOCK_TOTP_SECRET, uri: `otpauth://totp/Keyra:${encodeURIComponent(email)}?secret=${MOCK_TOTP_SECRET}&issuer=Keyra` };
    },

    twoFactorEnable: async (code: string): Promise<void> => {
      if (isTauri) return invoke("account_2fa_enable", { code });
      const u = mockServer.user();
      if (u.totp !== "pending") throw u.totp === "on" ? "api:totp_already_enabled" : "api:totp_not_pending";
      if (!/^\d{6}$/.test(code.trim())) throw "api:invalid_code";
      u.totp = "on";
    },

    twoFactorDisable: async (password: string, code: string): Promise<void> => {
      if (isTauri) return invoke("account_2fa_disable", { password, code });
      const u = mockServer.reauth(password);
      if (u.totp !== "on") throw "api:totp_not_enabled";
      if (!/^\d{6}$/.test(code.trim())) throw "api:invalid_code";
      u.totp = "off";
    },

    /** Mails the code `delete` needs. */
    deleteStart: async (): Promise<void> => {
      if (isTauri) return invoke("account_delete_start");
      mockServer.user();
      mockServer.mail(mockAccount.read()!.email, "delete");
    },

    /** Deletes the account immediately, then removes it from this device. */
    delete: async (password: string, code: string): Promise<void> => {
      if (isTauri) return invoke("account_delete", { password, code });
      mockServer.reauth(password);
      const email = mockAccount.read()!.email;
      if (!mockServer.spendCode(email, "delete", code)) throw "api:invalid_code";
      mockServer.users.delete(email);
      return api.account.forget();
    },

    /** Mails a recovery code. */
    recoverStart: async (server: string, email: string, lang: MailLang): Promise<void> => {
      if (isTauri) return invoke("account_recover_start", { server, email, lang });
      mockServer.checkServer(server);
      mockServer.mail(mockServer.email(email), "recovery");
    },

    /** Sets a new password with the kit; returns the NEW kit code (the old one stops working). */
    recoverFinish: async (args: RecoverFinishArgs): Promise<RecoveryKitResult> => {
      if (isTauri) return invoke("account_recover_finish", { ...args });
      if (args.newPassword.length < 8) throw "password_too_short";
      const server = mockServer.checkServer(args.server);
      const email = mockServer.email(args.email);
      const u = mockServer.users.get(email);
      if (!mockServer.spendCode(email, "recovery", args.code) || !u || !mockServer.sameKit(u.kit, args.recoveryCode)) throw "api:invalid_recovery";
      u.password = args.newPassword;
      u.kit = mockServer.newKit();
      u.totp = "off";
      mockServer.signIn(server, email, args.newPassword);
      return { recoveryCode: u.kit, localSaved: true };
    },

    /** Email-only deletion (7 days later), with the code from `recoverStart`. */
    deleteRequest: async (server: string, email: string, code: string): Promise<void> => {
      if (isTauri) return invoke("account_delete_request", { server, email, code });
      mockServer.checkServer(server);
      if (!mockServer.spendCode(mockServer.email(email), "recovery", code)) throw "api:invalid_code";
    },

    /**
     * Writes an account backup (opens later as a local vault via `importFrom`). `ids` are the
     * attachment ids the vault references; ones not on this device are downloaded first.
     */
    exportTo: async (path: string, ids: string[]): Promise<AccountExportResult> => {
      if (isTauri) return invoke("account_export", { path, ids });
      throw "desktop_only";
    },

    /** Seals records under the vault key (`invalid_id`, `invalid_kind`, `batch_too_large`). */
    sealRecords: async (records: RecordToSeal[]): Promise<SealedRecord[]> => {
      if (isTauri) return invoke("account_seal_records", { records });
      if (!mockAccount.unlocked) throw "vault_locked";
      return records.map((r) => ({ nonce: "", ciphertext: mockSeal(`${r.kind}|${r.id}|${r.plain}`) }));
    },

    /** Opens pulled records, one result per input. */
    openRecords: async (records: RecordToOpen[]): Promise<OpenedRecord[]> => {
      if (isTauri) return invoke("account_open_records", { records });
      if (!mockAccount.unlocked) throw "vault_locked";
      return records.map((r) => {
        const prefix = `${r.kind}|${r.id}|`;
        const text = mockOpen(r.ciphertext);
        return text?.startsWith(prefix) ? { plain: text.slice(prefix.length) } : { error: "decrypt_failed" as const };
      });
    },

    /** Encrypts the file at `path` into the account attachment store (new id and `fileKey`). */
    attachmentAdd: async (path: string): Promise<AccountAttachmentMeta> => {
      if (isTauri) return invoke("account_attachment_add", { path });
      throw "desktop_only";
    },

    /** Decrypts an attachment to `path`, downloading it first if it is not on this device. */
    attachmentSave: async (id: string, fileKey: string, path: string): Promise<void> => {
      if (isTauri) return invoke("account_attachment_save", { id, fileKey, path });
      throw "desktop_only";
    },

    /** Uploads a stored attachment (reserve, upload, complete). */
    attachmentUpload: async (id: string): Promise<void> => {
      if (isTauri) return invoke("account_attachment_upload", { id });
      throw "desktop_only";
    },

    /** Downloads an attachment into the account store. */
    attachmentDownload: async (id: string): Promise<void> => {
      if (isTauri) return invoke("account_attachment_download", { id });
      throw "desktop_only";
    },

    /** Deletes the local copy; with `remote` also the server copy (a missing one is fine). */
    attachmentRemove: async (id: string, remote: boolean): Promise<void> => {
      if (isTauri) return invoke("account_attachment_remove", { id, remote });
    },

    /** The account's attachments on the server. */
    attachmentList: async (): Promise<RemoteAttachment[]> => {
      if (isTauri) return invoke("account_attachment_list");
      return mockServer.request("GET", "/v1/attachments", undefined) as RemoteAttachment[];
    },

    /** The attachment files stored on this device (for the stale-copy cleanup). */
    attachmentLocalIds: async (): Promise<{ id: string; modifiedMs: number | null }[]> => {
      if (isTauri) return invoke("account_attachment_local_ids");
      return [];
    },

    /** `vault-left-*.keyra` and `account-replaced-*.keyra` files in the data dir. */
    leftovers: async (): Promise<Leftover[]> => {
      if (isTauri) return invoke("account_leftovers");
      return [];
    },

    /** Deletes one leftover by its exact name (any other name is refused). */
    leftoverDelete: async (name: string): Promise<void> => {
      if (isTauri) return invoke("account_leftover_delete", { name });
      throw "desktop_only";
    },

    /**
     * Automatic account backup: `keyra-account-<utc stamp>.keyra` in `dir`, keeping the newest
     * `keep`; `ids` are the referenced attachments (missing ones are fetched first).
     */
    backupAuto: async (dir: string, keep: number, ids: string[]): Promise<AccountBackupResult> => {
      if (isTauri) return invoke("account_backup_auto", { dir, keep, ids });
      throw "desktop_only";
    },
  },
};

/** Translated error text (see errors.ts); re-exported so callers keep importing it from here. */
export { errorMessage, errorParts } from "./errors";
