/**
 * Moving a local vault into an account: linking it to a new account (sign-up) or importing
 * it into an existing one (join). Pure apart from the injected `MoveDeps`, so the order of
 * steps is testable: the local vault is only retired (`vault_retire`) after a sync that
 * reached the server with nothing skipped and nothing left to upload. Nothing here deletes
 * local data on a failure.
 */
import type { LegacyConversion, RecoveryKitResult, SkippedAttachment } from "../api";
import type { Attachment, VaultData, VaultItem } from "../types";
import { uid } from "../format";
import { rebase, type CacheState, type ImportMarker, type SyncReport, type SyncResult } from "../sync/engine";

export type { ImportMarker };
import { freshCache, parseCache, serializeCache } from "../sync/cache";
import { normalizeIds, SYNCED_SETTINGS } from "../sync/records";

const LEGACY_ID = /^[0-9a-f]{32}$/;

/** A legacy attachment left out of the account copy, with the file name to show. */
export interface DroppedAttachment extends SkippedAttachment {
  name: string;
}

/** The local vault ready to go into an account. */
export interface PreparedVault {
  /** Server-valid ids, attachment entries pointing at the converted account files. */
  data: VaultData;
  /** New account attachment ids still to upload (`pendingUploads`). */
  uploadIds: string[];
  /** Legacy ids that were converted: only these legacy files are deleted on retire. */
  retireIds: string[];
  /** Legacy attachments that could not be converted (not in the account copy). */
  skipped: DroppedAttachment[];
}

const isLegacy = (a: Attachment) => !a.fileKey && LEGACY_ID.test(a.id);

/** Legacy (local-format) attachment ids referenced by items and trash, once each. */
export function legacyAttachmentIds(data: VaultData): string[] {
  const out = new Set<string>();
  for (const i of [...data.items, ...data.trash]) for (const a of i.attachments) if (isLegacy(a)) out.add(a.id);
  return [...out];
}

/**
 * Points legacy attachment entries at their converted account files (`id`, `fileKey`).
 * Entries that were not converted are dropped from this copy and returned in `dropped`
 * (the legacy files stay with the local vault).
 */
export function rewriteAttachments(data: VaultData, conv: LegacyConversion): { data: VaultData; dropped: DroppedAttachment[] } {
  const converted = new Map(conv.converted.map((c) => [c.legacyId, c]));
  const reasons = new Map(conv.skipped.map((s) => [s.legacyId, s.reason]));
  const dropped = new Map<string, DroppedAttachment>();
  const rewrite = <T extends VaultItem>(item: T): T => {
    if (!item.attachments.some(isLegacy)) return item;
    const attachments: Attachment[] = [];
    for (const a of item.attachments) {
      if (!isLegacy(a)) {
        attachments.push(a);
        continue;
      }
      const c = converted.get(a.id);
      if (c) attachments.push({ ...a, id: c.id, fileKey: c.fileKey });
      else if (!dropped.has(a.id)) dropped.set(a.id, { legacyId: a.id, reason: reasons.get(a.id) ?? "attachment_missing", name: a.name });
    }
    return { ...item, attachments };
  };
  return { data: { ...data, items: data.items.map(rewrite), trash: data.trash.map(rewrite) }, dropped: [...dropped.values()] };
}

/** Normalizes ids and converts legacy attachments (local session required for `convert`). */
export async function prepareLocalVault(data: VaultData, convert: (ids: string[]) => Promise<LegacyConversion>): Promise<PreparedVault> {
  const norm = normalizeIds(data);
  const legacy = legacyAttachmentIds(norm);
  const conv = legacy.length ? await convert(legacy) : { converted: [], skipped: [] };
  const { data: out, dropped } = rewriteAttachments(norm, conv);
  const used = new Set(legacy);
  const converted = conv.converted.filter((c) => used.has(c.legacyId));
  return { data: out, uploadIds: converted.map((c) => c.id), retireIds: converted.map((c) => c.legacyId), skipped: dropped };
}

const nameKey = (name: string) => name.trim().toLocaleLowerCase();

/**
 * The local vault imported into an account's vault (`remote`, as pulled). Every local item,
 * trash entry, subscription and collection gets a new uuid; folders and collections whose
 * name matches an account one (case-insensitive, trimmed) are merged into it, the others are
 * added under new ids. References (`folderId`, `collectionIds`, `cardId`, `loginId`, breach
 * keys, reminder keys) follow. The account's records and synced prefs are kept as they are;
 * local categories are unioned in; device-local fields and settings stay this device's.
 */
export function importIntoAccount(local: VaultData, remote: VaultData): VaultData {
  const folderMap = new Map<string, string>();
  const collectionMap = new Map<string, string>();
  const itemMap = new Map<string, string>();
  const subMap = new Map<string, string>();

  const merge = <T extends { id: string; name: string }>(mine: T[], theirs: T[], map: Map<string, string>): T[] => {
    const byName = new Map(theirs.map((x) => [nameKey(x.name), x.id]));
    const added: T[] = [];
    for (const x of mine) {
      const match = byName.get(nameKey(x.name));
      if (match) {
        map.set(x.id, match);
        continue;
      }
      const id = uid();
      map.set(x.id, id);
      byName.set(nameKey(x.name), id);
      added.push({ ...x, id });
    }
    return added;
  };
  const folders = merge(local.folders, remote.folders, folderMap);
  const collections = merge(local.collections, remote.collections, collectionMap);
  for (const i of [...local.items, ...local.trash]) if (!itemMap.has(i.id)) itemMap.set(i.id, uid());
  for (const s of local.subscriptions) if (!subMap.has(s.id)) subMap.set(s.id, uid());

  const ref = (map: Map<string, string>, id: string | null) => (id === null ? null : (map.get(id) ?? null));
  const item = <T extends VaultItem>(i: T): T => ({
    ...i,
    id: itemMap.get(i.id)!,
    folderId: ref(folderMap, i.folderId),
    collectionIds: [...new Set(i.collectionIds.map((c) => collectionMap.get(c)).filter((c): c is string => !!c))],
  });

  const categories = [...remote.categories];
  const seen = new Set(categories.map(nameKey));
  for (const c of local.categories) {
    if (seen.has(nameKey(c))) continue;
    seen.add(nameKey(c));
    categories.push(c);
  }

  const breaches = { ...remote.breaches };
  for (const [k, v] of Object.entries(local.breaches)) {
    const id = itemMap.get(k);
    if (id) breaches[id] = v;
  }

  const synced = Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, remote.settings[k]]));
  // Device-local top-level flags (`test`: the sample-data vault) stay with the local vault.
  const { test: _test, ...base } = local;
  return {
    ...base,
    items: [...remote.items, ...local.items.map(item)],
    trash: [...remote.trash, ...local.trash.map(item)],
    folders: [...remote.folders, ...folders],
    collections: [...remote.collections, ...collections],
    subscriptions: [...remote.subscriptions, ...local.subscriptions.map((s) => ({ ...s, id: subMap.get(s.id)!, cardId: ref(itemMap, s.cardId), loginId: ref(itemMap, s.loginId) }))],
    categories,
    breaches,
    settings: { ...local.settings, ...synced },
    // `${subscriptionId}:${date}` and `card:${cardId}:${expiry}` reminder keys.
    notified: local.notified.map((n) =>
      n
        .split(":")
        .map((part) => subMap.get(part) ?? itemMap.get(part) ?? part)
        .join(":"),
    ),
  };
}

/** What a move's sync run means for the local vault. */
export type MoveOutcome = "done" | "partial" | "failed";

/**
 * `done`: the run reached the server with nothing skipped, nothing pending and no error.
 * `failed`: nothing reached the server (in this run or an earlier one of the same move).
 * `partial`: anything in between.
 */
export function classify(report: SyncReport, state: CacheState, pushedBefore: boolean): MoveOutcome {
  if (!report.error && !report.incomplete && report.skipped.length === 0 && state.pendingUploads.length === 0) return "done";
  return report.pushed > 0 || pushedBefore ? "partial" : "failed";
}

export interface MoveDeps {
  /** One engine run (`sync(state, data, transport)`). */
  sync: (state: CacheState, data: VaultData) => Promise<SyncResult>;
  /** `account_save`. */
  save: (cache: string) => Promise<void>;
  /** Local attachment copies the run made unreferenced (`applyRemovals`). */
  removeLocal: (ids: string[]) => Promise<void>;
  /** `vault_retire(legacyIds)`: deletes `vault.keyra` and those legacy files. */
  retire: (legacyIds: string[]) => Promise<void>;
  /** `account_forget`: back to the local vault. */
  forget: () => Promise<void>;
}

export interface MoveResult {
  outcome: MoveOutcome;
  state: CacheState;
  data: VaultData;
  /** The sync error (`offline`, `api:...`), when there was one. */
  error?: string;
  /** `done`, but the local vault was kept: attachments were skipped, or retiring it failed. */
  keptLocal?: boolean;
  /** Retiring the local vault failed with this code (the account is fine). */
  retireError?: string;
  /** Something reached the server: a retry can never be `failed`. */
  pushed: boolean;
  /** `failed` with `keepAccount`: the pre-import cache was written back (account and local vault unchanged). */
  restored?: boolean;
  /**
   * `failed` with `keepAccount`, but writing the pre-import cache back failed: nothing was
   * pushed, the merged cache (with its `importedFrom` marker) stays on disk. Reported as
   * `partial` with `pushed: false`, so a retry completes it instead of importing again.
   */
  restoreFailed?: boolean;
}

/** What `vault_status` reports about `vault.keyra`. */
export interface VaultFileInfo {
  exists: boolean;
  size?: number | null;
  modifiedMs?: number | null;
}

/**
 * Whether `vault.keyra` is the file an import came from: size and modification time are
 * both known on both sides and equal. Anything unknown is "not the same", so a different
 * or unidentifiable file is offered as a normal import and never retired by a retry.
 */
export function sameVault(marker: ImportMarker | undefined, file: VaultFileInfo): boolean {
  if (!marker || !file.exists) return false;
  const known = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
  if (!known(marker.vaultSize) || !known(marker.vaultModifiedMs) || !known(file.size) || !known(file.modifiedMs)) return false;
  return marker.vaultSize === file.size && marker.vaultModifiedMs === file.modifiedMs;
}

/** The state without its import marker (the import was completed or set aside). */
export function withoutImport(state: CacheState): CacheState {
  if (!state.importedFrom) return state;
  const { importedFrom: _gone, ...rest } = state;
  return rest;
}

export interface JoinOptions {
  /**
   * The account was already in use on this device (a leftover vault imported from Settings):
   * a `failed` move writes the pre-import cache back instead of forgetting the account.
   */
  keepAccount?: boolean;
  /** Recorded in the merged state, so a partial move is completed later rather than re-imported. */
  marker?: ImportMarker;
  /**
   * The account cache as it was before this move's pull (`AccountPull.original`): what a
   * failed `keepAccount` import writes back. Defaults to the pulled state.
   */
  original?: CacheState;
}

/** What `pullAccount` needs: `load` returns the account cache JSON (`""` = nothing pulled yet). */
export interface PullDeps {
  load: () => Promise<string>;
  sync: MoveDeps["sync"];
  save: MoveDeps["save"];
  removeLocal: MoveDeps["removeLocal"];
}

export interface AccountPull {
  state: CacheState;
  data: VaultData;
  /** The sync error; nothing was written then. */
  error?: string;
  /** The cache this pull started from. */
  original: CacheState;
}

/**
 * The first pull of a sign-in or move. Runs the engine on this device's existing account
 * cache (a same-account cache kept by sign-in or recovery, or the account in use for a
 * leftover import), so unsynced edits and device-local settings survive; a device that has
 * pulled nothing starts from a fresh cache. Writes (and removes local files) only after a
 * run without error. Rejects with `invalid_cache` for an unreadable cache: never read as empty.
 */
export async function pullAccount(deps: PullDeps): Promise<AccountPull> {
  const original = parseCache(await deps.load());
  const r = await deps.sync(original, original.data);
  const rb = rebase(r, original.data);
  if (!r.report.error) {
    await deps.save(serializeCache(rb.state, rb.data));
    await deps.removeLocal(rb.removeLocal);
  }
  return { state: rb.state, data: rb.data, error: r.report.error, original };
}

/**
 * Syncs the account cache, persists the result, and then: `done` retires the local vault
 * (unless attachments were skipped), `failed` forgets the account on this device (the
 * local vault stays), `partial` keeps both for a retry (call again with the returned state).
 */
export async function finishMove(prepared: PreparedVault, state: CacheState, data: VaultData, deps: MoveDeps, pushedBefore = false): Promise<MoveResult> {
  const r = await deps.sync(state, data);
  const rb = rebase(r, data);
  await deps.save(serializeCache(rb.state, rb.data));
  await deps.removeLocal(rb.removeLocal);
  const pushed = pushedBefore || r.report.pushed > 0;
  const outcome = classify(r.report, rb.state, pushedBefore);
  const base = { state: rb.state, data: rb.data, error: r.report.error, pushed };
  if (outcome === "failed") {
    await deps.forget();
    return { ...base, outcome };
  }
  if (outcome === "partial") return { ...base, outcome };
  if (prepared.skipped.length > 0) return { ...base, outcome, keptLocal: true };
  try {
    await deps.retire(prepared.retireIds);
    // Retired: nothing left to complete.
    return { ...base, state: withoutImport(base.state), outcome };
  } catch (e) {
    return { ...base, outcome, keptLocal: true, retireError: typeof e === "string" ? e : "unknown" };
  }
}

export interface LinkStart {
  /** Show it before anything else; with `localSaved: false` the session is still the local one (sign in next). */
  kit: RecoveryKitResult;
  /** The cache sign-up wrote: the state `finishLink` continues from. */
  state: CacheState;
}

/**
 * Links a local vault to a new account, step 1: `signup(cache)` (= `account_signup_finish`
 * with the prepared vault as the cache, converted attachments pending). Returns the kit right
 * away, before any sync or upload, so the one-time code is shown even if the move is then
 * interrupted. A rejected sign-up changes nothing.
 */
export async function linkLocalVault(prepared: PreparedVault, signup: (cache: string) => Promise<RecoveryKitResult>, marker?: ImportMarker): Promise<LinkStart> {
  // The marker makes a vault.keyra stranded by a partial link a "complete the move" in
  // Settings, never a second import that would duplicate every item.
  const state: CacheState = { ...freshCache(prepared.data), pendingUploads: [...prepared.uploadIds], ...(marker ? { importedFrom: marker } : {}) };
  const kit = await signup(serializeCache(state, prepared.data));
  return { kit, state };
}

/**
 * Step 2, after the kit was shown: `finishMove`. Never rejects: an exception is a `partial`
 * result with `pushed` set, because the account may already hold data and a retry must never
 * roll it back with `account_forget`.
 */
export async function finishLink(prepared: PreparedVault, state: CacheState, deps: MoveDeps, pushedBefore = false): Promise<MoveResult> {
  try {
    return await finishMove(prepared, state, state.data, deps, pushedBefore);
  } catch (e) {
    return { outcome: "partial", state, data: state.data, error: typeof e === "string" ? e : "unknown", pushed: true };
  }
}

/**
 * Imports a local vault into an existing account whose vault was just pulled (`remote`).
 * Never rejects: a failure is a `partial` result whose state holds the merged vault, so a
 * retry (`finishMove` on it) pushes the same new ids instead of importing a second copy.
 * With `keepAccount` the device-local settings and fields stay the account's (the vault in
 * use here), not the leftover vault's.
 */
export async function joinLocalVault(prepared: PreparedVault, remoteState: CacheState, remote: VaultData, deps: MoveDeps, opts: JoinOptions = {}): Promise<MoveResult> {
  const merged = importIntoAccount(prepared.data, remote);
  const data: VaultData = opts.keepAccount
    ? {
        ...merged,
        settings: remote.settings,
        lastAutoBackup: remote.lastAutoBackup,
        ratesUpdatedAt: remote.ratesUpdatedAt,
        notified: [...new Set([...remote.notified, ...merged.notified])],
      }
    : merged;
  const original = opts.original ?? remoteState;
  const state: CacheState = { ...remoteState, data, pendingUploads: [...new Set([...remoteState.pendingUploads, ...prepared.uploadIds])], ...(opts.marker ? { importedFrom: opts.marker } : {}) };
  // Nothing reached the server: put the account back exactly as it was before the merge.
  let restoreError: unknown;
  const restore = async () => {
    try {
      await deps.save(serializeCache(original, original.data));
    } catch (e) {
      restoreError = e;
      throw e;
    }
  };
  try {
    const res = await finishMove(prepared, state, data, opts.keepAccount ? { ...deps, forget: restore } : deps);
    if (res.outcome === "failed" && opts.keepAccount) return { ...res, state: original, data: original.data, restored: true };
    return res;
  } catch (e) {
    // Nothing was pushed (a failed run), only the write-back failed: the merged cache is on disk.
    if (restoreError !== undefined) return { outcome: "partial", state, data, error: typeof e === "string" ? e : "unknown", pushed: false, restoreFailed: true };
    return { outcome: "partial", state, data, error: typeof e === "string" ? e : "unknown", pushed: true };
  }
}

/**
 * Settings retry of an import that ended `partial` ("Tekrar dene"): the merged records (with
 * the ids the first attempt gave them) are already in the account cache, so this only syncs
 * (`deps.sync`, the store's run: `clean` when nothing is unsynced, pending or skipped) and then
 * retires the local vault as `finishMove` would. Never imports again. `stillSame` re-reads
 * `vault_status` right before retiring: if `vault.keyra` is no longer (or not provably) the
 * imported file, it is left alone (`changed`).
 */
export async function finishImportRetry(
  marker: ImportMarker,
  deps: { sync: () => Promise<{ clean: boolean }>; stillSame: () => Promise<boolean>; retire: (legacyIds: string[]) => Promise<void> },
): Promise<"done" | "partial" | "keptLocal" | "changed"> {
  const { clean } = await deps.sync();
  if (!clean) return "partial";
  if (marker.skipped > 0) return "keptLocal";
  if (!(await deps.stillSame())) return "changed";
  await deps.retire(marker.retireIds);
  return "done";
}
