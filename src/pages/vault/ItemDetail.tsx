import { useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArchiveRestore, ChevronRight, CopyPlus, Download, ExternalLink, File, Folder, Keyboard, Library, Paperclip, Pencil, Plus, Repeat, Star, Trash2, X } from "lucide-react";
import type { Attachment, CardItem, IdentityItem, LoginItem, SshKeyItem, VaultItem } from "../../lib/types";
import { useVault } from "../../lib/store";
import { api, errorMessage, isTauri } from "../../lib/api";
import { autotypeSteps } from "../../lib/autotype";
import { cn, formatBytes, formatDate, formatMoney, groupCardNumber, nowIso, relativeTime } from "../../lib/format";
import { STATUS_STYLE, cycleShort, statusLabel } from "../../lib/subscriptions";
import { Badge, Button, ConfirmModal, DetailRow, IconButton } from "@/components/kit";
import { CardVisual, ItemTile, TYPE_ICON, cardMonthsLeft, typeLabel } from "../../components/visuals";
import { TotpRow } from "../../components/Totp";
import { t } from "@/i18n";

export function openExternal(url: string) {
  const full = url.includes("://") ? url : `https://${url}`;
  if (isTauri) openUrl(full).catch(() => {});
  else window.open(full, "_blank", "noopener");
}

export function Section({ title, action, children }: { title?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      {(title || action) && (
        <div className="flex items-center justify-between px-1">
          {title && <h4 className="text-[13.5px] font-semibold text-fg-2">{title}</h4>}
          {action}
        </div>
      )}
      <div className="rounded-[12px] border border-line bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.04)] overflow-hidden">{children}</div>
    </section>
  );
}

function LoginSection({ item }: { item: LoginItem }) {
  const urls = item.urls.filter(Boolean);
  return (
    <>
      <Section title={t("ui.credentials")}>
        <DetailRow label={t("common.username")} value={item.username} />
        <DetailRow label={t("common.password")} value={item.password} secret />
        {item.totp && <TotpRow secret={item.totp} />}
      </Section>
      {urls.length > 0 && (
        <Section title={t("item.websites")}>
          {urls.map((url, i) => (
            <DetailRow
              key={i}
              label={t("ui.website", { n: i + 1 })}
              value={url}
              link
              copyLabel={t("item.address")}
              extra={<IconButton icon={ExternalLink} label={t("item.openBrowser")} onClick={() => openExternal(url)} />}
            />
          ))}
        </Section>
      )}
    </>
  );
}

/** "Password History (n) ›" link; expands into the old passwords. */
function PasswordHistory({ item }: { item: LoginItem }) {
  const [open, setOpen] = useState(false);
  const onToggle = () => setOpen((o) => !o);
  if (!item.passwordHistory.length) return null;
  return (
    <section className="flex flex-col gap-2.5">
      <button type="button" onClick={onToggle} className="self-start flex items-center gap-1 px-1 text-[13.5px] font-semibold text-fg-2 hover:text-fg cursor-pointer">
        {t("item.history", { count: item.passwordHistory.length })}
        <ChevronRight size={15} className={cn("text-fg-3 transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <div className="rounded-[12px] border border-line bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.04)] overflow-hidden">
          {[...item.passwordHistory].reverse().map((h, i) => (
            <DetailRow key={i} label={formatDate(h.date.slice(0, 10))} value={h.password} secret copyLabel={t("item.oldPassword")} />
          ))}
        </div>
      )}
    </section>
  );
}

function CardSection({ item }: { item: CardItem }) {
  const left = cardMonthsLeft(item);
  return (
    <>
      <div className="max-w-sm">
        <CardVisual card={item} />
      </div>
      {left !== null && left <= 2 && (
        <div className={cn("rounded-lg px-3 py-2 text-xs font-semibold", left < 0 ? "bg-red-500/10 text-red-700 dark:text-red-400" : "bg-amber-500/10 text-amber-800 dark:text-amber-300")}>
          {t(left < 0 ? "item.cardExpired" : "item.cardExpiring")}
        </div>
      )}
      <Section title={t("item.cardInfo")}>
        <DetailRow label={t("item.cardholder")} value={item.cardholder} />
        <DetailRow label={t("item.cardNumber")} value={groupCardNumber(item.number)} secret copyLabel={t("item.cardNumber")} />
        <DetailRow label={t("item.expiry")} value={item.expMonth && item.expYear ? `${item.expMonth.padStart(2, "0")}/${item.expYear}` : ""} mono />
        <DetailRow label={t("item.cvvLong")} value={item.cvv} secret copyLabel={t("item.cvv")} />
        <DetailRow label={t("item.bank")} value={item.bank} />
        <DetailRow label={t("item.brand")} value={item.brand} />
      </Section>
    </>
  );
}

function IdentitySection({ item }: { item: IdentityItem }) {
  return (
    <Section title={t("item.identityInfo")}>
      <DetailRow label={t("item.fullName")} value={[item.firstName, item.lastName].filter(Boolean).join(" ")} />
      <DetailRow label={t("item.email")} value={item.email} />
      <DetailRow label={t("item.phone")} value={item.phone} />
      <DetailRow label={t("item.nationalId")} value={item.nationalId} secret mono />
      <DetailRow label={t("item.birthDate")} value={item.birthDate ? formatDate(item.birthDate) : ""} />
      <DetailRow label={t("item.company")} value={item.company} />
      <DetailRow label={t("item.address")} value={[item.address, item.postalCode, item.city, item.country].filter(Boolean).join(", ")} />
    </Section>
  );
}

function SshSection({ item }: { item: SshKeyItem }) {
  return (
    <Section title={t("ui.keyDetails")}>
      <DetailRow label={t("ui.keyType")} value={item.keyType} mono />
      <DetailRow label={t("ui.fingerprint")} value={item.fingerprint} mono />
      <DetailRow label={t("ui.publicKey")} value={item.publicKey} mono />
      <DetailRow label={t("ui.privateKey")} value={item.privateKey} secret mono />
    </Section>
  );
}

function AttachmentsSection({ item, readOnly }: { item: VaultItem; readOnly: boolean }) {
  const { update, toast, mode, addPendingUpload } = useVault();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Attachment | null>(null);
  const setAttachments = (fn: (list: Attachment[]) => Attachment[]) =>
    update((d) => ({ ...d, items: d.items.map((i) => (i.id === item.id ? { ...i, attachments: fn(i.attachments), updatedAt: nowIso() } : i)) }));

  const add = async () => {
    try {
      const path = await openDialog({ multiple: false });
      if (typeof path !== "string") return;
      setBusy(true);
      if (mode === "account") {
        // Stored encrypted on this device; the next sync uploads it, then pushes the item.
        const { id, name, size, fileKey } = await api.account.attachmentAdd(path);
        addPendingUpload(id);
        setAttachments((list) => [...list, { id, name, size, fileKey, addedAt: nowIso() }]);
        toast(t("item.attachmentAdded", { name }), "success");
        return;
      }
      const meta = await api.attachmentAdd(path);
      setAttachments((list) => [...list, { ...meta, addedAt: nowIso() }]);
      toast(t("item.attachmentAdded", { name: meta.name }), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const saveAs = async (a: Attachment) => {
    try {
      const path = await saveDialog({ defaultPath: a.name });
      if (!path) return;
      if (mode === "account") {
        if (!a.fileKey) throw "attachment_missing";
        await api.account.attachmentSave(a.id, a.fileKey, path);
      } else await api.attachmentSave(a.id, path);
      toast(t("item.attachmentSaved"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  const remove = (a: Attachment) => {
    setAttachments((list) => list.filter((x) => x.id !== a.id));
    // Account mode: the engine deletes the server and local copies once the item change is pushed.
    if (mode !== "account") api.attachmentDelete(a.id).catch(() => {});
  };

  if (!isTauri || (readOnly && !item.attachments.length)) return null;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between px-1">
        <h4 className="text-[13.5px] font-semibold text-fg-2">{t("item.attachments")}</h4>
        {!readOnly && (
          <button type="button" onClick={add} disabled={busy} className="flex items-center gap-1 text-xs font-semibold text-fg-2 hover:text-fg cursor-pointer disabled:opacity-50">
            <Plus size={13} /> {t(busy ? "item.attachmentEncrypting" : "item.attachmentAdd")}
          </button>
        )}
      </div>
      {item.attachments.length > 0 ? (
        <div className="rounded-[12px] border border-line bg-surface shadow-[0_1px_2px_rgb(0_0_0/0.04)] overflow-hidden">
          {item.attachments.map((a) => (
            <div key={a.id} className="group flex items-center gap-3 px-5 h-12 border-b border-line last:border-b-0">
              <File size={15} className="text-fg-3 shrink-0" />
              <span className="text-sm font-medium text-fg truncate flex-1">{a.name}</span>
              <span className="text-xs font-medium text-fg-3 tabular-nums">{formatBytes(a.size)}</span>
              <IconButton icon={Download} label={t("item.attachmentSave")} onClick={() => saveAs(a)} />
              {!readOnly && <IconButton icon={X} label={t("common.remove")} onClick={() => setConfirm(a)} className="hover:text-red-600" />}
            </div>
          ))}
        </div>
      ) : (
        <button type="button" onClick={add} disabled={busy} className="flex items-center justify-center gap-2 h-12 rounded-[12px] border border-dashed border-line-strong text-xs font-medium text-fg-3 hover:text-fg hover:bg-hover cursor-pointer">
          <Paperclip size={14} /> {t("item.attachmentHint")}
        </button>
      )}
      <ConfirmModal
        open={!!confirm}
        title={t("item.attachmentDeleteTitle")}
        message={t("item.attachmentDeleteBody", { name: confirm?.name ?? "" })}
        onConfirm={() => confirm && remove(confirm)}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}

interface ItemDetailProps {
  item: VaultItem;
  onEdit?: () => void;
  onDuplicate?: () => void;
  /** Shown from the trash: read-only, with restore / delete-forever actions. */
  trashed?: { onRestore: () => void; onDelete: () => void };
}

function Chip({ icon: Icon, children }: { icon: typeof Folder; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 h-[26px] px-2.5 rounded-full bg-subtle text-[13px] font-medium text-fg-2">
      <Icon size={14} className="text-fg-3" />
      {children}
    </span>
  );
}

function HeaderIcon({ label, onClick, children, className }: { label: string; onClick?: () => void; children: React.ReactNode; className?: string }) {
  return (
    <button type="button" title={label} aria-label={label} onClick={onClick} className={cn("w-9 h-9 flex items-center justify-center rounded-lg text-fg-2 hover:bg-hover hover:text-fg cursor-pointer", className)}>
      {children}
    </button>
  );
}

export function ItemDetail({ item, onEdit, onDuplicate, trashed }: ItemDetailProps) {
  const { data, update, navigate, toast } = useVault();
  const folder = data.folders.find((f) => f.id === item.folderId);
  const collections = data.collections.filter((c) => item.collectionIds.includes(c.id));
  const linkedSubs = data.subscriptions.filter((s) => (item.type === "card" ? s.cardId === item.id : s.loginId === item.id));

  const toggleFavorite = () =>
    update((d) => ({ ...d, items: d.items.map((i) => (i.id === item.id ? { ...i, favorite: !i.favorite } : i)) }));

  const autotype = async () => {
    if (item.type !== "login") return;
    try {
      await api.autotype(autotypeSteps(item));
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="max-w-[820px] mx-auto px-10 pt-9 pb-10 flex flex-col gap-7">
        {/* Header */}
        <div className="flex items-start gap-6">
          <ItemTile item={item} size={64} className="shadow-[0_2px_6px_rgb(0_0_0/0.15)]" />
          <div className="min-w-0 flex-1 pt-0.5">
            <h2 className="text-[26px] leading-8 font-semibold text-fg truncate selectable">{item.name || t("common.unnamed")}</h2>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <Chip icon={TYPE_ICON[item.type]}>{typeLabel(item.type)}</Chip>
              {folder && <Chip icon={Folder}>{folder.name}</Chip>}
              {collections.map((c) => (
                <Chip key={c.id} icon={Library}>
                  {c.name}
                </Chip>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 pt-2.5">
            {trashed ? (
              <>
                <Button size="sm" variant="danger" icon={Trash2} onClick={trashed.onDelete}>
                  {t("vault.deleteForever")}
                </Button>
                <Button size="sm" icon={ArchiveRestore} onClick={trashed.onRestore}>
                  {t("vault.restore")}
                </Button>
              </>
            ) : (
              <>
                {isTauri && item.type === "login" && item.password && (
                  <HeaderIcon label={t("item.autotype")} onClick={autotype}>
                    <Keyboard size={19} />
                  </HeaderIcon>
                )}
                <HeaderIcon label={t(item.favorite ? "item.unfavorite" : "item.favorite")} onClick={toggleFavorite}>
                  <Star size={20} className={item.favorite ? "text-amber-500 fill-current" : ""} />
                </HeaderIcon>
                <HeaderIcon label={t("ui.duplicate")} onClick={onDuplicate}>
                  <CopyPlus size={19} />
                </HeaderIcon>
                <button
                  type="button"
                  onClick={onEdit}
                  className="ml-2 flex items-center gap-2 h-9 px-4 rounded-[10px] bg-subtle hover:bg-selected text-[14.5px] font-medium text-fg cursor-pointer transition-colors"
                >
                  <Pencil size={16} /> {t("common.edit")}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-7">
          {item.type === "login" && <LoginSection item={item} />}
          {item.type === "card" && <CardSection item={item} />}
          {item.type === "identity" && <IdentitySection item={item} />}
          {item.type === "ssh" && <SshSection item={item} />}

          {item.fields.length > 0 && (
            <Section title={t("item.customFields")}>
              {item.fields.map((f) => (
                <DetailRow key={f.id} label={f.label || t("item.field")} value={f.value} secret={f.hidden} />
              ))}
            </Section>
          )}

          {item.type === "login" && <PasswordHistory key={item.id} item={item} />}

          {item.notes && (
            <Section title={t("item.notes")}>
              <p className="px-5 py-3.5 text-[14.5px] leading-6 text-fg whitespace-pre-wrap selectable">{item.notes}</p>
            </Section>
          )}

          <AttachmentsSection item={item} readOnly={!!trashed} />

          {linkedSubs.length > 0 && (
            <Section title={t(item.type === "card" ? "item.cardSubs" : "item.linkedSubs")}>
              {linkedSubs.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => navigate("subscriptions", s.id)}
                  className="flex items-center gap-3 w-full px-5 py-3 border-b border-line last:border-b-0 hover:bg-hover cursor-pointer text-left"
                >
                  <Repeat size={15} className="text-fg-3" />
                  <span className="text-sm font-medium text-fg flex-1 truncate">{s.name}</span>
                  <Badge className={STATUS_STYLE[s.status]}>{statusLabel(s.status)}</Badge>
                  <span className="text-sm font-semibold text-fg tabular-nums">
                    {formatMoney(s.price, s.currency)}
                    <span className="text-fg-3 font-medium">/{cycleShort(s.cycle)}</span>
                  </span>
                </button>
              ))}
            </Section>
          )}

          <div className="text-[12px] font-medium text-fg-4 px-1 flex flex-col gap-0.5">
            <span>{t("item.created", { date: formatDate(item.createdAt.slice(0, 10)) })}</span>
            <span>{t("item.updated", { when: relativeTime(item.updatedAt) })}</span>
            {item.type === "login" && <span>{t("item.pwChanged", { when: relativeTime(item.passwordUpdatedAt) })}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
