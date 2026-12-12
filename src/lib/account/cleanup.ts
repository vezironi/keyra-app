import type { VaultData } from "../types";

/** A local file in `attachments-account/` (`account_attachment_local_ids`). */
export interface LocalAttachment {
  id: string;
  /** Last modification (ms since epoch); `null` when the OS could not tell. */
  modifiedMs: number | null;
}

/** Files younger than this may belong to a flow still in progress (an add, a link, a join). */
export const STALE_LOCAL_MS = 24 * 60 * 60 * 1000;

/**
 * Local attachment copies nothing needs any more (left by an abandoned link or join, or a
 * crash between a sync and its removals): referenced by no item, live or in the trash, not
 * waiting for an upload, and older than 24 hours. Nothing is picked while some server record
 * could not be opened (`undecryptable`): its attachments are unknown. Only local copies are
 * meant; the server copies are orphan reconcile's business.
 */
export function staleLocalAttachments(local: LocalAttachment[], data: VaultData, pendingUploads: string[], now: number, undecryptable: string[] = []): string[] {
  if (undecryptable.length > 0) return [];
  const keep = new Set(pendingUploads);
  for (const item of [...data.items, ...data.trash]) for (const a of item.attachments) keep.add(a.id);
  return local.filter((f) => !keep.has(f.id) && f.modifiedMs !== null && now - f.modifiedMs > STALE_LOCAL_MS).map((f) => f.id);
}
