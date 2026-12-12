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
 * Writes an automatic backup and returns its timestamp for `lastAutoBackup`. With `account`
 * (account mode) the account cache is exported instead (`keyra-account-<utc stamp>.keyra`,
 * no password needed: the file is already encrypted), and older copies of that pattern
 * beyond `keep` are pruned in Rust; the copies of the former fixed slots
 * (`keyra-auto-account-<n>.keyra`) are left alone.
 */
export async function writeAutoBackup(dir: string, keep: number, account?: { data: VaultData }): Promise<string> {
  if (account) await api.account.backupAuto(dir, keep, attachmentIds(account.data));
  else await api.backupAuto(dir, stamp(), keep);
  return nowIso();
}
