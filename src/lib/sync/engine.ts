/**
 * The sync engine (PROTOCOL.md section 6, API.md "Sync"). Pure with respect to the
 * `Transport`: encryption and HTTP live behind it (`createTransport` in transport.ts; tests
 * use fakeServer.ts). `sync` returns the new cache state and vault; the caller persists them.
 *
 * Model: `synced[key]` is the server record this device last saw for `kind:id` (revision and
 * canonical plain, `null` = tombstone). A key is dirty when the local canonical plain differs
 * from it (absent locally = a local delete). Clean keys take the server's version; dirty keys
 * that the server changed meanwhile go through `resolve` and the result is pushed with
 * `baseRevision` = the server's revision.
 *
 * Crash safety: `synced` only records what the server accepted. If the caller loses the
 * returned state after a push, the next run pulls those records, sees equal content, and
 * converges without pushing or duplicating anything.
 *
 * Callers apply a result only through `rebase(result, current)`, with `current` the vault as
 * it is now: the user may have edited it while the run was in flight, and a joined
 * single-flight call gets a result built from the first caller's vault. `rebase` compares
 * against the run's own snapshot (`result.snapshot`). After persisting the rebased state, the
 * caller deletes the local attachment copies `rebase` lists (`applyRemovals`); the engine
 * never deletes a local-only copy itself.
 */
import type { RemoteAttachment } from "../api";
import type { VaultData } from "../types";
import { resolve, type Side } from "./merge";
import { canonicalJson, join, PREFS_ID, split, type PlainRecord, type RecordKind } from "./records";

export type SyncedEntry = { revision: number; plain: string | null };

export interface CacheState {
  v: 1;
  data: VaultData;
  cursor: number;
  synced: Record<string, SyncedEntry>;
  /** Attachment ids added on this device and not uploaded yet. */
  pendingUploads: string[];
  /**
   * Keys (`kind:id`) of server records the last run could not open or parse. The cursor is
   * held below them so every run retries them; orphan reconcile is skipped while non-empty
   * (their attachments are unknown). Missing in older caches = none.
   */
  undecryptable?: string[];
  /**
   * A leftover local vault was merged into this account but the move did not finish
   * (`joinLocalVault` partial). Settings then offers to complete it instead of importing the
   * same vault again (which would duplicate every item under fresh ids). Kept by sync.
   */
  importedFrom?: ImportMarker;
}

/** Which local vault file was imported (by its size and modification time) and what retiring it needs. */
export interface ImportMarker {
  vaultModifiedMs: number | null;
  vaultSize: number | null;
  /** ISO time of the import. */
  at: string;
  /** Legacy attachment ids converted for the account (deleted with the vault on retire). */
  retireIds: string[];
  /** Legacy attachments left out of the account: then the local vault is never retired. */
  skipped: number;
}

export interface WireRecord {
  id: string;
  type: RecordKind;
  revision: number;
  seq: number;
  deleted: boolean;
  keyId: null;
  nonce: string;
  ciphertext: string;
}

export interface Change {
  id: string;
  type: RecordKind;
  baseRevision: number;
  deleted: boolean;
  keyId: null;
  nonce: string;
  ciphertext: string;
}

export interface PullResponse {
  seq: number;
  fullResync: boolean;
  hasMore: boolean;
  records: WireRecord[];
}

export interface PushResponse {
  seq: number;
  accepted: { id: string; revision: number; seq: number }[];
  conflicts: WireRecord[];
}

export interface EncBlob {
  nonce: string;
  ciphertext: string;
}

export interface Transport {
  pull(since: number, resume: boolean): Promise<PullResponse>;
  push(changes: Change[]): Promise<PushResponse>;
  /** At most 1000 records per call. */
  seal(recs: PlainRecord[]): Promise<EncBlob[]>;
  /** One slot per input (at most 1000): the plain JSON, or an Error (`decrypt_failed`). */
  open(recs: WireRecord[]): Promise<(string | Error)[]>;
  uploadAttachment(id: string): Promise<void>;
  /** Deletes the server copy and the local one. */
  removeAttachment(id: string): Promise<void>;
  /** Deletes only this device's copy (an attachment a pulled change no longer references). */
  removeLocalAttachment(id: string): Promise<void>;
  listAttachments(): Promise<RemoteAttachment[]>;
}

export interface SyncReport {
  /** Pulled records that changed this device's view of the server. */
  pulled: number;
  /** Accepted changes. */
  pushed: number;
  conflicts: number;
  /** `decrypt_failed:<id>`, `invalid_record:<id>`, `too_large:<id>`, `attachment_failed:<id>`, `type_mismatch:<id>`. */
  skipped: string[];
  /** The run stopped before pull and push were both empty (round cap or `error`). */
  incomplete: boolean;
  /** The transport error that stopped the run; the returned state still holds the progress made. */
  error?: string;
}

export interface SyncResult {
  state: CacheState;
  data: VaultData;
  report: SyncReport;
  /** The vault this run started from (the first caller's `local`). */
  snapshot: VaultData;
  /** Attachment ids whose local copy pulled changes made unreferenced (filtered by `rebase`). */
  dropLocal: string[];
  /** Pending ids the run dropped because its vault no longer referenced them. */
  droppedPending: string[];
}

export interface Rebased {
  state: CacheState;
  data: VaultData;
  /** Local attachment copies to delete after persisting (`applyRemovals`). */
  removeLocal: string[];
}

export interface SyncOptions {
  /** Clock for orphan reconcile (ms). */
  now?: () => number;
}

export const MAX_CHANGES = 500;
export const MAX_BATCH_BYTES = 3.5 * 1024 * 1024;
export const MAX_CIPHERTEXT_BYTES = 1024 * 1024;
export const MAX_ROUNDS = 5;
export const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const CRYPTO_BATCH = 1000;
const EPOCH = new Date(0).toISOString();
const PREFS_KEY = `prefs:${PREFS_ID}`;

const keyOf = (kind: RecordKind, id: string) => `${kind}:${id}`;

/**
 * The local records. Prefs that were never synced on this device get `updatedAt` = epoch, so
 * a joining device's defaults lose to the server's prefs instead of overwriting them.
 */
function localRecords(synced: Record<string, SyncedEntry>, data: VaultData): Map<string, PlainRecord> {
  const prev = new Map<string, string>();
  for (const [k, e] of Object.entries(synced)) if (e.plain !== null) prev.set(k, e.plain);
  const recs = split(data, prev);
  if (!synced[PREFS_KEY] || synced[PREFS_KEY].plain === null) {
    const p = recs.get(PREFS_KEY)!;
    recs.set(PREFS_KEY, { ...p, plain: canonicalJson({ ...JSON.parse(p.plain), updatedAt: EPOCH }) });
  }
  return recs;
}

function dirty(key: string, local: PlainRecord | undefined, synced: Record<string, SyncedEntry>): boolean {
  const e = synced[key];
  const lp = local?.plain ?? null;
  return e ? lp !== e.plain : lp !== null;
}

/**
 * The keys (`kind:id`) whose local version differs from what the server last confirmed
 * (absent locally = an unpushed delete). Throws when the vault cannot be split.
 */
export function unsyncedKeys(state: CacheState, data: VaultData): string[] {
  const cur = localRecords(state.synced, data);
  return [...new Set([...cur.keys(), ...Object.keys(state.synced)])].filter((k) => dirty(k, cur.get(k), state.synced));
}

/**
 * True when any record differs from what the server last confirmed, or an upload is pending
 * (sign-out guard). Fails closed: a vault that cannot be split counts as unsynced.
 */
export function hasUnsynced(state: CacheState, data: VaultData): boolean {
  if (state.pendingUploads.length > 0) return true;
  try {
    return unsyncedKeys(state, data).length > 0;
  } catch {
    return true;
  }
}

/** Attachment ids referenced by an item record's plain JSON. */
function attachmentIds(plain: string | null | undefined): string[] {
  if (!plain) return [];
  try {
    const v = JSON.parse(plain) as { attachments?: { id?: unknown }[] };
    return Array.isArray(v.attachments) ? v.attachments.map((a) => a?.id).filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Canonical JSON of a plain that must be a JSON object, or null. */
function canonicalObject(plain: string): string | null {
  try {
    const v: unknown = JSON.parse(plain);
    return v && typeof v === "object" && !Array.isArray(v) ? canonicalJson(v) : null;
  } catch {
    return null;
  }
}

function b64Len(s: string): number {
  return Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

function errorCode(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : "unknown";
}

async function inChunks<T, R>(xs: T[], f: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < xs.length; i += CRYPTO_BATCH) {
    const chunk = xs.slice(i, i + CRYPTO_BATCH);
    const res = await f(chunk);
    if (res.length !== chunk.length) throw new Error("crypto_result_mismatch");
    out.push(...res);
  }
  return out;
}

const running = new WeakMap<Transport, Promise<SyncResult>>();

/**
 * Runs one sync. A call while another runs on the same Transport joins it: it gets the same
 * promise, and its own arguments are ignored (hence `rebase`).
 *
 * Error contract: the promise only rejects on a programming error (e.g. a vault that
 * `split` refuses). Transport failures (network, auth, `record_quota_exceeded`, ...) stop
 * the run and set `report.error` to the error code; the returned state still holds every
 * change the server accepted and every pull applied, so the caller must persist it (via
 * `rebase`) exactly as after a success, show the error, and retry later with backoff.
 * `report.incomplete` is true whenever the run did not end with pull and push both empty:
 * after an error, or after `MAX_ROUNDS` rounds that kept conflicting; local changes then stay
 * dirty and the next sync continues. `report.skipped` lists records left out of this run:
 * a skipped local change (`too_large`, `attachment_failed`, `type_mismatch`, or a dirty key
 * whose server copy did not open) stays dirty, so `hasUnsynced` stays true for it; a server
 * record that did not open or parse (`decrypt_failed`, `invalid_record`) on a key this device
 * has not edited leaves nothing unsynced locally. It is tracked in `state.undecryptable`
 * and retried on every run instead.
 */
export function sync(state: CacheState, local: VaultData, t: Transport, opts: SyncOptions = {}): Promise<SyncResult> {
  const active = running.get(t);
  if (active) return active;
  const p = run(state, local, t, opts).finally(() => {
    if (running.get(t) === p) running.delete(t);
  });
  running.set(t, p);
  return p;
}

async function run(state: CacheState, local: VaultData, t: Transport, opts: SyncOptions): Promise<SyncResult> {
  const synced: Record<string, SyncedEntry> = { ...state.synced };
  const cur = localRecords(synced, local);
  const pending = new Set(state.pendingUploads);
  /** Everything up to `head` has been pulled (and applied, except the `failed` records). */
  let head = state.cursor;
  /** The cursor to store: held below records that did not open (0 after a full resync). */
  let pin: number | null = null;
  /** Keys of records that did not open or parse during this run. */
  const failed = new Set<string>();
  let pulledOnce = false;
  /** Attachment ids a pulled change dropped from a local item: local copies to delete. */
  const dropped = new Set<string>();
  const report: SyncReport = { pulled: 0, pushed: 0, conflicts: 0, skipped: [], incomplete: false };
  const skipped = new Set<string>();
  /** Keys not pushed during this run (undecryptable server copy, too large, attachment upload failed). */
  const blocked = new Set<string>();
  const skip = (key: string, reason: string, id: string) => {
    blocked.add(key);
    skipped.add(`${reason}:${id}`);
  };

  const setSynced = (key: string, revision: number, plain: string | null) => {
    // Revision 0 (the synthetic tombstone) means the server holds nothing for the id.
    if (revision === 0 && plain === null) delete synced[key];
    else synced[key] = { revision, plain };
  };
  const setLocal = (key: string, kind: RecordKind, id: string, plain: string | null) => {
    if (plain === null) cur.delete(key);
    else cur.set(key, { kind, id, plain });
  };

  /**
   * Pending uploads a conflict resolution left unreferenced. Only a user removal may delete
   * the local copy of a pending upload (the only copy): these are dropped from
   * `pendingUploads` but their file is kept (D12; the merge's attachment union makes this
   * rare: only when a side's `attachments` is not an array).
   */
  const conflictKept = new Set<string>();
  const noteDropped = (kind: RecordKind, before: string | null, after: string | null, conflict = false) => {
    if (kind !== "item") return;
    const keep = new Set(attachmentIds(after));
    for (const a of attachmentIds(before)) {
      if (keep.has(a)) continue;
      if (conflict && pending.has(a)) conflictKept.add(a);
      else dropped.add(a);
    }
  };
  /** Ids referenced by any local item (live or trash), plus pending uploads. */
  const referencedIds = () => {
    const refs = new Set(pending);
    for (const r of cur.values()) if (r.kind === "item") for (const a of attachmentIds(r.plain)) refs.add(a);
    return refs;
  };
  /** Pending ids dropped because no local item references them (their local copy goes too). */
  const droppedPending = new Set<string>();

  /**
   * Applies the server's copy of a record (pulled, or returned as a push conflict). Returns
   * "conflict" when a local edit met a different server version, "pulled" when this device's
   * view of the server changed otherwise, "none" for an echo of what it already had.
   */
  const applyServer = (key: string, kind: RecordKind, id: string, revision: number, server: Side): "conflict" | "pulled" | "none" => {
    const e = synced[key];
    const lp = cur.get(key)?.plain ?? null;
    const sp = server.deleted ? null : server.plain;
    if (!dirty(key, cur.get(key), synced)) {
      const seen = !!e && e.revision === revision && e.plain === sp;
      setSynced(key, revision, sp);
      setLocal(key, kind, id, sp);
      noteDropped(kind, lp, sp);
      return seen ? "none" : "pulled";
    }
    // Dirty, but the server still has the revision this edit is based on: the edit stands.
    if (e && e.revision === revision && revision > 0) return "none";
    const res = resolve(kind, lp === null ? { deleted: true } : { deleted: false, plain: lp }, server);
    setSynced(key, revision, sp);
    setLocal(key, kind, id, res.plain ?? null);
    noteDropped(kind, lp, res.plain ?? null, true);
    // First contact (no synced entry, e.g. a joining device) is a merge, not a conflict.
    return e && lp !== sp ? "conflict" : "pulled";
  };
  const count = (r: "conflict" | "pulled" | "none") => {
    if (r === "conflict") report.conflicts++;
    else if (r === "pulled") report.pulled++;
  };

  /**
   * Opens live wire records; undecryptable ones are reported, left out, and pin the cursor
   * (below their seq, or to 0 when they came from a full resync) so the next run retries them.
   */
  const openAll = async (recs: WireRecord[], fullResync: boolean): Promise<Map<WireRecord, Side>> => {
    const fail = (r: WireRecord, reason: string) => {
      failed.add(keyOf(r.type, r.id));
      skip(keyOf(r.type, r.id), reason, r.id);
      const at = fullResync ? 0 : Math.max(0, r.seq - 1);
      pin = pin === null ? at : Math.min(pin, at);
    };
    const sides = new Map<WireRecord, Side>();
    const live = recs.filter((r) => !r.deleted);
    const opened = await inChunks(live, (c) => t.open(c));
    live.forEach((r, i) => {
      const o = opened[i];
      if (typeof o !== "string") {
        fail(r, "decrypt_failed");
        return;
      }
      // Canonical, so it compares equal to this device's own `split` output.
      const plain = canonicalObject(o);
      if (plain === null) {
        fail(r, "invalid_record");
        return;
      }
      sides.set(r, { deleted: false, plain });
    });
    for (const r of recs) if (r.deleted) sides.set(r, { deleted: true });
    return sides;
  };

  const pull = async (): Promise<void> => {
    let since = head;
    let full = false;
    const got = new Map<string, WireRecord>();
    for (;;) {
      const page = await t.pull(since, full);
      if (page.fullResync) {
        // A (re)started full resync: the union of its pages replaces what came before.
        got.clear();
        full = true;
      }
      for (const r of page.records) got.set(keyOf(r.type, r.id), r);
      since = page.seq;
      if (!page.hasMore) break;
    }
    const sides = await openAll([...got.values()], full);
    for (const [key, r] of got) {
      const side = sides.get(r);
      if (side) count(applyServer(key, r.type, r.id, r.revision, side));
    }
    if (full) {
      // Records the server no longer lists are gone, unless edited locally (pushed, and the
      // server answers with its tombstone or a synthetic revision-0 one: the edit wins).
      for (const key of Object.keys(synced)) {
        if (got.has(key) || blocked.has(key)) continue;
        const local = cur.get(key);
        if (local && dirty(key, local, synced)) continue;
        noteDropped(splitKey(key)[0] as RecordKind, cur.get(key)?.plain ?? null, null);
        delete synced[key];
        cur.delete(key);
      }
    }
    head = since;
    pulledOnce = true;
  };

  /** Pushes every dirty key; returns whether another round is needed. */
  const push = async (): Promise<boolean> => {
    type Out = { key: string; kind: RecordKind; id: string; plain: string | null; base: number };
    const outs: Out[] = [];
    for (const key of new Set([...cur.keys(), ...Object.keys(synced)])) {
      if (blocked.has(key)) continue;
      const local = cur.get(key);
      if (!dirty(key, local, synced)) continue;
      const [kind, id] = local ? [local.kind, local.id] : (splitKey(key) as [RecordKind, string]);
      outs.push({ key, kind, id, plain: local?.plain ?? null, base: synced[key]?.revision ?? 0 });
    }

    // Attachments: upload (or confirm: the upload treats `attachment_exists` as done) every
    // pending one a local item references, dirty or not; items using a failed one wait.
    // Pending ids no item references any more are dropped (`rebase` decides about the file).
    const referenced = new Set<string>();
    for (const r of cur.values()) if (r.kind === "item") for (const a of attachmentIds(r.plain)) referenced.add(a);
    const uploadFailed = new Set<string>();
    for (const id of [...pending]) {
      if (!referenced.has(id)) {
        pending.delete(id);
        if (!conflictKept.has(id)) droppedPending.add(id);
        continue;
      }
      try {
        await t.uploadAttachment(id);
        pending.delete(id);
      } catch {
        uploadFailed.add(id);
      }
    }
    const ready = outs.filter((o) => {
      if (o.kind === "item" && attachmentIds(o.plain).some((a) => uploadFailed.has(a))) {
        skip(o.key, "attachment_failed", o.id);
        return false;
      }
      return true;
    });
    if (ready.length === 0) return false;

    const live = ready.filter((o) => o.plain !== null);
    const sealed = await inChunks(live, (c) => t.seal(c.map((o) => ({ kind: o.kind, id: o.id, plain: o.plain! }))));
    const blobs = new Map<Out, EncBlob>();
    live.forEach((o, i) => blobs.set(o, sealed[i]));

    const changes: { out: Out; change: Change }[] = [];
    for (const o of ready) {
      const blob = blobs.get(o);
      if (blob && b64Len(blob.ciphertext) > MAX_CIPHERTEXT_BYTES) {
        skip(o.key, "too_large", o.id);
        continue;
      }
      changes.push({
        out: o,
        change: { id: o.id, type: o.kind, baseRevision: o.base, deleted: !blob, keyId: null, nonce: blob?.nonce ?? "", ciphertext: blob?.ciphertext ?? "" },
      });
    }
    if (changes.length === 0) return false;

    // Batches of at most 500 changes and 3.5 MB of JSON (`{"changes":[...]}`).
    const batches: (typeof changes)[] = [];
    const EMPTY = JSON.stringify({ changes: [] }).length;
    let batch: typeof changes = [];
    let bytes = EMPTY;
    for (const c of changes) {
      const size = JSON.stringify(c.change).length;
      const extra = batch.length > 0 ? size + 1 : size;
      if (batch.length > 0 && (batch.length >= MAX_CHANGES || bytes + extra > MAX_BATCH_BYTES)) {
        batches.push(batch);
        batch = [];
        bytes = EMPTY;
      }
      bytes += batch.length > 0 ? size + 1 : size;
      batch.push(c);
    }
    if (batch.length > 0) batches.push(batch);

    let again = false;
    const removed = new Set<string>();
    for (const b of batches) {
      const byId = new Map(b.map((c) => [c.out.id, c.out]));
      const res = await t.push(b.map((c) => c.change));
      for (const a of res.accepted) {
        const o = byId.get(a.id);
        if (!o) continue;
        const before = synced[o.key]?.plain ?? null;
        setSynced(o.key, a.revision, o.plain);
        report.pushed++;
        if (o.kind === "item") {
          const now = new Set(attachmentIds(o.plain));
          for (const id of attachmentIds(before)) if (!now.has(id)) removed.add(id);
        }
      }
      // Every seq between the cursor and the new one is ours: no need to pull them back.
      if (res.accepted.length > 0 && res.seq === head + res.accepted.length) head = res.seq;
      else if (res.accepted.length > 0) again = true;

      const conflicts = res.conflicts.filter((r) => {
        const o = byId.get(r.id);
        if (!o) return false;
        if (r.type !== o.kind) {
          skip(o.key, "type_mismatch", o.id);
          return false;
        }
        return true;
      });
      if (conflicts.length > 0) {
        again = true;
        const sides = await openAll(conflicts, false);
        for (const r of conflicts) {
          const side = sides.get(r);
          const o = byId.get(r.id)!;
          if (side) count(applyServer(o.key, o.kind, o.id, r.revision, side));
        }
      }
    }

    // Attachments dropped by accepted item changes; failures are left to orphan reconcile.
    const still = referencedIds();
    for (const id of removed) {
      if (still.has(id)) continue;
      try {
        await t.removeAttachment(id);
      } catch {
        /* orphan reconcile retries */
      }
    }
    return again;
  };

  let clean = false;
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await pull();
      if (!(await push())) {
        clean = true;
        break;
      }
    }
  } catch (e) {
    report.error = errorCode(e);
  }
  report.incomplete = !clean;
  // A completed pull re-fetched every record of the previous marker (the cursor was held below them).
  const undecryptable = pulledOnce ? [...failed] : [...new Set([...(state.undecryptable ?? []), ...failed])];

  // Orphan reconcile (API.md): only after a complete, clean run, with every record opened.
  if (clean && undecryptable.length === 0) {
    try {
      const refs = referencedIds();
      const now = (opts.now ?? Date.now)();
      for (const a of await t.listAttachments()) {
        const created = Date.parse(a.createdAt);
        if (refs.has(a.id) || !(now - created > ORPHAN_AGE_MS)) continue;
        try {
          await t.removeAttachment(a.id);
        } catch {
          /* next run */
        }
      }
    } catch {
      /* next run */
    }
  }

  report.skipped = [...skipped];
  const data = join(cur.values(), local);
  const cursor = pin === null ? head : Math.min(pin, head);
  return {
    // Fields the engine doesn't own (e.g. `importedFrom`) carry over.
    state: { ...state, v: 1, data, cursor, synced, pendingUploads: [...pending], undecryptable },
    data,
    report,
    snapshot: local,
    dropLocal: [...dropped],
    droppedPending: [...droppedPending],
  };
}

/** Deletes local attachment copies (`Rebased.removeLocal`) after the caller persisted; errors are ignored. */
export async function applyRemovals(t: Transport, ids: string[]): Promise<void> {
  for (const id of ids) {
    try {
      await t.removeLocalAttachment(id);
    } catch {
      /* a stray local file only */
    }
  }
}

/** Plain for comparing two versions of a key: prefs without `updatedAt` (split stamps it). */
function content(key: string, plain: string | null): string | null {
  if (plain === null || key !== PREFS_KEY) return plain;
  const { updatedAt: _ignored, ...rest } = JSON.parse(plain) as Record<string, unknown>;
  return canonicalJson(rest);
}

/**
 * Applies a sync result to the vault as it is now (`current`), relative to the run's own
 * snapshot (`result.snapshot`, which for a joined call is not the joiner's vault). Per key:
 * - not edited while the run was in flight (`current` = `snapshot`): the result's version;
 * - edited, and the run left the key as it was in `snapshot`: the current version (it is
 *   dirty against `synced`, so the next sync pushes it on the right base revision);
 * - edited, and the run changed it too (a pulled or merged version): `resolve(current,
 *   result)`; it stays dirty when it differs from `synced` and is pushed next time.
 * Deletions on either side are versions like any other (absent = tombstone). Attachments the
 * current vault references but the snapshot did not were added during the run: they join
 * `pendingUploads`, as do pending ids the run dropped that the rebased vault references again.
 * `removeLocal` = the run's dropped ids that the rebased vault (live or trash) and
 * `pendingUploads` no longer reference.
 */
export function rebase(result: SyncResult, current: VaultData): Rebased {
  const synced = result.state.synced;
  const snap = localRecords(synced, result.snapshot);
  const now = localRecords(synced, current);
  const res = localRecords(synced, result.data);
  const out = new Map<string, PlainRecord>();
  for (const key of new Set([...res.keys(), ...now.keys(), ...snap.keys()])) {
    const a = snap.get(key);
    const b = now.get(key);
    const r = res.get(key);
    const ap = a?.plain ?? null;
    const bp = b?.plain ?? null;
    const rp = r?.plain ?? null;
    let pick: PlainRecord | undefined;
    if (content(key, ap) === content(key, bp)) pick = r;
    else if (content(key, ap) === content(key, rp)) pick = b;
    else {
      const kind = (b ?? r ?? a)!.kind;
      const id = (b ?? r ?? a)!.id;
      const side = (p: string | null): Side => (p === null ? { deleted: true } : { deleted: false, plain: p });
      const plain = resolve(kind, side(bp), side(rp)).plain ?? null;
      pick = plain === null ? undefined : { kind, id, plain };
    }
    if (pick) out.set(key, pick);
  }
  const data = join(out.values(), current);
  const pending = new Set(result.state.pendingUploads);
  const before = new Set<string>();
  for (const x of snap.values()) if (x.kind === "item") for (const id of attachmentIds(x.plain)) before.add(id);
  for (const x of now.values()) if (x.kind === "item") for (const id of attachmentIds(x.plain)) if (!before.has(id)) pending.add(id);
  const refs = new Set<string>();
  for (const x of out.values()) if (x.kind === "item") for (const id of attachmentIds(x.plain)) refs.add(id);
  for (const id of result.droppedPending) if (refs.has(id)) pending.add(id);
  for (const id of pending) refs.add(id);
  const removeLocal = [...new Set([...result.dropLocal, ...result.droppedPending])].filter((id) => !refs.has(id));
  return { state: { ...result.state, data, pendingUploads: [...pending] }, data, removeLocal };
}

function splitKey(key: string): [string, string] {
  const i = key.indexOf(":");
  return [key.slice(0, i), key.slice(i + 1)];
}
