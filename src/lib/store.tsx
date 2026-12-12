import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { writeText, clear } from "@tauri-apps/plugin-clipboard-manager";
import type { Page, VaultData, VaultFilter } from "./types";
import { api, errorMessage, isTauri } from "./api";
import { t } from "@/i18n";

export type SaveState = "saved" | "saving" | "error";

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
}

const VaultContext = createContext<VaultContextValue | null>(null);

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext);
  if (!ctx) throw new Error("useVault outside provider");
  return ctx;
}

interface ProviderProps {
  initial: VaultData;
  onLock: () => void;
  onDeleted: () => void;
  toast: VaultContextValue["toast"];
  openSearch: () => void;
  children: ReactNode;
}

export function VaultProvider({ initial, onLock, onDeleted, toast, openSearch, children }: ProviderProps) {
  const [data, setData] = useState(initial);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [savedAt, setSavedAt] = useState(() => Date.now());
  // Back/forward history of the pages and vault filters visited this session.
  const [history, setHistory] = useState<{ stack: Nav[]; index: number }>({ stack: [{ page: "vault", filter: { kind: "all" } }], index: 0 });
  const nav = history.stack[history.index];
  const pending = useRef<VaultData | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const clipTimer = useRef<number | undefined>(undefined);

  const flush = useCallback(async () => {
    const snapshot = pending.current;
    if (!snapshot) return;
    pending.current = null;
    try {
      await api.save(JSON.stringify(snapshot));
      setSaveState(pending.current ? "saving" : "saved");
      setSavedAt(Date.now());
    } catch (e) {
      setSaveState("error");
      toast(t("toast.saveFailed", { error: errorMessage(e) }), "error");
    }
  }, [toast]);

  const update = useCallback(
    (fn: (d: VaultData) => VaultData) => {
      setData((prev) => {
        const next = fn(prev);
        if (next !== prev) {
          pending.current = next;
          setSaveState("saving");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(flush, 350);
        }
        return next;
      });
    },
    [flush],
  );

  const replaceData = useCallback((d: VaultData) => {
    window.clearTimeout(timer.current);
    pending.current = null;
    setData(d);
    setSaveState("saved");
  }, []);

  const lock = useCallback(async () => {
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

  const saveNow = useCallback(async () => {
    window.clearTimeout(timer.current);
    await flush();
  }, [flush]);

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

  return (
    <VaultContext.Provider value={{ data, update, replaceData, saveState, savedAt, saveNow, nav, navigate, back, forward, canBack: history.index > 0, canForward: history.index < history.stack.length - 1, lock, deleteAccount, toast, copy, openSearch }}>
      {children}
    </VaultContext.Provider>
  );
}
