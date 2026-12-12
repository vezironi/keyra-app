import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { writeText, clear } from "@tauri-apps/plugin-clipboard-manager";
import type { Page, VaultData, VaultFilter } from "./types";
import { api, errorMessage, isTauri } from "./api";
import { applyRemovals, rebase, sync as runEngine, type CacheState, type ImportMarker, type SyncResult, type Transport } from "./sync/engine";
import { finishImportRetry, sameVault, withoutImport } from "./account/link";
import { createScheduler, type RunOutcome, type Scheduler } from "./sync/schedule";
import { createTransport } from "./sync/transport";
import { serializeCache } from "./sync/cache";
import { canonicalJson } from "./sync/records";
import { createWriteQueue } from "./writeQueue";
import { signOutCheck, type SignOutCheck } from "./account/signout";
import { staleLocalAttachments } from "./account/cleanup";
import { t } from "@/i18n";

export type SaveState = "saved" | "saving" | "error";

export type SyncStatus = "idle" | "syncing" | "offline" | "error" | "relogin";

/** A record left out of sync: `reason` is the engine's code (`decrypt_failed`, `too_large`, ...). */
export interface SyncIssue {
  reason: string;
  id: string;
}

export interface SyncInfo {
  status: SyncStatus;
  /** When a run last finished without an error (ms); 0 = not yet this session. */
  lastSyncedAt: number;
  /** Runs a sync now (or joins the one in flight). Local mode: no-op. */
  run: () => Promise<void>;
  /** Records the last run skipped plus server records this device cannot open. */
  issues: SyncIssue[];
  /** The error code behind `status === "error"`. */
  error: string;
  /** The session's first run has finished (whatever its outcome). */
  firstRunDone: boolean;
  reloginOpen: boolean;
  setReloginOpen: (open: boolean) => void;
  /** Signed in again: back to idle and sync. */
  relogged: () => void;
  /** `session_expired` / `password_changed_local_failed` seen anywhere: stop syncing, ask to sign in. */
  requireRelogin: () => void;
}

/** Account mode: leaving the account on this device (Settings, the sidebar menu, Devices). */
export interface SignOutInfo {
  /** The sign-out dialog (with the guard) is open. */
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Writes pending edits, then whether anything is not on the server yet. */
  check: () => Promise<SignOutCheck>;
  /**
   * Signs out: `POST /v1/auth/logout` (best effort) and `account_forget` (the account file
   * and its attachment store), then the first-run screen. Refused with `unsynced` while the
   * guard blocks, unless `force` (only offered when every blocker is a skipped record). Never
   * touches a local vault file kept aside.
   */
  run: (force?: boolean) => Promise<void>;
  /** The account was deleted (already forgotten by `account_delete`): stop and leave. */
  gone: () => void;
}

export interface Nav {
  page: Page;
  /** Item or subscription to select when the page opens. */
  focusId?: string;
  /** What the vault list shows (vault page only). */
  filter?: VaultFilter;
}

export interface Toast {
  id: number;
  message: string;
  kind: "info" | "success" | "error";
}

interface VaultContextValue {
  data: VaultData;
  update: (fn: (d: VaultData) => VaultData) => void;
  /** Swaps in data that is already persisted (e.g. after restoring a backup). */
  replaceData: (d: VaultData) => void;
  saveState: SaveState;
  /** When the vault was last written to disk (ms). */
  savedAt: number;
  /** Writes pending changes now instead of after the debounce. */
  saveNow: () => Promise<void>;
  /** `account`: the vault is the account cache and syncs. */
  mode: "local" | "account";
  sync: SyncInfo;
  signOut: SignOutInfo;
  nav: Nav;
  navigate: (page: Page, focusId?: string, filter?: VaultFilter) => void;
  back: () => void;
  forward: () => void;
  canBack: boolean;
  canForward: boolean;
  lock: () => void;
  /** Deletes the vault and every setting, then returns to first-run setup. */
  deleteAccount: (password: string) => Promise<void>;
  toast: (message: string, kind?: Toast["kind"]) => void;
  copy: (text: string, label: string) => void;
  openSearch: () => void;
  /** Account mode: an attachment stored on this device that the next sync must upload. */
  addPendingUpload: (id: string) => void;
  /**
   * Local mode: writes pending edits, then leaves the vault for the account flow
   * (`signup` links this vault to a new account, `signin` joins an existing one).
   */
  startAccountFlow: (flow: AccountFlow) => Promise<void>;
  /**
   * Account mode: move the leftover `vault.keyra` into the account. Checks the master
   * password, refuses with `unsynced` while the guard blocks (the import starts from a fresh
   * pull), then leaves the vault for the join import flow.
   */
  importLocal: (accountPassword: string) => Promise<void>;
  /** Account mode: a leftover vault import that ended partial (see `CacheState.importedFrom`). */
  pendingImport: () => ImportMarker | undefined;
  /**
   * Completes that import without importing again: syncs, and once nothing is unsynced,
   * pending or skipped, retires the local vault (unless attachments were left out).
   */
  finishImport: () => Promise<"done" | "partial" | "keptLocal" | "changed">;
  /** Drops that marker (the leftover vault was set aside, or is gone). */
  clearImport: () => Promise<void>;
}

export type AccountFlow = "signup" | "signin";

const VaultContext = createContext<VaultContextValue | null>(null);

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext);
  if (!ctx) throw new Error("useVault outside provider");
  return ctx;
}

interface ProviderProps {
  initial: VaultData;
  /** Account mode: the cache state read at unlock (its `data` is `initial`). */
  account?: CacheState;
  onLock: () => void;
  onDeleted: () => void;
  /** Account mode: signed out or deleted; the account is gone from this device. */
  onSignedOut?: () => void;
  /** Account mode: leave the vault to import the leftover local vault (see `importLocal`). */
  onImportLocal?: (accountPassword: string) => void;
  /** Local mode: open the account flow with the vault as it is now (already saved). */
  onAccountFlow?: (flow: AccountFlow, data: VaultData) => void;
  toast: VaultContextValue["toast"];
  openSearch: () => void;
  children: ReactNode;
}

const RELOGIN_ERRORS = new Set(["session_expired", "password_changed_local_failed"]);

const codeOf = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : "unknown");

/** True for the errors that need the user to sign in again (open the re-login dialog). */
export const needsRelogin = (e: unknown) => RELOGIN_ERRORS.has(codeOf(e));

/** `report.skipped` (`reason:id`) plus `state.undecryptable` (`kind:id`), one entry per id. */
function issuesOf(skipped: string[], undecryptable: string[] = []): SyncIssue[] {
  const out = new Map<string, SyncIssue>();
  for (const s of skipped) {
    const i = s.indexOf(":");
    const id = i < 0 ? s : s.slice(i + 1);
    out.set(id, { reason: i < 0 ? "unknown" : s.slice(0, i), id });
  }
  for (const k of undecryptable) {
    const id = k.slice(k.indexOf(":") + 1);
    if (!out.has(id)) out.set(id, { reason: "decrypt_failed", id });
  }
  return [...out.values()];
}

export function VaultProvider({ initial, account, onLock, onDeleted, onSignedOut, onImportLocal, onAccountFlow, toast, openSearch, children }: ProviderProps) {
  const [data, setData] = useState(initial);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [savedAt, setSavedAt] = useState(() => Date.now());
  // Back/forward history of the pages and vault filters visited this session.
  const [history, setHistory] = useState<{ stack: Nav[]; index: number }>({ stack: [{ page: "vault", filter: { kind: "all" } }], index: 0 });
  const nav = history.stack[history.index];
  /** The vault as it is now (state can lag a render behind; sync results rebase onto this). */
  const dataRef = useRef(initial);
  const pending = useRef<VaultData | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const clipTimer = useRef<number | undefined>(undefined);
  /** Writes run one at a time, in order. */
  const writes = useRef(createWriteQueue());

  // Account mode only.
  const mode = account ? "account" : "local";
  const cacheState = useRef<CacheState | null>(account ?? null);
  const transport = useRef<Transport | null>(null);
  const scheduler = useRef<Scheduler | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [lastSyncedAt, setLastSyncedAt] = useState(0);
  const [issues, setIssues] = useState<SyncIssue[]>(() => issuesOf([], account?.undecryptable));
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  const [syncError, setSyncError] = useState("");
  const [reloginOpen, setReloginOpen] = useState(false);
  /** The last settled status, so a toast fires once per transition, not per retry. */
  const settled = useRef<SyncStatus>("idle");
  /** Set by a re-login error until `relogged()`: no run result may clear it. */
  const reloginNeeded = useRef(false);
  /** The stale local attachment cleanup ran this session. */
  const cleaned = useRef(false);
  const [signOutOpen, setSignOutOpen] = useState(false);

  /**
   * Persists `d`: the local vault file, or the account cache paired with the sync state of
   * this moment (serialized now, so a later rebase cannot pair new state with older data).
   */
  const write = useCallback((d: VaultData) => {
    const st = cacheState.current;
    const json = st ? serializeCache(st, d) : JSON.stringify(d);
    return writes.current.enqueue(() => (st ? api.account.save(json) : api.save(json)));
  }, []);

  /**
   * Writes the pending edit, then waits for every write queued before it (a debounced save
   * may already sit behind a sync run's save). When it resolves everything is on disk, so
   * lock, deleteAccount and saveNow cannot overtake a queued save.
   */
  const flush = useCallback(async () => {
    const snapshot = pending.current;
    pending.current = null;
    if (snapshot) {
      try {
        await write(snapshot);
        setSaveState(pending.current ? "saving" : "saved");
        setSavedAt(Date.now());
        scheduler.current?.afterSave();
      } catch (e) {
        setSaveState("error");
        toast(t("toast.saveFailed", { error: errorMessage(e) }), "error");
      }
    }
    await writes.current.idle();
  }, [toast, write]);

  const update = useCallback(
    (fn: (d: VaultData) => VaultData) => {
      const prev = dataRef.current;
      const next = fn(prev);
      if (next === prev) return;
      dataRef.current = next;
      setData(next);
      pending.current = next;
      setSaveState("saving");
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, 350);
    },
    [flush],
  );

  const replaceData = useCallback((d: VaultData) => {
    window.clearTimeout(timer.current);
    pending.current = null;
    dataRef.current = d;
    setData(d);
    setSaveState("saved");
  }, []);

  const settle = useCallback(
    (next: SyncStatus, error = "") => {
      setSyncStatus(next);
      setSyncError(error);
      if (next !== settled.current) {
        if (next === "offline") toast(t("errors.offline"), "error");
        else if (next === "error") toast(t("sync.failed", { error: errorMessage(error) }), "error");
      }
      // Only explicit actions reach this again while paused, so asking each time is fine.
      if (next === "relogin") {
        reloginNeeded.current = true;
        setReloginOpen(true);
      }
      settled.current = next;
    },
    [toast],
  );

  /**
   * After the session's first complete sync: deletes local attachment copies nothing
   * references (abandoned links or joins, a crash before `applyRemovals`), older than 24 h.
   */
  const removeStaleAttachments = async (tr: Transport) => {
    try {
      const local = await api.account.attachmentLocalIds();
      const st = cacheState.current;
      if (!st || transport.current !== tr) return;
      const stale = staleLocalAttachments(local, dataRef.current, st.pendingUploads, Date.now(), st.undecryptable);
      for (const id of stale) {
        if (transport.current !== tr) return;
        // Re-checked per file: the vault may have gained a reference meanwhile (a sync, an undo).
        const again = staleLocalAttachments([{ id, modifiedMs: 0 }], dataRef.current, cacheState.current?.pendingUploads ?? [id], Date.now(), cacheState.current?.undecryptable);
        if (again.length) await tr.removeLocalAttachment(id).catch(() => {});
      }
    } catch {
      /* a stray file only; next session tries again */
    }
  };

  /** One engine run: sync, rebase onto the vault as it is now, persist, then drop local copies. */
  const runSync = async (): Promise<RunOutcome> => {
    const tr = transport.current;
    const st = cacheState.current;
    if (!tr || !st) return "stop";
    setSyncStatus("syncing");
    let r: SyncResult;
    try {
      r = await runEngine(st, dataRef.current, tr);
    } catch (e) {
      if (transport.current !== tr) return "stop";
      if (reloginNeeded.current) {
        setSyncStatus("relogin");
        return "stop";
      }
      settle("error", codeOf(e));
      return "retry";
    }
    // Locked (or remounted) meanwhile: drop the result; the next run converges from the server.
    if (transport.current !== tr) return "stop";

    const rb = rebase(r, dataRef.current);
    cacheState.current = rb.state;
    if (canonicalJson(rb.data) !== canonicalJson(dataRef.current)) {
      dataRef.current = rb.data;
      setData(rb.data);
      // A debounced save still queued must write the rebased vault, not the older one.
      if (pending.current) pending.current = rb.data;
    }
    try {
      await write(dataRef.current);
      // Locked while saving: the vault is closed, so leave the local copies alone.
      if (transport.current !== tr) return "stop";
      await applyRemovals(tr, rb.removeLocal);
    } catch (e) {
      if (transport.current !== tr) return "stop";
      setSaveState("error");
      toast(t("toast.saveFailed", { error: errorMessage(e) }), "error");
      settle("error", codeOf(e));
      return "retry";
    }
    const nextIssues = issuesOf(r.report.skipped, rb.state.undecryptable);
    // Read right after a run (sign-out guard, import retry), before the next render.
    issuesRef.current = nextIssues;
    setIssues(nextIssues);

    const err = r.report.error;
    // requireRelogin() during this run: a result from before it cannot clear it.
    if (reloginNeeded.current && !RELOGIN_ERRORS.has(err ?? "")) {
      setSyncStatus("relogin");
      return "stop";
    }
    if (!err) {
      if (!r.report.incomplete) {
        setLastSyncedAt(Date.now());
        if (!cleaned.current) {
          cleaned.current = true;
          void removeStaleAttachments(tr);
        }
      }
      settle("idle");
      return r.report.incomplete ? "incomplete" : "ok";
    }
    if (err === "offline") {
      settle("offline");
      return "retry";
    }
    if (RELOGIN_ERRORS.has(err)) {
      settle("relogin");
      return "stop";
    }
    if (err === "vault_locked") {
      // Locking is under way; leave the status as it was.
      setSyncStatus(settled.current);
      return "stop";
    }
    settle("error", err);
    return "retry";
  };
  const [firstRunDone, setFirstRunDone] = useState(false);
  const runRef = useRef(runSync);
  runRef.current = async () => {
    try {
      return await runSync();
    } finally {
      setFirstRunDone(true);
    }
  };

  /** A fresh Transport and scheduler (at unlock, and again when a sign-out fails half-way). */
  const startSync = () => {
    const tr = createTransport();
    transport.current = tr;
    const s = createScheduler({ run: () => runRef.current(), hasFocus: () => document.hasFocus() });
    scheduler.current = s;
    return s;
  };

  // Account mode: the first sync runs on unlock.
  useEffect(() => {
    if (!account) return;
    const s = startSync();
    const onFocus = () => scheduler.current?.focus();
    window.addEventListener("focus", onFocus);
    // Deferred so React's dev double-mount never starts two runs on two transports.
    const first = window.setTimeout(() => void s.now(), 0);
    return () => {
      window.clearTimeout(first);
      window.removeEventListener("focus", onFocus);
      s.dispose();
      scheduler.current?.dispose();
      transport.current = null;
      scheduler.current = null;
    };
    // The session (and so `account`) is fixed for the provider's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runNow = useCallback(async () => {
    await scheduler.current?.now();
  }, []);

  const requireRelogin = useCallback(() => {
    if (!account) return;
    settle("relogin");
    scheduler.current?.stop();
  }, [account, settle]);

  const relogged = useCallback(() => {
    reloginNeeded.current = false;
    setReloginOpen(false);
    settle("idle");
    void scheduler.current?.now();
  }, [settle]);

  const lock = useCallback(async () => {
    // Stop syncing first: a run finishing after this is dropped (see runSync).
    scheduler.current?.dispose();
    scheduler.current = null;
    transport.current = null;
    window.clearTimeout(timer.current);
    await flush();
    await api.lock();
    onLock();
  }, [flush, onLock]);

  const deleteAccount = useCallback(
    async (password: string) => {
      // Persist pending edits first so nothing is lost if the password turns out wrong.
      window.clearTimeout(timer.current);
      await flush();
      await api.deleteVault(password);
      window.clearTimeout(clipTimer.current);
      onDeleted();
    },
    [flush, onDeleted],
  );

  /** Stops syncing for good (sign-out, deletion): a run finishing after this is dropped. */
  const stopSession = useCallback(() => {
    scheduler.current?.dispose();
    scheduler.current = null;
    transport.current = null;
    window.clearTimeout(timer.current);
    window.clearTimeout(clipTimer.current);
  }, []);

  const checkSignOut = useCallback(async (): Promise<SignOutCheck> => {
    window.clearTimeout(timer.current);
    await flush();
    const st = cacheState.current;
    if (!st) return { blocked: false };
    return signOutCheck(st, dataRef.current, issuesRef.current);
  }, [flush]);

  const runSignOut = useCallback(
    async (force = false) => {
      if (!account) return;
      const c = await checkSignOut();
      if (c.blocked && !(force && c.issueOnly)) throw "unsynced";
      stopSession();
      try {
        await api.account.logout();
      } catch (e) {
        // Still signed in here (the account file could not be removed): keep syncing.
        void startSync().now();
        throw e;
      }
      setSignOutOpen(false);
      onSignedOut?.();
    },
    [account, checkSignOut, stopSession, onSignedOut],
  );

  const accountGone = useCallback(() => {
    stopSession();
    // The account file is gone: a queued edit has nowhere to go (account_save would refuse).
    pending.current = null;
    setSignOutOpen(false);
    onSignedOut?.();
  }, [stopSession, onSignedOut]);

  const importLocal = useCallback(
    async (accountPassword: string) => {
      if (!account || !onImportLocal) return;
      // Checks the password (reopening the same session); `wrong_password` otherwise.
      await api.account.unlock(accountPassword);
      if ((await checkSignOut()).blocked) throw "unsynced";
      stopSession();
      await writes.current.idle();
      onImportLocal(accountPassword);
    },
    [account, onImportLocal, checkSignOut, stopSession],
  );

  const pendingImport = useCallback(() => cacheState.current?.importedFrom, []);

  const finishImport = useCallback(async () => {
    const marker = cacheState.current?.importedFrom;
    if (!marker) throw "unknown";
    const res = await finishImportRetry(marker, {
      sync: async () => {
        await scheduler.current?.now();
        const st = cacheState.current;
        const clean = !!st && settled.current === "idle" && issuesRef.current.length === 0 && !signOutCheck(st, dataRef.current, []).blocked;
        return { clean };
      },
      // Re-read right before retiring: only the very file that was imported is ever deleted.
      stillSame: async () => sameVault(marker, await api.status()),
      retire: (ids) => api.vaultRetire(ids),
    });
    if (res === "done" && cacheState.current) {
      cacheState.current = withoutImport(cacheState.current);
      await write(dataRef.current);
    }
    return res;
  }, [write]);

  const clearImport = useCallback(async () => {
    if (!cacheState.current?.importedFrom) return;
    cacheState.current = withoutImport(cacheState.current);
    await write(dataRef.current);
  }, [write]);

  const saveNow = useCallback(async () => {
    window.clearTimeout(timer.current);
    await flush();
  }, [flush]);

  const addPendingUpload = useCallback((id: string) => {
    const st = cacheState.current;
    // A run in flight picks it up through `rebase` (the item gained it after the snapshot).
    if (st && !st.pendingUploads.includes(id)) cacheState.current = { ...st, pendingUploads: [...st.pendingUploads, id] };
  }, []);

  const startAccountFlow = useCallback(
    async (flow: AccountFlow) => {
      if (account || !onAccountFlow) return;
      window.clearTimeout(timer.current);
      await flush();
      window.clearTimeout(clipTimer.current);
      onAccountFlow(flow, dataRef.current);
    },
    [account, flush, onAccountFlow],
  );

  const navigate = useCallback((page: Page, focusId?: string, filter?: VaultFilter) => {
    const next: Nav = { page, focusId, filter: page === "vault" ? (filter ?? { kind: "all" }) : undefined };
    setHistory(({ stack, index }) => {
      const cur = stack[index];
      // Re-selecting the same view only updates it in place.
      if (!focusId && cur.page === next.page && JSON.stringify(cur.filter) === JSON.stringify(next.filter)) return { stack, index };
      const kept = [...stack.slice(Math.max(0, index - 49), index + 1), next];
      return { stack: kept, index: kept.length - 1 };
    });
  }, []);
  const back = useCallback(() => setHistory((h) => (h.index > 0 ? { ...h, index: h.index - 1 } : h)), []);
  const forward = useCallback(() => setHistory((h) => (h.index < h.stack.length - 1 ? { ...h, index: h.index + 1 } : h)), []);

  const clearSeconds = data.settings.clipboardClearSeconds;
  const copy = useCallback(
    async (text: string, label: string) => {
      if (!text) return;
      try {
        if (isTauri) await writeText(text);
        else await navigator.clipboard.writeText(text);
        toast(clearSeconds > 0 ? t("toast.copiedClears", { label, seconds: clearSeconds }) : t("toast.copied", { label }), "success");
        window.clearTimeout(clipTimer.current);
        if (clearSeconds > 0)
          clipTimer.current = window.setTimeout(() => {
            if (isTauri) clear().catch(() => {});
            else navigator.clipboard.writeText("").catch(() => {});
          }, clearSeconds * 1000);
      } catch (e) {
        toast(t("toast.copyFailed", { error: errorMessage(e) }), "error");
      }
    },
    [toast, clearSeconds],
  );

  // Save before the window closes.
  useEffect(() => {
    const handler = () => void flush();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [flush]);

  const sync: SyncInfo = {
    status: syncStatus,
    lastSyncedAt,
    run: runNow,
    issues,
    error: syncError,
    firstRunDone,
    reloginOpen,
    setReloginOpen,
    relogged,
    requireRelogin,
  };

  const signOut: SignOutInfo = { open: signOutOpen, setOpen: setSignOutOpen, check: checkSignOut, run: runSignOut, gone: accountGone };

  return (
    <VaultContext.Provider
      value={{ data, update, replaceData, saveState, savedAt, saveNow, mode, sync, signOut, nav, navigate, back, forward, canBack: history.index > 0, canForward: history.index < history.stack.length - 1, lock, deleteAccount, toast, copy, openSearch, addPendingUpload, startAccountFlow, importLocal, pendingImport, finishImport, clearImport }}
    >
      {children}
    </VaultContext.Provider>
  );
}
