import { t, tDynamic } from "@/i18n";

/**
 * Every error code keyra-server can answer (`{ "error": "<code>" }`), exactly as listed in
 * keyra-server/protocol/API.md. Rust reports them as `api:<code>`; each has TR and EN copy
 * under `errors.api.<code>` (errors.test.ts checks it). Keep in step with API.md.
 */
export const API_ERROR_CODES = [
  // Everywhere
  "invalid_request",
  "invalid_email",
  "unauthorized",
  "not_found",
  "payload_too_large",
  "attachment_too_large",
  "rate_limited",
  "internal_error",
  // Auth, recovery
  "invalid_code",
  "email_taken",
  "invalid_credentials",
  "invalid_challenge",
  "invalid_refresh_token",
  "session_revoked",
  "invalid_recovery",
  "invalid_recovery_token",
  // Account, 2FA
  "totp_already_enabled",
  "totp_not_pending",
  "totp_not_enabled",
  // Sync
  "invalid_prefs_id",
  "duplicate_id",
  "invalid_id",
  "record_quota_exceeded",
  // Attachments
  "attachment_exists",
  "quota_exceeded",
  "upload_incomplete",
  "invalid_signature",
] as const;

/** `api:<code>` values the desktop client produces itself (src-tauri/src/account/http.rs). */
export const CLIENT_API_CODES = ["invalid_response", "response_too_large", "unknown"] as const;

/** Local (non-server) codes the account flows show. */
export const LOCAL_ERROR_CODES = [
  "offline",
  "session_expired",
  "password_too_short",
  "invalid_recovery_code",
  "file_too_large",
  "password_changed_local_failed",
  // Crypto and record codes from src-tauri (crypto.rs, files.rs, records.rs).
  "kdf_failed",
  "invalid_file_key",
  "decrypt_failed",
  "batch_too_large",
  "invalid_kind",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** A translated error, plus the raw server code when it has no copy of its own (shown small). */
export interface ErrorParts {
  text: string;
  code?: string;
}

/**
 * The backend reports errors as stable codes (`wrong_password`, `write_failed:<os detail>`,
 * `api:<server code>`), translated here so messages follow the UI language. A server code
 * is never shown raw: an unknown one (`api:http_502`, a code newer than this app) becomes
 * the generic message with the code beside it.
 */
export function errorParts(e: unknown): ErrorParts {
  const raw = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  if (!raw) return { text: t("errors.unknown") };
  const [code, ...rest] = raw.split(":");
  const detail = rest.join(":").trim();
  if (code === "api") {
    const text = detail ? tDynamic(`errors.api.${detail}`, "") : "";
    return text ? { text } : { text: t("errors.api.unknown"), code: detail || undefined };
  }
  const text = tDynamic(`errors.${code}`, "");
  if (!text) return { text: raw };
  return { text: detail ? `${text}: ${detail}` : text };
}

/** `errorParts` as one line: the unknown server code goes in parentheses. */
export function errorMessage(e: unknown): string {
  const { text, code } = errorParts(e);
  return code ? `${text} (${code})` : text;
}
