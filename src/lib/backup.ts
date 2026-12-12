import { api } from "./api";
import { nowIso } from "./format";
import type { VaultData } from "./types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** File-name-safe local timestamp, e.g. 20261011-143005; sorts chronologically. */
function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Due once `days` have passed, with an hour of slack so a daily backup doesn't drift later each day. */
export function backupDue(days: number, dir: string, last: string): boolean {
  if (!days || !dir) return false;
  return !last || Date.now() - new Date(last).getTime() >= days * DAY - HOUR;
}

/** Attachment ids the vault references (live items and trash): what an account backup must bundle. */
export function attachmentIds(data: VaultData): string[] {
  return [...new Set([...data.items, ...data.trash].flatMap((i) => i.attachments.map((a) => a.id)))];
}

/**
 * Account mode: the cache file is already encrypted, so `account_export` needs no password.
 * It cannot prune old copies, so the copies rotate through `keep` fixed names instead
 * (slot = backup period number mod `keep`): at most `keep` files, the oldest overwritten.
 */
function accountBackupPath(dir: string, days: number, keep: number, now = Date.now()): string {
  const slot = Math.floor(now / (Math.max(1, days) * DAY)) % Math.max(1, keep);
  const sep = dir.includes("\\") ? "\\" : "/";
  return `${dir.replace(/[\\/]+$/, "")}${sep}keyra-auto-account-${slot + 1}.keyra`;
}

/**
 * Writes an automatic backup and returns its timestamp for `lastAutoBackup`. With `account`
 * (account mode) the account cache is exported instead of the local vault file.
 */
export async function writeAutoBackup(dir: string, keep: number, account?: { data: VaultData; days: number }): Promise<string> {
  if (account) await api.account.exportTo(accountBackupPath(dir, account.days, keep), attachmentIds(account.data));
  else await api.backupAuto(dir, stamp(), keep);
  return nowIso();
}
