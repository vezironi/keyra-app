import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  CalendarDays,
  ChartColumn,
  ChevronDown,
  Folder,
  HeartPulse,
  LayoutDashboard,
  LayoutGrid,
  Library,
  LogOut,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Settings as SettingsIcon,
  Star,
  Trash2,
  Wallet,
  WandSparkles,
  type LucideIcon,
} from "lucide-react";
import type { Folder as FolderT, Page, VaultData, VaultFilter } from "../lib/types";
import { cn, initials, nowIso, relativeSince, uid } from "../lib/format";
import { analyze } from "../lib/security";
import { useVault, type SyncIssue } from "../lib/store";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api } from "../lib/api";
import { ITEM_TYPES, TYPE_COLOR, TYPE_ICON } from "./visuals";
import { t, tDynamic } from "@/i18n";

/** Colored rounded square with a white glyph, as in the macOS sidebar. */
function Tile({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
  return (
    <span
      className="w-[22px] h-[22px] shrink-0 rounded-[6px] flex items-center justify-center text-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.1)]"
      style={{ background: `linear-gradient(180deg, color-mix(in oklab, ${color} 85%, white), ${color})` }}
    >
      <Icon size={13} strokeWidth={2.2} />
    </span>
  );
}

/** Plain colored glyph (folders, collections). */
function Glyph({ icon: Icon, color = "var(--brand)" }: { icon: LucideIcon; color?: string }) {
  return (
    <span className="w-[22px] h-[22px] shrink-0 flex items-center justify-center" style={{ color }}>
      <Icon size={17} strokeWidth={1.8} />
    </span>
  );
}

function Row({
  icon,
  label,
  count,
  badge,
  active,
  onClick,
  actions,
  page,
}: {
  icon: ReactNode;
  label: string;
  count?: number;
  /** Highlighted count (e.g. open issues). */
  badge?: number;
  active: boolean;
  onClick: () => void;
  actions?: ReactNode;
  page?: Page;
}) {
  return (
    <li className="group relative">
      <button
        type="button"
        // The marketing site's live preview drives these buttons by page name.
        data-page={page}
        onClick={onClick}
        className={cn(
          "flex items-center gap-2.5 w-full h-[30px] pl-2 pr-2.5 rounded-[7px] text-[14px] text-fg cursor-pointer transition-colors",
          active ? "bg-selected font-medium" : "hover:bg-hover",
        )}
      >
        {icon}
        <span className="flex-1 min-w-0 truncate text-left">{label}</span>
        {badge ? (
          <span className="min-w-5 h-5 px-1.5 rounded-full bg-amber-500/25 text-amber-700 dark:text-amber-300 text-[11.5px] font-semibold flex items-center justify-center tabular-nums">{badge}</span>
        ) : (
          count !== undefined && <span className={cn("text-[13px] text-fg-3 tabular-nums", actions && "group-hover:invisible")}>{count}</span>
        )}
      </button>
      {actions && <div className="absolute right-1 top-1/2 -translate-y-1/2 hidden group-hover:flex items-center">{actions}</div>}
    </li>
  );
}

function Heading({ children, open, onToggle, onAdd, addLabel }: { children: ReactNode; open?: boolean; onToggle?: () => void; onAdd?: () => void; addLabel?: string }) {
  return (
    <div className="flex items-center justify-between h-7 pl-2 pr-1.5 mt-4 mb-0.5">
      <button
        type="button"
        onClick={onToggle}
        disabled={!onToggle}
        className="flex items-center gap-1 text-[12.5px] font-semibold text-fg-3 disabled:cursor-default cursor-pointer"
      >
        {children}
        {onToggle && <ChevronDown size={13} className={cn("transition-transform", !open && "-rotate-90")} />}
      </button>
      {onAdd && (
        <button type="button" onClick={onAdd} title={addLabel} aria-label={addLabel} className="w-6 h-6 flex items-center justify-center rounded-md text-fg-3 hover:text-fg hover:bg-hover cursor-pointer">
          <Plus size={15} />
        </button>
      )}
    </div>
  );
}

function SmallAction({ icon: Icon, label, onClick, danger }: { icon: LucideIcon; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn("w-6 h-6 flex items-center justify-center rounded-md text-fg-3 hover:bg-hover cursor-pointer", danger ? "hover:text-red-600" : "hover:text-fg")}
    >
      <Icon size={13} />
    </button>
  );
}

function NameInput({ initial = "", placeholder, onDone }: { initial?: string; placeholder: string; onDone: (name: string | null) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <li className="px-1 py-0.5">
      <input
        autoFocus
        value={value}
        placeholder={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onDone(value.trim() || null);
          if (e.key === "Escape") onDone(null);
        }}
        onBlur={() => onDone(value.trim() || null)}
        className="w-full h-[28px] px-2 rounded-[7px] bg-surface border border-line-strong text-[13.5px] text-fg outline-none focus:border-brand"
      />
    </li>
  );
}

type GroupKey = "folders" | "collections";

/** Folders and collections share the same add / rename / delete behaviour. */
function GroupSection({ kind }: { kind: GroupKey }) {
  const { data, update, nav, navigate } = useVault();
  const [open, setOpen] = useState(true);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const isFolder = kind === "folders";
  const list: FolderT[] = data[kind];
  const filterOf = (id: string): VaultFilter => (isFolder ? { kind: "folder", id } : { kind: "collection", id });
  const isActive = (f: VaultFilter) => nav.page === "vault" && JSON.stringify(nav.filter) === JSON.stringify(f);
  const countOf = (id: string) => data.items.filter((i) => (isFolder ? i.folderId === id : i.collectionIds.includes(id))).length;

  const add = (name: string | null) => {
    setAdding(false);
    if (name) update((d) => ({ ...d, [kind]: [...d[kind], { id: uid(), name, updatedAt: nowIso() }] }));
  };
  const rename = (id: string, name: string | null) => {
    setRenaming(null);
    if (name) update((d) => ({ ...d, [kind]: d[kind].map((g) => (g.id === id ? { ...g, name, updatedAt: nowIso() } : g)) }));
  };
  const remove = (id: string) => {
    update(
      (d): VaultData => ({
        ...d,
        [kind]: d[kind].filter((g) => g.id !== id),
        items: d.items.map((i) => (isFolder ? (i.folderId === id ? { ...i, folderId: null } : i) : i.collectionIds.includes(id) ? { ...i, collectionIds: i.collectionIds.filter((c) => c !== id) } : i)),
      }),
    );
    if (isActive(filterOf(id))) navigate("vault");
  };

  const icon = isFolder ? <Glyph icon={Folder} /> : <Glyph icon={Library} />;
  return (
    <>
      <Heading
        open={open}
        onToggle={() => setOpen((o) => !o)}
        onAdd={() => {
          setOpen(true);
          setAdding(true);
        }}
        addLabel={t(isFolder ? "vault.addFolder" : "ui.addCollection")}
      >
        {t(isFolder ? "vault.folders" : "ui.collections")}
      </Heading>
      {open && (
        <ul className="flex flex-col gap-px">
          {list.map((g) =>
            renaming === g.id ? (
              <NameInput key={g.id} initial={g.name} placeholder={t(isFolder ? "vault.folderName" : "ui.collectionName")} onDone={(n) => rename(g.id, n)} />
            ) : (
              <Row
                key={g.id}
                icon={icon}
                label={g.name}
                count={countOf(g.id)}
                active={isActive(filterOf(g.id))}
                onClick={() => navigate("vault", undefined, filterOf(g.id))}
                actions={
                  <>
                    <SmallAction icon={Pencil} label={t("vault.rename")} onClick={() => setRenaming(g.id)} />
                    <SmallAction icon={Trash2} label={t(isFolder ? "vault.deleteFolder" : "ui.deleteCollection")} onClick={() => remove(g.id)} danger />
                  </>
                }
              />
            ),
          )}
          {isFolder && (
            <Row
              icon={icon}
              label={t("vault.noFolder")}
              count={data.items.filter((i) => !i.folderId).length}
              active={isActive({ kind: "folder", id: null })}
              onClick={() => navigate("vault", undefined, { kind: "folder", id: null })}
            />
          )}
          {adding && <NameInput placeholder={t(isFolder ? "vault.folderName" : "ui.collectionName")} onDone={add} />}
        </ul>
      )}
    </>
  );
}

/** Re-renders every 30 s so relative times ("2m ago") stay current. */
function useTick() {
  const [, set] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => set((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);
}

/** Amber marker for records the last sync left out, with the reasons in a tooltip. */
function SyncIssues({ issues, data }: { issues: SyncIssue[]; data: VaultData }) {
  const names = new Map<string, string>();
  for (const x of [...data.items, ...data.trash, ...data.folders, ...data.collections, ...data.subscriptions]) names.set(x.id, x.name);
  const label = t("sync.issues", { count: issues.length });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label} className="shrink-0 flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
          <AlertTriangle size={12} />
          {issues.length}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        <p className="font-semibold">{label}</p>
        <ul className="mt-1">
          {issues.slice(0, 10).map((i) => (
            <li key={i.id} className="truncate">
              {names.get(i.id) || i.id.slice(0, 8)}: {tDynamic(`sync.reason.${i.reason}`, t("sync.reason.unknown"))}
            </li>
          ))}
          {issues.length > 10 && <li>…</li>}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

export function Sidebar() {
  const { nav, navigate, data, saveState, savedAt, mode, sync, signOut } = useVault();
  useTick();
  const [accountEmail, setAccountEmail] = useState("");
  useEffect(() => {
    if (mode === "account") api.account.status().then((s) => setAccountEmail(s.email ?? ""), () => {});
  }, [mode]);

  const vaultActive = (f: VaultFilter) => nav.page === "vault" && JSON.stringify(nav.filter ?? { kind: "all" }) === JSON.stringify(f);
  const pageRow = (page: Page, label: string, icon: ReactNode, extra?: { count?: number; badge?: number }) => (
    <Row key={page} page={page} icon={icon} label={label} active={nav.page === page} onClick={() => navigate(page)} {...extra} />
  );

  const issues = useMemo(() => {
    const r = analyze(data);
    return new Set([...r.weak, ...r.old, ...r.breached].map((l) => l.id).concat([...r.reusedIds])).size;
  }, [data]);

  // The vault has no account; the first identity (or nothing) stands in for one.
  const identity = data.items.find((i) => i.type === "identity");
  const who = identity?.type === "identity" ? identity.email || [identity.firstName, identity.lastName].filter(Boolean).join(" ") : "";
  const display = (mode === "account" && accountEmail) || who || "Keyra";
  const status =
    saveState === "saving" ? t("ui.saving") : saveState === "error" ? t("ui.saveFailed") : t("ui.savedAgo", { when: relativeSince(savedAt) });

  // Account mode shows the sync state instead (a failed save still wins: it is the more urgent one).
  const account = mode === "account";
  const syncText =
    saveState === "error"
      ? t("ui.saveFailed")
      : sync.status === "syncing"
        ? t("sync.syncing")
        : sync.status === "offline"
          ? t("sync.offline")
          : sync.status === "error"
            ? t("sync.error")
            : sync.status === "relogin"
              ? t("sync.relogin")
              : sync.lastSyncedAt
                ? t("sync.syncedAgo", { when: relativeSince(sync.lastSyncedAt) })
                : t("sync.notYet");
  const dot = account
    ? saveState === "error" || sync.status === "error"
      ? "bg-red-500"
      : sync.status === "syncing"
        ? "bg-amber-500 animate-pulse"
        : sync.status === "relogin"
          ? "bg-amber-500"
          : sync.status === "offline"
            ? "bg-fg-4"
            : "bg-emerald-500"
    : saveState === "error"
      ? "bg-red-500"
      : saveState === "saving"
        ? "bg-amber-500 animate-pulse"
        : "bg-emerald-500";

  /** The avatar footer: opens Settings (local mode) or the account menu (account mode). */
  const footerButton = (onClick: (() => void) | undefined) => (
    <button
      type="button"
      data-page="settings"
      onClick={onClick}
      title={account ? accountEmail || undefined : t("ui.openSettings")}
      className={cn("shrink-0 flex items-center gap-3 px-4 h-[66px] border-t border-line text-left cursor-pointer transition-colors", nav.page === "settings" ? "bg-selected" : "hover:bg-hover")}
    >
      <span className="w-9 h-9 shrink-0 rounded-full flex items-center justify-center text-white text-[13px] font-semibold" style={{ background: "linear-gradient(180deg, #8a93aa, #6f7891)" }}>
        {initials(display.split("@")[0].replace(/[._-]+/g, " "))}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13.5px] font-semibold text-fg truncate">{display}</span>
        <span className="flex items-center gap-1.5 text-[12.5px] text-fg-3">
          <span className={cn("w-[7px] h-[7px] rounded-full shrink-0", dot)} />
          <span className="truncate">{account ? syncText : who ? status : `${t("ui.localVault")} · ${status}`}</span>
          {account && sync.issues.length > 0 && <SyncIssues issues={sync.issues} data={data} />}
        </span>
      </span>
    </button>
  );

  return (
    <aside className="w-[248px] shrink-0 h-full flex flex-col bg-canvas border-r border-line">
      <nav aria-label={t("nav.mainMenu")} className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-2.5 pt-3 pb-3">
        <ul className="flex flex-col gap-px">
          <Row
            page="vault"
            icon={<Tile icon={LayoutGrid} color="#2f6fe0" />}
            label={t("nav.allItems")}
            count={data.items.length}
            active={vaultActive({ kind: "all" })}
            onClick={() => navigate("vault")}
          />
          <Row
            icon={<Tile icon={Star} color="#f5a524" />}
            label={t("vault.favorites")}
            count={data.items.filter((i) => i.favorite).length}
            active={vaultActive({ kind: "favorites" })}
            onClick={() => navigate("vault", undefined, { kind: "favorites" })}
          />
        </ul>

        <Heading>{t("ui.categories")}</Heading>
        <ul className="flex flex-col gap-px">
          {ITEM_TYPES.map((type) => (
            <Row
              key={type}
              icon={<Tile icon={TYPE_ICON[type]} color={TYPE_COLOR[type]} />}
              label={t(`ui.cat.${type}`)}
              count={data.items.filter((i) => i.type === type).length}
              active={vaultActive({ kind: "type", type })}
              onClick={() => navigate("vault", undefined, { kind: "type", type })}
            />
          ))}
        </ul>

        <GroupSection kind="folders" />
        <GroupSection kind="collections" />

        <Heading>{t("ui.subscriptions")}</Heading>
        <ul className="flex flex-col gap-px">
          {pageRow("dashboard", t("nav.dashboard"), <Tile icon={LayoutDashboard} color="#5b5fd6" />)}
          {pageRow("subscriptions", t("nav.subscriptions"), <Tile icon={Repeat} color="#e0508a" />, { count: data.subscriptions.length })}
          {pageRow("calendar", t("nav.calendar"), <Tile icon={CalendarDays} color="#e5484d" />)}
          {pageRow("reports", t("nav.reports"), <Tile icon={ChartColumn} color="#2f9e6b" />)}
          {pageRow("wallet", t("nav.wallet"), <Tile icon={Wallet} color="#d9911c" />, { count: data.items.filter((i) => i.type === "card").length })}
        </ul>

        <Heading>{t("ui.tools")}</Heading>
        <ul className="flex flex-col gap-px">
          {pageRow("generator", t("ui.generator"), <Tile icon={WandSparkles} color="#1f9aa6" />)}
          {pageRow("security", t("ui.vaultHealth"), <Tile icon={HeartPulse} color="#e5484d" />, { badge: issues })}
          <Row
            icon={<Tile icon={Trash2} color="#8d8d93" />}
            label={t("vault.trash")}
            count={data.trash.length}
            active={vaultActive({ kind: "trash" })}
            onClick={() => navigate("vault", undefined, { kind: "trash" })}
          />
        </ul>
      </nav>

      {account ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{footerButton(undefined)}</DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-56">
            <DropdownMenuLabel className="truncate text-xs font-medium text-fg-3">{accountEmail || display}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {sync.status === "relogin" && (
              <DropdownMenuItem onSelect={() => sync.setReloginOpen(true)}>
                <RotateCcw /> {t("sync.reloginDialog.title")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => navigate("settings")}>
              <SettingsIcon /> {t("ui.openSettings")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => signOut.setOpen(true)}>
              <LogOut /> {t("settings.account.signOut.button")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        footerButton(() => navigate("settings"))
      )}
    </aside>
  );
}
