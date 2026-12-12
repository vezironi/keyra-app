/**
 * End-to-end check against a real keyra-server on localhost (not run by default).
 *
 *   KEYRA_E2E_SERVER=http://127.0.0.1:8787 KEYRA_E2E_MAILBOX=<mail sink .jsonl> pnpm exec vitest run src/lib/sync/server.e2e.test.ts
 *
 * The mailbox is a file of JSON lines `{ to, subject, text }` the server's mailer writes
 * (a dev mail sink); emailed codes are read from it. Two simulated devices run the real sync
 * engine over the real HTTP protocol (API.md). Crypto is a test stand-in: the server is
 * zero-knowledge, so it only sees opaque base64 of the right shapes; the byte-exact crypto is
 * covered by the Rust vector tests. Only loopback servers are accepted.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { emptyVault } from "../defaults";
import type { LoginItem, VaultData } from "../types";
import { API_ERROR_CODES, CLIENT_API_CODES } from "../errors";
import { generateTotp, parseTotp } from "../totp";
import { freshCache } from "./cache";
import { applyRemovals, hasUnsynced, rebase, sync, type CacheState, type Change, type PullResponse, type PushResponse, type Transport, type WireRecord } from "./engine";
import { canonicalJson } from "./records";

const SERVER = process.env.KEYRA_E2E_SERVER ?? "";
const MAILBOX = process.env.KEYRA_E2E_MAILBOX ?? "";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const wrapped = () => ({ nonce: b64(rand(24)), ciphertext: b64(rand(48)) });
const KDF = { m: 65536, t: 3, p: 1 };

/** Every error code the server answered during the run (checked against API_ERROR_CODES). */
const seenCodes = new Set<string>();

async function call<T = unknown>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const res = await fetch(SERVER + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const code = typeof json.error === "string" ? json.error : `http_${res.status}`;
    seenCodes.add(code);
    throw `api:${code}`;
  }
  return json as T;
}

/** The 6-digit code in the newest mail to `email` after `skip` earlier ones. */
function mailCode(email: string, skip: number): string {
  const mails = readFileSync(MAILBOX, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { to: string; subject: string; text: string })
    .filter((m) => m.to === email);
  const m = mails[skip];
  if (!m) throw new Error(`no mail #${skip} for ${email}`);
  const code = m.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`no code in mail "${m.subject}"`);
  return code;
}
const mailCount = (email: string) =>
  readFileSync(MAILBOX, "utf8")
    .split("\n")
    .filter((l) => l && (JSON.parse(l) as { to: string }).to === email).length;

interface Tokens {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

/** A simulated device: session, local attachment store, cache and vault. */
class Device {
  files = new Map<string, Uint8Array>();
  state: CacheState;
  data: VaultData;
  constructor(
    public name: string,
    public tokens: Tokens,
  ) {
    this.data = emptyVault();
    this.state = freshCache(this.data);
  }

  transport(): Transport {
    const token = () => this.tokens.accessToken;
    return {
      pull: (since, resume) => call<PullResponse>("GET", `/v1/sync?since=${since}${resume ? "&resume=1" : ""}`, undefined, token()),
      push: (changes: Change[]) => call<PushResponse>("POST", "/v1/sync", { changes }, token()),
      seal: async (recs) => recs.map((r) => ({ nonce: b64(rand(24)), ciphertext: b64(new TextEncoder().encode(`${r.kind}|${r.id}|${r.plain}`)) })),
      open: async (recs: WireRecord[]) =>
        recs.map((r) => {
          const text = Buffer.from(r.ciphertext, "base64").toString("utf8");
          const prefix = `${r.type}|${r.id}|`;
          return text.startsWith(prefix) ? text.slice(prefix.length) : new Error("decrypt_failed");
        }),
      uploadAttachment: async (id) => {
        const bytes = this.files.get(id);
        if (!bytes) throw "attachment_missing";
        let target: { upload: { url: string; method: string; headers: Record<string, string> } };
        try {
          target = await call("POST", "/v1/attachments", { id, size: bytes.length }, token());
        } catch (e) {
          if (e === "api:attachment_exists") return void (await call("POST", `/v1/attachments/${id}/complete`, undefined, token()));
          throw e;
        }
        const url = new URL(target.upload.url);
        // Never send anything off the loopback server; the bearer only to the API origin.
        expect(url.origin).toBe(new URL(SERVER).origin);
        const put = await fetch(url, { method: "PUT", headers: { ...target.upload.headers, "content-type": "application/octet-stream", authorization: `Bearer ${token()}` }, body: new Blob([bytes.slice().buffer]) });
        expect(put.status).toBe(204);
        await call("POST", `/v1/attachments/${id}/complete`, undefined, token());
      },
      removeAttachment: async (id) => {
        await call("DELETE", `/v1/attachments/${id}`, undefined, token()).catch((e) => {
          if (e !== "api:not_found") throw e;
        });
        this.files.delete(id);
      },
      removeLocalAttachment: async (id) => void this.files.delete(id),
      listAttachments: () => call("GET", "/v1/attachments", undefined, token()),
    };
  }

  /** One sync the way the store runs it: engine, rebase onto the current vault, removals. */
  async sync(): Promise<void> {
    const t = this.transport();
    const r = await sync(this.state, this.data, t);
    expect(r.report.error, `${this.name} sync error`).toBeUndefined();
    expect(r.report.skipped, `${this.name} skipped`).toEqual([]);
    const rb = rebase(r, this.data);
    this.state = rb.state;
    this.data = rb.data;
    await applyRemovals(t, rb.removeLocal);
  }

  item(id: string): LoginItem {
    const i = this.data.items.find((x) => x.id === id);
    if (!i || i.type !== "login") throw new Error(`${this.name}: no login ${id}`);
    return i;
  }

  edit(id: string, patch: Partial<LoginItem>) {
    this.data = { ...this.data, items: this.data.items.map((x) => (x.id === id ? ({ ...x, ...patch } as LoginItem) : x)) };
  }
}

function login(id: string, name: string, password: string, at: string, attachments: LoginItem["attachments"] = []): LoginItem {
  return {
    id,
    type: "login",
    name,
    folderId: null,
    collectionIds: [],
    favorite: false,
    notes: "",
    fields: [],
    attachments,
    createdAt: at,
    updatedAt: at,
    username: "alex",
    password,
    urls: ["https://example.com"],
    totp: "",
    passwordUpdatedAt: at,
    passwordHistory: [],
  };
}

describe.skipIf(!SERVER || !MAILBOX)("e2e against a local keyra-server", () => {
  it("only talks to a loopback server", () => {
    expect(SERVER).toMatch(LOOPBACK);
  });

  it("signs up, syncs two devices with an attachment, resolves conflicts, and runs the account routes", { timeout: 60_000 }, async () => {
    expect(SERVER).toMatch(LOOPBACK);
    const email = `e2e-${Date.now()}@example.com`;
    const authKey = b64(rand(32));

    // ---- sign-up (code from the mail sink) ----
    await call("POST", "/v1/auth/signup/start", { email, lang: "en" });
    const signupCode = mailCode(email, 0);
    await expect(call("POST", "/v1/auth/signup/finish", { email, code: "000000" === signupCode ? "111111" : "000000", kdf: KDF, kdfSalt: b64(rand(16)), authKey, wrappedVaultKey: wrapped(), recoveryAuthKey: b64(rand(32)), recoveryWrappedVaultKey: wrapped(), deviceName: "Device A", lang: "en" })).rejects.toBe("api:invalid_code");
    const tokA = await call<Tokens>("POST", "/v1/auth/signup/finish", { email, code: signupCode, kdf: KDF, kdfSalt: b64(rand(16)), authKey, wrappedVaultKey: wrapped(), recoveryAuthKey: b64(rand(32)), recoveryWrappedVaultKey: wrapped(), deviceName: "Device A", lang: "en" });
    const a = new Device("A", tokA);

    // ---- device A: two logins, one with an attachment ----
    const T0 = "2026-12-12T10:00:00.000Z";
    const ITEM1 = crypto.randomUUID();
    const ITEM2 = crypto.randomUUID();
    const ATT = crypto.randomUUID();
    const fileBytes = new Uint8Array(4096).map((_, i) => (i * 7) % 251);
    a.files.set(ATT, fileBytes);
    a.data = { ...a.data, items: [login(ITEM1, "Mail", "pw-original", T0, [{ id: ATT, name: "scan.pdf", size: 4056, addedAt: T0, fileKey: b64(rand(32)) }]), login(ITEM2, "Bank", "bank-pw", T0)] };
    a.state = { ...a.state, pendingUploads: [ATT] };
    await a.sync();
    expect(a.state.pendingUploads).toEqual([]);
    expect(hasUnsynced(a.state, a.data)).toBe(false);

    const listed = await call<{ id: string; size: number; status: string }[]>("GET", "/v1/attachments", undefined, a.tokens.accessToken);
    expect(listed).toEqual([expect.objectContaining({ id: ATT, size: fileBytes.length, status: "complete" })]);
    const info = await call<{ email: string; storageUsed: number; storageQuota: number; recordBytes: number; totpEnabled: boolean; deletionScheduledFor: string | null }>("GET", "/v1/account", undefined, a.tokens.accessToken);
    expect(info).toMatchObject({ email, storageUsed: fileBytes.length, storageQuota: 104857600, totpEnabled: false, deletionScheduledFor: null });
    expect(info.recordBytes).toBeGreaterThan(0);

    // ---- device B signs in (a second app data dir) and pulls everything ----
    const loginB = await call<Tokens & { wrappedVaultKey: unknown }>("POST", "/v1/auth/login", { email, authKey, deviceName: "Device B" });
    const b = new Device("B", loginB);
    await b.sync();
    expect(b.data.items.map((i) => i.name).sort()).toEqual(["Bank", "Mail"]);
    expect(b.item(ITEM1).attachments).toEqual(a.item(ITEM1).attachments);
    // The attachment downloads through the signed redirect, without the bearer.
    const redirect = await fetch(`${SERVER}/v1/attachments/${ATT}`, { headers: { authorization: `Bearer ${b.tokens.accessToken}` }, redirect: "manual" });
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get("location")!, SERVER);
    expect(location.origin).toBe(new URL(SERVER).origin);
    const blob = new Uint8Array(await (await fetch(location)).arrayBuffer());
    expect(blob).toEqual(fileBytes);

    // ---- conflict: both edit the same login; the later updatedAt wins, the loser's password goes to history ----
    a.edit(ITEM1, { password: "pw-from-A", updatedAt: "2026-12-12T11:00:01.000Z", passwordUpdatedAt: "2026-12-12T11:00:01.000Z" });
    b.edit(ITEM1, { password: "pw-from-B", updatedAt: "2026-12-12T11:00:02.000Z", passwordUpdatedAt: "2026-12-12T11:00:02.000Z" });
    await a.sync(); // accepted first
    await b.sync(); // conflict: B is later and wins; A's password into B's history; re-pushed
    await a.sync(); // A takes the resolved record
    expect(a.item(ITEM1).password).toBe("pw-from-B");
    expect(a.item(ITEM1).passwordHistory).toEqual([{ password: "pw-from-A", date: "2026-12-12T11:00:01.000Z" }]);
    expect(canonicalJson(a.item(ITEM1))).toBe(canonicalJson(b.item(ITEM1)));

    // ---- edit beats tombstone: A deletes ITEM2, B edits it (earlier timestamp even) ----
    a.data = { ...a.data, items: a.data.items.filter((i) => i.id !== ITEM2) };
    b.edit(ITEM2, { notes: "kept by B", updatedAt: "2026-12-12T09:00:00.000Z" });
    await a.sync();
    await b.sync();
    await a.sync();
    expect(a.item(ITEM2).notes).toBe("kept by B");
    for (const d of [a, b]) expect(hasUnsynced(d.state, d.data), d.name).toBe(false);
    expect(canonicalJson(a.data.items.map((i) => i.id).sort())).toBe(canonicalJson(b.data.items.map((i) => i.id).sort()));

    // ---- devices: two sessions, the caller's marked; revoking B ends B's access ----
    const sessions = await call<{ id: string; deviceName: string; current: boolean }[]>("GET", "/v1/account/sessions", undefined, a.tokens.accessToken);
    expect(sessions.map((s) => [s.deviceName, s.current]).sort()).toEqual([
      ["Device A", true],
      ["Device B", false],
    ]);
    await call("DELETE", `/v1/account/sessions/${b.tokens.sessionId}`, undefined, a.tokens.accessToken);
    await expect(call("POST", "/v1/auth/refresh", { refreshToken: b.tokens.refreshToken })).rejects.toMatch(/^api:(invalid_refresh_token|session_revoked)$/);

    // ---- 2FA: setup (re-auth), enable with a code, login needs it, disable with password + code ----
    await expect(call("POST", "/v1/account/2fa/enable", { code: "123456" }, a.tokens.accessToken)).rejects.toBe("api:totp_not_pending");
    const setup = await call<{ secret: string; uri: string }>("POST", "/v1/account/2fa/setup", { authKey }, a.tokens.accessToken);
    expect(setup.uri).toMatch(/^otpauth:\/\/totp\//);
    const totp = parseTotp(setup.uri)!;
    await call("POST", "/v1/account/2fa/enable", { code: await generateTotp(totp) }, a.tokens.accessToken);
    expect((await call<{ totpEnabled: boolean }>("GET", "/v1/account", undefined, a.tokens.accessToken)).totpEnabled).toBe(true);
    const challenge = await call<{ twoFactorRequired: boolean; challenge: string }>("POST", "/v1/auth/login", { email, authKey, deviceName: "Device C" });
    expect(challenge.twoFactorRequired).toBe(true);
    await expect(call("POST", "/v1/account/2fa/disable", { authKey, code: "000000" }, a.tokens.accessToken)).rejects.toBe("api:invalid_code");
    // The next step's code (the server accepts one step of drift and refuses a replayed step).
    await call("POST", "/v1/account/2fa/disable", { authKey, code: await generateTotp(totp, Date.now() + 30_000) }, a.tokens.accessToken);
    await expect(call("POST", "/v1/account/2fa/disable", { authKey, code: "000000" }, a.tokens.accessToken)).rejects.toBe("api:totp_not_enabled");

    // ---- kit rotation, password change ----
    await expect(call("POST", "/v1/account/recovery", { authKey: b64(rand(32)), recoveryAuthKey: b64(rand(32)), recoveryWrappedVaultKey: wrapped() }, a.tokens.accessToken)).rejects.toBe("api:invalid_credentials");
    await call("POST", "/v1/account/recovery", { authKey, recoveryAuthKey: b64(rand(32)), recoveryWrappedVaultKey: wrapped() }, a.tokens.accessToken);
    const newAuthKey = b64(rand(32));
    await call("POST", "/v1/account/password", { currentAuthKey: authKey, kdf: KDF, kdfSalt: b64(rand(16)), authKey: newAuthKey, wrappedVaultKey: wrapped() }, a.tokens.accessToken);
    await expect(call("POST", "/v1/auth/login", { email, authKey, deviceName: "Old" })).rejects.toBe("api:invalid_credentials");

    // ---- email-only deletion request: the banner field, cancelled by a sign-in ----
    const before = mailCount(email);
    await call("POST", "/v1/recovery/start", { email, lang: "en" });
    await call("POST", "/v1/recovery/delete-request", { email, code: mailCode(email, before) });
    const scheduled = await call<{ deletionScheduledFor: string | null }>("GET", "/v1/account", undefined, a.tokens.accessToken);
    expect(Date.parse(scheduled.deletionScheduledFor ?? "")).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    const relogin = await call<Tokens>("POST", "/v1/auth/login", { email, authKey: newAuthKey, deviceName: "Device A" });
    expect((await call<{ deletionScheduledFor: string | null }>("GET", "/v1/account", undefined, relogin.accessToken)).deletionScheduledFor).toBeNull();

    // ---- sign-out ends the session ----
    await call("POST", "/v1/auth/logout", undefined, relogin.accessToken);
    await expect(call("GET", "/v1/account", undefined, relogin.accessToken)).rejects.toBe("api:unauthorized");

    // ---- immediate deletion: mailed code + re-auth; then the account is gone ----
    const beforeDelete = mailCount(email);
    await call("POST", "/v1/account/delete/start", undefined, a.tokens.accessToken);
    await call("POST", "/v1/account/delete", { authKey: newAuthKey, code: mailCode(email, beforeDelete) }, a.tokens.accessToken);
    await expect(call("POST", "/v1/auth/login", { email, authKey: newAuthKey, deviceName: "Gone" })).rejects.toBe("api:invalid_credentials");
    await expect(call("GET", "/v1/account", undefined, a.tokens.accessToken)).rejects.toBe("api:unauthorized");

    // Every error code the server produced has copy.
    for (const code of seenCodes) expect([...API_ERROR_CODES, ...CLIENT_API_CODES], code).toContain(code);
  });
});
