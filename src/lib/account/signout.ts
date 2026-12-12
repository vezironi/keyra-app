import type { VaultData } from "../types";
import { unsyncedKeys, type CacheState } from "../sync/engine";

/** A record sync left out (`SyncInfo.issues`). */
export interface IssueRef {
  id: string;
  reason?: string;
}

/**
 * The sign-out guard. `blocked` while anything on this device is not on the server
 * (unsynced records or pending uploads). `issueOnly` when every blocker belongs to a
 * record the last sync skipped or could not open (`report.skipped` / `state.undecryptable`,
 * so syncing again will not help): then the user may sign out anyway after an explicit
 * confirmation naming `count`. A pending upload counts as an issue when an item that
 * references it is one. A vault that cannot be split blocks (fails closed).
 */
export type SignOutCheck = { blocked: false } | { blocked: true; issueOnly: boolean; count: number };

export function signOutCheck(state: CacheState, data: VaultData, issues: IssueRef[]): SignOutCheck {
  let keys: string[];
  try {
    keys = unsyncedKeys(state, data);
  } catch {
    return { blocked: true, issueOnly: false, count: 1 };
  }
  if (keys.length === 0 && state.pendingUploads.length === 0) return { blocked: false };
  const issueIds = new Set(issues.map((i) => i.id));
  const idOf = (key: string) => key.slice(key.indexOf(":") + 1);
  const blockers = new Set<string>();
  let hard = false;
  for (const k of keys) {
    blockers.add(k);
    if (!issueIds.has(idOf(k))) hard = true;
  }
  for (const att of state.pendingUploads) {
    const owners = [...data.items, ...data.trash].filter((i) => i.attachments.some((a) => a.id === att));
    const owner = owners.find((i) => issueIds.has(i.id));
    if (owner) blockers.add(`item:${owner.id}`);
    else {
      blockers.add(`upload:${att}`);
      hard = true;
    }
  }
  return { blocked: true, issueOnly: !hard, count: blockers.size };
}
