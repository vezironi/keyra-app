import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api } from "@/lib/api";
import { attachmentIds } from "@/lib/backup";
import { todayKey } from "@/lib/format";
import type { VaultData } from "@/lib/types";
import { t } from "@/i18n";

/**
 * Account mode: asks where to save, writes pending edits, then exports an account backup
 * (opens later as a local vault). `null` when the user cancelled; otherwise the number of
 * referenced attachments that could not be included.
 */
export async function exportAccountBackup(data: VaultData, saveNow: () => Promise<void>): Promise<{ missing: number } | null> {
  const path = await saveDialog({
    defaultPath: `keyra-${t("settings.backup.fileSlug")}-${todayKey()}.keyra`,
    filters: [{ name: t("settings.backup.fileType"), extensions: ["keyra"] }],
  });
  if (!path) return null;
  await saveNow();
  const { missing } = await api.account.exportTo(path, attachmentIds(data));
  return { missing: missing.length };
}
