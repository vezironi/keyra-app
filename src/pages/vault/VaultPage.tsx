import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Lock, Paperclip, Plus, RefreshCw, Search, Star, Timer, Trash, Trash2, Vault, X } from "lucide-react";
import type { ItemType, TrashedItem, VaultFilter, VaultItem } from "../../lib/types";
import { useVault } from "../../lib/store";
import { cn, maskCardNumber, nowIso, relativeTime, searchKey, uid } from "../../lib/format";
import { moveToTrash, purge, restore, TRASH_DAYS } from "../../lib/trash";
import { newItem } from "../../lib/defaults";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ConfirmModal, EmptyState } from "@/components/kit";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ITEM_TYPES, ItemTile, TYPE_COLOR, TYPE_ICON, typeLabel } from "../../components/visuals";
import { ItemDetail } from "./ItemDetail";
import { ItemEditor } from "./ItemEditor";
import { getLocale, t } from "@/i18n";

const isTrashed = (i: VaultItem | TrashedItem): i is TrashedItem => "deletedAt" in i;
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

export function subtitle(item: VaultItem): string {
  switch (item.type) {
    case "login":
      return item.username || item.urls[0] || "";
    case "card": {
      const last = item.number.replace(/\D/g, "").slice(-4);
      return [item.brand, last ? `•••• ${last}` : maskCardNumber(item.number)].filter(Boolean).join(" ");
    }
    case "identity":
      return item.email || [item.firstName, item.lastName].filter(Boolean).join(" ");
    case "note":
      return typeLabel("note");
    case "ssh":
      return item.fingerprint || item.keyType;
  }
}

function matches(item: VaultItem, q: string): boolean {
  if (!q) return true;
  const hay = [
    item.name,
    item.notes,
    subtitle(item),
    ...(item.type === "login" ? item.urls : []),
    ...(item.type === "ssh" ? [item.publicKey] : []),
    ...item.fields.map((f) => (f.hidden ? f.label : `${f.label} ${f.value}`)),
  ].join(" ");
  const folded = searchKey(hay);
  return searchKey(q)
    .split(/\s+/)
    .every((w) => folded.includes(w));
}

function ToolbarButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          disabled={disabled}
          className="w-9 h-9 flex items-center justify-center rounded-lg text-fg-2 hover:bg-hover hover:text-fg cursor-pointer disabled:text-fg-4 disabled:hover:bg-transparent disabled:cursor-default"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function VaultPage() {
  const { data, update, nav, toast, back, forward, canBack, canForward, lock, saveNow, saveState, mode, sync: syncInfo } = useVault();
  const filter: VaultFilter = nav.filter ?? { kind: "all" };
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(nav.focusId ?? null);
  const [editing, setEditing] = useState<{ item: VaultItem; isNew: boolean } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState<TrashedItem[] | null>(null);
  const [syncing, setSyncing] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (nav.focusId) {
      setSelectedId(nav.focusId);
      setEditing(null);
    }
  }, [nav]);

  // Ctrl/⌘+F focuses the vault search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const inTrash = filter.kind === "trash";
  const items = useMemo(() => {
    const q = query.trim();
    if (filter.kind === "trash") return data.trash.filter((i) => matches(i, q)).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    const list = data.items.filter((i) => {
      if (filter.kind === "favorites" && !i.favorite) return false;
      if (filter.kind === "type" && i.type !== filter.type) return false;
      if (filter.kind === "folder" && i.folderId !== filter.id) return false;
      if (filter.kind === "collection" && !i.collectionIds.includes(filter.id)) return false;
      return matches(i, q);
    });
    return list.sort((a, b) => a.name.localeCompare(b.name, getLocale(), { sensitivity: "base" }));
  }, [data.items, data.trash, filter, query]);

  // Keep something selected, like a native three-pane app.
  useEffect(() => {
    if (editing) return;
    if (!selectedId || !items.some((i) => i.id === selectedId)) setSelectedId(items[0]?.id ?? null);
  }, [items, selectedId, editing]);

  const selected = (inTrash ? data.trash : data.items).find((i) => i.id === selectedId) ?? null;

  const title = (() => {
    switch (filter.kind) {
      case "all":
        return t("nav.allItems");
      case "favorites":
        return t("vault.favorites");
      case "type":
        return t(`ui.cat.${filter.type}`);
      case "folder":
        return filter.id ? (data.folders.find((f) => f.id === filter.id)?.name ?? "") : t("vault.noFolder");
      case "collection":
        return data.collections.find((c) => c.id === filter.id)?.name ?? "";
      case "trash":
        return t("vault.trash");
    }
  })();

  const startNew = (type: ItemType) => {
    const item = newItem(type, filter.kind === "folder" ? filter.id : null);
    if (filter.kind === "collection") item.collectionIds = [filter.id];
    if (filter.kind === "favorites") item.favorite = true;
    setEditing({ item, isNew: true });
  };

  const trashItem = (item: VaultItem) => {
    update((d) => moveToTrash(d, item));
    setEditing(null);
    setSelectedId(null);
    toast(t("vault.trashed", { days: TRASH_DAYS }));
  };

  const duplicate = (item: VaultItem) => {
    const now = nowIso();
    // Attachment files belong to one item; the copy starts without them.
    const copy = { ...structuredClone(item), id: uid(), name: t("ui.copySuffix", { name: item.name }), attachments: [], createdAt: now, updatedAt: now } as VaultItem;
    if (copy.type === "login") copy.passwordHistory = [];
    update((d) => ({ ...d, items: [...d.items, copy] }));
    setSelectedId(copy.id);
    toast(t("ui.duplicated"), "success");
  };

  const restoreItem = (item: TrashedItem) => {
    update((d) => restore(d, item.id));
    setSelectedId(null);
    toast(t("vault.restored"), "success");
  };

  const purgeItems = (list: TrashedItem[]) => {
    const ids = new Set(list.map((i) => i.id));
    update((d) => purge(d, ids, mode));
    if (selectedId && ids.has(selectedId)) setSelectedId(null);
    toast(t("vault.deleted"));
  };

  const sync = async () => {
    // Account mode: a real sync; the status line reports how it went.
    if (mode === "account") {
      await saveNow();
      await syncInfo.run();
      return;
    }
    setSyncing(true);
    await saveNow();
    window.setTimeout(() => setSyncing(false), 600);
    toast(t("ui.synced"), "success");
  };

  const select = (id: string) => {
    setSelectedId(id);
    setEditing(null);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Toolbar */}
      <header className="flex items-center h-[56px] shrink-0 border-b border-line bg-surface">
        <div className="w-[330px] shrink-0 flex items-center gap-1 pl-3 pr-4 min-w-0">
          <ToolbarButton label={t("ui.back")} onClick={back} disabled={!canBack}>
            <ChevronLeft size={19} />
          </ToolbarButton>
          <ToolbarButton label={t("ui.forward")} onClick={forward} disabled={!canForward}>
            <ChevronRight size={19} />
          </ToolbarButton>
          <h1 className="ml-2 text-[17px] font-semibold text-fg truncate">{title}</h1>
          <span className="ml-1.5 text-[14px] text-fg-3 whitespace-nowrap">{t("ui.items", { count: (inTrash ? data.trash : items).length })}</span>
        </div>

        <div className="flex-1 min-w-0 flex items-center gap-2 px-4">
          <label className="flex-1 max-w-[520px] min-w-0 flex items-center gap-2.5 h-9 px-3 rounded-[10px] bg-subtle border border-transparent focus-within:border-brand/50 focus-within:bg-surface transition-colors">
            <Search size={16} className="text-fg-3 shrink-0" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setQuery("")}
              placeholder={t("ui.searchVault")}
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent outline-none text-[14.5px] text-fg placeholder:text-fg-3"
            />
            {query ? (
              <button type="button" aria-label={t("common.cancel")} onClick={() => setQuery("")} className="text-fg-3 hover:text-fg cursor-pointer">
                <X size={15} />
              </button>
            ) : (
              <kbd className="shrink-0 h-[22px] px-1.5 rounded-md bg-line text-[11px] font-semibold text-fg-2 flex items-center">{isMac ? "⌘F" : "Ctrl F"}</kbd>
            )}
          </label>

          <div className="ml-auto flex items-center gap-1 shrink-0">
            <ToolbarButton label={t(mode === "account" ? "sync.now" : "ui.syncNow")} onClick={sync}>
              <RefreshCw size={18} className={cn((mode === "account" ? syncInfo.status === "syncing" : syncing || saveState === "saving") && "animate-spin")} />
            </ToolbarButton>
            <ToolbarButton label={t("nav.lockHint")} onClick={lock}>
              <Lock size={18} />
            </ToolbarButton>
            <span className="w-px h-6 bg-line mx-2" />
            {inTrash ? (
              <button
                type="button"
                disabled={!data.trash.length}
                onClick={() => setConfirmPurge(data.trash)}
                className="flex items-center gap-2 h-9 px-4 rounded-[10px] bg-red-600 text-white text-[14.5px] font-medium hover:bg-red-700 cursor-pointer disabled:opacity-50 disabled:cursor-default"
              >
                <Trash2 size={16} /> {t("vault.emptyTrash")}
              </button>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="flex items-center gap-2 h-9 pl-3.5 pr-4 rounded-[10px] bg-brand text-white text-[14.5px] font-medium hover:bg-primary-hover cursor-pointer shadow-sm">
                    <Plus size={18} strokeWidth={2.2} /> {t("ui.newItem")}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  {ITEM_TYPES.map((type) => {
                    const Icon = TYPE_ICON[type];
                    return (
                      <DropdownMenuItem key={type} onSelect={() => startNew(type)}>
                        <span className="w-5 h-5 rounded-[5px] flex items-center justify-center text-white" style={{ background: TYPE_COLOR[type] }}>
                          <Icon className="size-3! text-white" />
                        </span>
                        {typeLabel(type)}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* List */}
        <div className="w-[330px] shrink-0 border-r border-line flex flex-col min-h-0 bg-surface">
          {inTrash && <p className="px-5 py-2.5 border-b border-line text-xs font-medium text-fg-3">{t("vault.trashHint", { days: TRASH_DAYS })}</p>}
          <div className="flex-1 overflow-y-auto px-2 py-2">
            {items.length === 0 ? (
              inTrash && !query ? (
                <EmptyState icon={Trash} title={t("vault.trashEmpty")} />
              ) : (
                <EmptyState icon={Vault} title={t(query ? "vault.noResults" : "vault.empty")} description={t(query ? "vault.tryOther" : "vault.emptyDesc")} />
              )
            ) : (
              <ul className="flex flex-col gap-0.5">
                {items.map((item) => {
                  const active = item.id === selectedId && !editing?.isNew;
                  return (
                    <li key={item.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        aria-selected={active}
                        onClick={() => select(item.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") select(item.id);
                          if (e.key === "Delete" && !isTrashed(item)) trashItem(item);
                          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                            e.preventDefault();
                            const next = (e.currentTarget.parentElement?.[e.key === "ArrowDown" ? "nextElementSibling" : "previousElementSibling"] as HTMLElement | null)?.firstElementChild as HTMLElement | null;
                            next?.focus();
                            next?.click();
                          }
                        }}
                        className={cn(
                          "flex items-center gap-3 px-3 py-[9px] rounded-[9px] cursor-pointer outline-none transition-colors",
                          active ? "bg-brand text-white" : "hover:bg-hover focus-visible:bg-hover",
                        )}
                      >
                        <ItemTile item={item} size={36} />
                        <div className="min-w-0 flex-1">
                          <div className={cn("text-[14.5px] font-semibold truncate leading-5", active ? "text-white" : "text-fg")}>{item.name || t("common.unnamed")}</div>
                          <div className={cn("text-[13px] truncate leading-5", active ? "text-white/85" : "text-fg-3")}>
                            {isTrashed(item) ? t("vault.deletedWhen", { when: relativeTime(item.deletedAt) }) : subtitle(item) || typeLabel(item.type)}
                          </div>
                        </div>
                        <div className={cn("flex items-center gap-2 shrink-0", active ? "text-white" : "text-fg-3")}>
                          {item.attachments.length > 0 && <Paperclip size={14} />}
                          {item.type === "login" && item.totp && <Timer size={15} />}
                          {item.favorite && <Star size={15} className={cn("fill-current", !active && "text-amber-500")} />}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Detail / editor */}
        <div className="flex-1 min-w-0 min-h-0 bg-pane">
          {editing ? (
            <ItemEditor
              key={editing.item.id}
              initial={editing.item}
              isNew={editing.isNew}
              onCancel={() => setEditing(null)}
              onDelete={editing.isNew ? undefined : () => trashItem(editing.item)}
              onSaved={(item) => {
                setEditing(null);
                setSelectedId(item.id);
              }}
            />
          ) : selected ? (
            isTrashed(selected) ? (
              <ItemDetail item={selected} trashed={{ onRestore: () => restoreItem(selected), onDelete: () => setConfirmPurge([selected]) }} />
            ) : (
              <ItemDetail item={selected} onEdit={() => setEditing({ item: selected, isNew: false })} onDuplicate={() => duplicate(selected)} />
            )
          ) : (
            <div className="h-full flex items-center justify-center">
              <EmptyState icon={Vault} title={t("vault.pick")} description={t("vault.pickDesc")} />
            </div>
          )}
        </div>
      </div>

      <ConfirmModal
        open={!!confirmPurge}
        title={t("vault.deleteTitle")}
        message={confirmPurge?.length === 1 ? t("vault.deleteBody", { name: confirmPurge[0].name }) : t("vault.emptyTrashBody", { count: confirmPurge?.length ?? 0 })}
        confirmLabel={t("vault.deleteForever")}
        onConfirm={() => confirmPurge && purgeItems(confirmPurge)}
        onClose={() => setConfirmPurge(null)}
      />
    </div>
  );
}
