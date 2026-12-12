import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CloudOff, Loader2, RefreshCw } from "lucide-react";
import { toast as sonner } from "sonner";
import { isPermissionGranted, sendNotification } from "@tauri-apps/plugin-notification";
import { listen } from "@tauri-apps/api/event";
import type { AppFont, CardItem, Settings, VaultData } from "./lib/types";
import { api, errorMessage, isTauri } from "./lib/api";
import { backupDue, writeAutoBackup } from "./lib/backup";
import { expiredTrash, purge } from "./lib/trash";
import { fetchRates, ratesDue } from "./lib/rates";
import { emptyVault, migrate } from "./lib/defaults";
import type { CacheState } from "./lib/sync/engine";
import { freshCache, parseCache, serializeCache } from "./lib/sync/cache";
import { applyUpdate, findUpdate, promptUpdate, updatesSupported } from "./lib/updater";
import { VaultProvider, needsRelogin, useVault, type AccountFlow, type Toast } from "./lib/store";
import { DEMO_PASSWORD, isDemo } from "./lib/demo";
import { daysUntilNext, isBilling, reconcile } from "./lib/subscriptions";
import { formatMoney, relativeDays, setDateFormat } from "./lib/format";
import { resolveLanguage, setLanguage, t, type LanguagePreference } from "@/i18n";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "./components/Sidebar";
import { CommandPalette } from "./components/CommandPalette";
import { BrowserBridge } from "./components/BrowserBridge";
import { DemoBanner } from "./components/DemoBanner";
import { TestBanner } from "./components/TestBanner";
import { ReloginDialog } from "./components/ReloginDialog";
import { Button } from "./components/kit";
import { cardMonthsLeft } from "./components/visuals";
import { LockScreen, type LockAction } from "./pages/LockScreen";
import { SignUpFlow } from "./pages/account/SignUpFlow";
import { SignInFlow } from "./pages/account/SignInFlow";
import { RecoveryFlow } from "./pages/account/RecoveryFlow";
import { AfterSignIn } from "./pages/account/moves";
import { SignOutDialog } from "./components/SignOutDialog";
import { Dashboard } from "./pages/Dashboard";
import { VaultPage } from "./pages/vault/VaultPage";
import { SubscriptionsPage } from "./pages/subscriptions/SubscriptionsPage";
import { CalendarPage } from "./pages/CalendarPage";
import { WalletPage } from "./pages/WalletPage";
import { GeneratorPage, clearGeneratorHistory } from "./pages/GeneratorPage";
import { SecurityPage } from "./pages/SecurityPage";
import { SettingsPage } from "./pages/SettingsPage";
import { ReportsPage } from "./pages/ReportsPage";

type VaultKind = "local" | "account";

type Phase =
  | { kind: "loading" }
  | { kind: "setup" }
  | { kind: "locked"; mode: VaultKind; notice?: string }
  | { kind: "unlocked"; data: VaultData; session: number; account?: CacheState; downloading?: boolean }
  /** Sign-up, sign-in or recovery; `local` is the unlocked local vault when started from Settings. */
  | ({ kind: "onboarding" } & FlowContext)
  /** Account mode: the cache opened but is not a cache the engine can use. */
  | { kind: "cacheError" }
  /** Account mode: move a leftover `vault.keyra` into the open account (Settings -> Account). */
  | { kind: "importLocal"; accountPassword: string };

type FlowKind = AccountFlow | "recover";

interface FlowContext {
  flow: FlowKind;
  local?: VaultData;
  email?: string;
  server?: string;
  message?: string;
  /** From `vault_status` when the flow opened. */
  localExists: boolean;
  accountExists: boolean;
}

/**
 * Appearance preferences live in the encrypted vault, but the lock screen is shown
 * before the vault is open, so a copy is mirrored to localStorage.
 */
interface Prefs {
  theme: Settings["theme"];
  language: LanguagePreference;
  font: AppFont;
  closeToTray: boolean;
  globalShortcut: string;
  browserIntegration: boolean;
  /** Install updates on launch instead of asking. Checked before unlock. */
  autoUpdate: boolean;
  /** The vault is the test account, so the lock screen can offer its password. */
  testAccount: boolean;
}

const PREFS_KEY = "keyra-prefs";
const DEFAULT_PREFS: Prefs = { theme: "system", language: "system", font: "inter", closeToTray: true, globalShortcut: "CommandOrControl+Shift+Space", browserIntegration: false, autoUpdate: true, testAccount: false };

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_PREFS;
  }
}

function useAppearance(prefs: Prefs) {
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => document.documentElement.classList.toggle("dark", prefs.theme === "dark" || (prefs.theme === "system" && media.matches));
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [prefs.theme]);

  useEffect(() => {
    document.documentElement.dataset.font = prefs.font;
  }, [prefs.font]);
}

export default function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [searchOpen, setSearchOpen] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  useAppearance(prefs);

  // Set synchronously during render so every component below translates with it.
  const lang = resolveLanguage(prefs.language);
  setLanguage(lang);

  const onPrefsChange = useCallback((next: Prefs) => {
    setPrefs((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  }, []);

  const toast = useCallback((message: string, kind: Toast["kind"] = "info") => {
    if (kind === "success") sonner.success(message);
    else if (kind === "error") sonner.error(message);
    else sonner(message);
  }, []);

  // Tray and global shortcut need to work before unlock too, so they follow the local mirror.
  useEffect(() => {
    api
      .shellConfigure({
        closeToTray: prefs.closeToTray,
        shortcut: prefs.globalShortcut,
        labels: { open: t("tray.open"), search: t("tray.search"), lock: t("tray.lock"), quit: t("tray.quit") },
      })
      .catch((e) => toast(t("tray.shortcutFailed", { error: errorMessage(e) }), "error"));
  }, [prefs.closeToTray, prefs.globalShortcut, lang, toast]);

  // The extension should see "locked" rather than "not running" before unlock, so this follows the mirror too.
  useEffect(() => {
    api.browserConfigure(prefs.browserIntegration).catch((e) => toast(errorMessage(e), "error"));
  }, [prefs.browserIntegration, toast]);

  // Runs before unlock, so it follows the mirror. Auto mode installs only at launch;
  // releases found while the app is running are always offered, never forced.
  const autoUpdate = useRef(prefs.autoUpdate);
  autoUpdate.current = prefs.autoUpdate;
  useEffect(() => {
    if (!updatesSupported) return;
    let atLaunch = true;
    const run = async () => {
      try {
        const update = await findUpdate();
        if (update) await (atLaunch && autoUpdate.current ? applyUpdate(update) : promptUpdate(update));
      } catch {
        /* offline, or no signed release published yet */
      } finally {
        atLaunch = false;
      }
    };
    run();
    const timer = window.setInterval(run, 6 * 60 * 60_000);
    return () => window.clearInterval(timer);
  }, []);

  /** Which vault the lock screen opens; known from `vault_status`. */
  const mode = useRef<VaultKind>("local");

  useEffect(() => {
    api
      .status()
      .then(async (s) => {
        // The demo opens straight into its sample vault.
        if (isDemo && s.exists) {
          try {
            return onUnlocked(await api.unlock(DEMO_PASSWORD));
          } catch {
            /* password changed in this tab; show the lock screen */
          }
        }
        mode.current = s.mode === "account" ? "account" : "local";
        setPhase(s.mode === "account" || s.exists ? { kind: "locked", mode: mode.current } : { kind: "setup" });
      })
      .catch(() => setPhase({ kind: "setup" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onDeleted = useCallback(() => {
    clearGeneratorHistory();
    setSearchOpen(false);
    try {
      localStorage.removeItem(PREFS_KEY);
    } catch {
      /* storage unavailable */
    }
    setPrefs(DEFAULT_PREFS);
    setPhase({ kind: "setup" });
  }, []);

  const onUnlocked = (json: string) => {
    if (mode.current === "account") {
      // An unreadable cache must never read as an empty vault (that would sync as "delete everything").
      let account: CacheState;
      try {
        account = parseCache(json);
      } catch {
        return setPhase({ kind: "cacheError" });
      }
      // Signed in but nothing pulled yet: cover the empty vault until the first sync settles.
      return setPhase({ kind: "unlocked", data: account.data, account, session: Date.now(), downloading: json === "" });
    }
    const data = migrate(JSON.parse(json));
    setPhase({ kind: "unlocked", data, session: Date.now() });
  };

  const onLock = useCallback(() => {
    clearGeneratorHistory();
    setSearchOpen(false);
    setPhase({ kind: "locked", mode: mode.current });
  }, []);

  /** Whether Windows Hello was on when the current chain of account flows began. */
  const helloBefore = useRef(false);

  /** Opens an account flow; `next` continues a chain (sign-up -> sign-in, sign-in -> recovery). */
  const startFlow = async (flow: FlowKind, ctx: Omit<FlowContext, "flow" | "localExists" | "accountExists"> = {}, next = false) => {
    if (!next) helloBefore.current = await api.helloStatus().then((h) => h.enabled, () => false);
    const s = await api.status().catch(() => null);
    setSearchOpen(false);
    setPhase({ kind: "onboarding", flow, ...ctx, localExists: !!s?.exists, accountExists: s?.mode === "account" });
  };

  const onLockAction = (a: LockAction) => void startFlow(a.flow, a.flow === "recover" ? { email: a.email, server: a.server || undefined } : {});

  /** Back out of a flow before anything changed: the vault it started from. */
  const onFlowCancel = async (local?: VaultData) => {
    if (local) {
      mode.current = "local";
      return setPhase({ kind: "unlocked", data: local, session: Date.now() });
    }
    const s = await api.status().catch(() => null);
    mode.current = s?.mode === "account" ? "account" : "local";
    setPhase(s && (s.mode === "account" || s.exists) ? { kind: "locked", mode: mode.current } : { kind: "setup" });
  };

  /**
   * Signed in (and pulled, or linked): into the vault in account mode. `downloading`: nothing
   * pulled yet (continued offline), so the vault is covered until the first sync brings it.
   * Creating the account file forgets Windows Hello: say so once, as a rollback does.
   */
  const onFlowDone = useCallback(
    (account: CacheState, note?: string, downloading?: boolean) => {
      mode.current = "account";
      setPhase({ kind: "unlocked", data: account.data, account, session: Date.now(), downloading });
      if (note) toast(note);
      if (helloBefore.current) {
        helloBefore.current = false;
        void api.helloStatus().then(
          (h) => !h.enabled && toast(t("lock.helloOff")),
          () => {},
        );
      }
    },
    [toast],
  );

  /** A link or join was rolled back (`account_forget`): the local vault, locked, Hello off. */
  const onRolledBack = useCallback(() => {
    mode.current = "local";
    setPhase({ kind: "locked", mode: "local", notice: helloBefore.current ? t("lock.helloOff") : undefined });
  }, []);

  /** Cache error: start over from the server (the unreadable cache is replaced). */
  const redownload = async () => {
    const account = freshCache(emptyVault());
    await api.account.save(serializeCache(account, account.data));
    setPhase({ kind: "unlocked", data: account.data, account, session: Date.now(), downloading: true });
  };

  /** Signed out or the account was deleted: back to the first-run screen (or a local vault left here). */
  const onSignedOut = useCallback(async () => {
    clearGeneratorHistory();
    setSearchOpen(false);
    const s = await api.status().catch(() => null);
    mode.current = s?.mode === "account" ? "account" : "local";
    setPhase(s && (s.mode === "account" || s.exists) ? { kind: "locked", mode: mode.current } : { kind: "setup" });
  }, []);

  /** Cache error: remove the account from this device. */
  const signOut = async () => {
    await api.account.logout();
    const s = await api.status();
    mode.current = s.mode === "account" ? "account" : "local";
    setPhase(s.mode === "account" || s.exists ? { kind: "locked", mode: mode.current } : { kind: "setup" });
  };

  return (
    <TooltipProvider delayDuration={400}>
      {phase.kind === "loading" && (
        <div className="h-full flex items-center justify-center text-fg-3">
          <Loader2 className="animate-spin" />
        </div>
      )}
      {(phase.kind === "setup" || phase.kind === "locked") && (
        <LockScreen
          key={lang}
          mode={phase.kind === "setup" ? "setup" : "unlock"}
          account={phase.kind === "locked" && phase.mode === "account"}
          onUnlocked={onUnlocked}
          testAccount={prefs.testAccount}
          onAccount={isDemo ? undefined : onLockAction}
          notice={phase.kind === "locked" ? phase.notice : undefined}
        />
      )}
      {phase.kind === "onboarding" && phase.flow === "signup" && (
        <SignUpFlow
          key={`${lang}-signup`}
          local={phase.local}
          onCancel={() => void onFlowCancel(phase.local)}
          onDone={onFlowDone}
          onRolledBack={onRolledBack}
          onSignIn={(message, email, server) => void startFlow("signin", { local: phase.local, message, email, server }, true)}
        />
      )}
      {phase.kind === "onboarding" && phase.flow === "signin" && (
        <SignInFlow
          key={`${lang}-signin-${phase.message ?? ""}`}
          local={phase.local}
          localExists={phase.localExists}
          initialEmail={phase.email}
          initialServer={phase.server}
          message={phase.message}
          onCancel={() => void onFlowCancel(phase.local)}
          onRecover={(email, server) => void startFlow("recover", { local: phase.local, email, server }, true)}
          onDone={onFlowDone}
          onRolledBack={onRolledBack}
        />
      )}
      {phase.kind === "onboarding" && phase.flow === "recover" && (
        <RecoveryFlow
          key={`${lang}-recover`}
          local={phase.local}
          initialEmail={phase.email}
          initialServer={phase.server}
          accountExists={phase.accountExists}
          localExists={phase.localExists}
          onCancel={() => void onFlowCancel(phase.local)}
          onDone={onFlowDone}
          onRolledBack={onRolledBack}
          onSignIn={(message, email, server) => void startFlow("signin", { local: phase.local, message, email, server }, true)}
          onUnlocked={(json) => {
            mode.current = "account";
            onUnlocked(json);
          }}
        />
      )}
      {phase.kind === "cacheError" && <CacheError onRedownload={redownload} onSignOut={signOut} />}
      {phase.kind === "importLocal" && (
        <AfterSignIn
          key={`${lang}-import`}
          accountPassword={phase.accountPassword}
          localExists
          keepAccount
          onCancel={() => {
            // Nothing changed yet: back into the account (the password is checked again by unlock).
            mode.current = "account";
            api.account.unlock(phase.accountPassword).then(onUnlocked, () => setPhase({ kind: "locked", mode: "account" }));
          }}
          onDone={onFlowDone}
          onRolledBack={() => {
            mode.current = "account";
            setPhase({ kind: "locked", mode: "account" });
          }}
        />
      )}
      {phase.kind === "unlocked" && (
        <VaultProvider
          key={phase.session}
          initial={phase.data}
          account={phase.account}
          onLock={onLock}
          onDeleted={onDeleted}
          onSignedOut={() => void onSignedOut()}
          onImportLocal={(accountPassword) => {
            setSearchOpen(false);
            setPhase({ kind: "importLocal", accountPassword });
          }}
          onAccountFlow={(flow, data) => void startFlow(flow, { local: data })}
          toast={toast}
          openSearch={() => setSearchOpen(true)}
        >
          {/* Keyed by language so a language switch re-renders every page. */}
          <Shell key={lang} searchOpen={searchOpen} setSearchOpen={setSearchOpen} onPrefsChange={onPrefsChange} downloading={!!phase.downloading} />
        </VaultProvider>
      )}

      <Toaster theme={prefs.theme} position="bottom-right" />
    </TooltipProvider>
  );
}

function Shell({
  searchOpen,
  setSearchOpen,
  onPrefsChange,
  downloading,
}: {
  searchOpen: boolean;
  setSearchOpen: (v: boolean) => void;
  onPrefsChange: (p: Prefs) => void;
  /** Re-downloading after a cache error: cover the (empty) vault until the first sync settles. */
  downloading: boolean;
}) {
  const { data, update, nav, lock, toast, mode, saveNow, sync } = useVault();
  /** "Continue" on the not-downloaded-yet cover (offline after sign-in). */
  const [waitDismissed, setWaitDismissed] = useState(false);
  const { autoBackupDays, autoBackupDir, autoBackupKeep } = data.settings;
  const lastAutoBackup = useRef(data.lastAutoBackup);
  lastAutoBackup.current = data.lastAutoBackup;
  const { autoLockMinutes, theme, language, font, closeToTray, globalShortcut, browserIntegration, autoUpdate, notifications, notifyTrials, notifyCardExpiry, autoRates } = data.settings;
  const testAccount = !!data.test;
  setDateFormat(data.settings.dateFormat);

  useEffect(
    () => onPrefsChange({ theme, language, font, closeToTray, globalShortcut, browserIntegration, autoUpdate, testAccount }),
    [theme, language, font, closeToTray, globalShortcut, browserIntegration, autoUpdate, testAccount, onPrefsChange],
  );

  // Global shortcut and tray menu.
  useEffect(() => {
    if (!isTauri) return;
    const off = [listen("shell://quick-search", () => setSearchOpen(true)), listen("shell://lock", () => lock())];
    return () => off.forEach((p) => p.then((f) => f()).catch(() => {}));
  }, [lock, setSearchOpen]);

  // Items stay in the trash for 30 days.
  useEffect(() => {
    update((d) => {
      const ids = expiredTrash(d);
      return ids.size ? purge(d, ids, mode) : d;
    });
  }, [update, mode]);

  // Exchange rates, if the user opted in.
  const ratesUpdatedAt = useRef(data.ratesUpdatedAt);
  ratesUpdatedAt.current = data.ratesUpdatedAt;
  useEffect(() => {
    if (!autoRates) return;
    const run = () => {
      if (!ratesDue(ratesUpdatedAt.current)) return;
      fetchRates(data.settings.rates)
        .then(({ rates }) => update((d) => ({ ...d, ratesUpdatedAt: new Date().toISOString(), settings: { ...d.settings, rates: { ...d.settings.rates, ...rates } } })))
        .catch(() => {});
    };
    run();
    const id = window.setInterval(run, 60 * 60 * 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRates, update]);

  // Log passed billing dates as payments; re-check hourly so a long-running session stays current.
  useEffect(() => {
    const run = () => {
      update((d) => {
        const subs = reconcile(d.subscriptions);
        return subs ? { ...d, subscriptions: subs } : d;
      });
    };
    run();
    const id = window.setInterval(run, 60 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [update]);

  // Automatic backups: checked shortly after unlock (once pending saves are on disk) and hourly.
  // Account mode exports the (already encrypted) account cache through `account_export`.
  const { requireRelogin } = sync;
  const vault = useRef(data);
  vault.current = data;
  useEffect(() => {
    if (!isTauri || !autoBackupDays || !autoBackupDir) return;
    let failed = false;
    const run = async () => {
      if (failed || !backupDue(autoBackupDays, autoBackupDir, lastAutoBackup.current)) return;
      try {
        if (mode === "account") await saveNow();
        const at = await writeAutoBackup(autoBackupDir, autoBackupKeep, mode === "account" ? { data: vault.current } : undefined);
        update((d) => ({ ...d, lastAutoBackup: at }));
      } catch (e) {
        // Report once per session instead of every hour.
        failed = true;
        if (needsRelogin(e)) requireRelogin();
        toast(t("settings.backup.autoFailed", { error: errorMessage(e) }), "error");
      }
    };
    const first = window.setTimeout(run, 5000);
    const id = window.setInterval(run, 60 * 60 * 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [autoBackupDays, autoBackupDir, autoBackupKeep, update, toast, mode, saveNow, requireRelogin]);

  // Desktop reminders, each sent once per billing date (or once per card expiry).
  useEffect(() => {
    if (!isTauri || !(notifications || notifyTrials || notifyCardExpiry)) return;
    const check = async () => {
      if (!(await isPermissionGranted())) return;
      const sent: string[] = [];
      const fresh = (key: string) => !data.notified.includes(key);

      for (const x of data.subscriptions) {
        const wanted = x.status === "trial" ? notifyTrials : notifications;
        const days = daysUntilNext(x);
        const key = `${x.id}:${x.nextBillingDate}`;
        if (!wanted || !isBilling(x) || x.reminderDays < 0 || days < 0 || days > x.reminderDays || !fresh(key)) continue;
        sendNotification({
          title: t(x.status === "trial" ? "notify.trialTitle" : "notify.dueTitle", { name: x.name }),
          body: `${relativeDays(days)} · ${formatMoney(x.price, x.currency)}`,
        });
        sent.push(key);
      }

      if (notifyCardExpiry) {
        for (const c of data.items.filter((i): i is CardItem => i.type === "card")) {
          const left = cardMonthsLeft(c);
          const key = `card:${c.id}:${c.expYear}-${c.expMonth}`;
          if (left === null || left < 0 || left > 1 || !fresh(key)) continue;
          sendNotification({ title: t("notify.cardTitle", { name: c.name }), body: t("notify.cardBody") });
          sent.push(key);
        }
      }

      if (sent.length) update((d) => ({ ...d, notified: [...d.notified, ...sent].slice(-500) }));
    };
    check();
    const id = window.setInterval(check, 30 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [notifications, notifyTrials, notifyCardExpiry, data.subscriptions, data.items, data.notified, update]);

  // Auto-lock on inactivity.
  useEffect(() => {
    if (!autoLockMinutes) return;
    let timer = window.setTimeout(lock, autoLockMinutes * 60_000);
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(lock, autoLockMinutes * 60_000);
    };
    const events = ["mousemove", "keydown", "mousedown", "wheel"] as const;
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    return () => {
      window.clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [autoLockMinutes, lock]);

  // Global shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        setSearchOpen(true);
      } else if (k === "l") {
        e.preventDefault();
        lock();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lock, setSearchOpen]);

  const pages = {
    dashboard: Dashboard,
    vault: VaultPage,
    subscriptions: SubscriptionsPage,
    calendar: CalendarPage,
    reports: ReportsPage,
    wallet: WalletPage,
    generator: GeneratorPage,
    security: SecurityPage,
    settings: SettingsPage,
  };
  const PageComponent = pages[nav.page];

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden">
      {isDemo && <DemoBanner />}
      {testAccount && !isDemo && <TestBanner />}
      <div className="flex flex-1 min-h-0 w-full flex-row overflow-hidden">
        <Sidebar />
        <main className="flex flex-col flex-1 min-w-0 bg-surface overflow-hidden">
          <PageComponent key={nav.page} />
        </main>
      </div>
      <CommandPalette open={searchOpen} onOpenChange={setSearchOpen} />
      {mode === "account" && <ReloginDialog />}
      {mode === "account" && <SignOutDialog />}
      {downloading && !sync.firstRunDone && (
        <div className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-canvas text-fg-3">
          <Loader2 className="animate-spin" />
          <p className="text-sm font-medium">{t("sync.downloading")}</p>
        </div>
      )}
      {downloading && sync.firstRunDone && sync.lastSyncedAt === 0 && !waitDismissed && (
        <div className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-canvas px-8 text-center text-fg-3">
          <CloudOff />
          <p className="max-w-sm text-sm font-medium">{t("sync.notDownloaded")}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="primary" icon={RefreshCw} onClick={() => void sync.run()}>
              {t("sync.now")}
            </Button>
            <Button size="sm" onClick={() => setWaitDismissed(true)}>
              {t("sync.continueEmpty")}
            </Button>
          </div>
        </div>
      )}
      {isTauri && browserIntegration && <BrowserBridge />}
    </div>
  );
}

function CacheError({ onRedownload, onSignOut }: { onRedownload: () => Promise<void>; onSignOut: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = (f: () => Promise<void>) => async () => {
    setBusy(true);
    setError("");
    try {
      await f();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <div className="h-full flex items-center justify-center p-6 bg-canvas">
      <div className="w-full max-w-sm flex flex-col gap-4 rounded-xl border border-line bg-surface p-5 animate-pop-in">
        <div className="flex items-center gap-2.5 text-amber-700 dark:text-amber-300">
          <AlertTriangle size={18} className="shrink-0" />
          <h1 className="text-base font-semibold text-fg">{t("sync.cacheError.title")}</h1>
        </div>
        <p className="text-sm text-fg-3">{t("sync.cacheError.desc")}</p>
        {error && <p className="text-sm font-medium text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex flex-col gap-2">
          <Button variant="primary" onClick={act(onRedownload)} disabled={busy}>
            {busy && <Loader2 size={16} className="animate-spin" />}
            {t("sync.cacheError.redownload")}
          </Button>
          <Button onClick={act(onSignOut)} disabled={busy}>
            {t("sync.cacheError.signOut")}
          </Button>
        </div>
      </div>
    </div>
  );
}
