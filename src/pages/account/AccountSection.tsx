import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, Coffee, FolderInput, KeyRound, Loader2, LogIn, LogOut, RefreshCw, ShieldCheck, Trash2, UserPlus, UserX } from "lucide-react";
import { Button, ConfirmModal, Field, Modal, SecretInput } from "@/components/kit";
import { api, errorMessage, isTauri, type AccountInfo, type Leftover } from "@/lib/api";
import type { ImportMarker } from "@/lib/sync/engine";
import { needsRelogin, useVault } from "@/lib/store";
import { isDemo } from "@/lib/demo";
import { BUY_ME_A_COFFEE_URL } from "@/lib/links";
import { sameVault } from "@/lib/account/link";
import { cn, formatBytes, relativeSince } from "@/lib/format";
import { openExternal } from "@/pages/vault/ItemDetail";
import { getLocale, t } from "@/i18n";
import { checkNewPassword, CodeInput, ErrorText, NewPasswordFields, Notice } from "./common";
import { RecoveryKit } from "./RecoveryKit";
import { TwoFactorDialog } from "./TwoFactorDialog";
import { DevicesList } from "./DevicesList";

/** A labelled setting row, as in SettingsPage. */
function Row({ label, description, children }: { label: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="py-4 border-b border-line last:border-b-0">
      <div className="text-sm font-semibold text-fg">{label}</div>
      {description && <p className="text-xs font-medium text-fg-3 mt-0.5">{description}</p>}
      <div className="mt-2.5">{children}</div>
    </div>
  );
}

/** Buy Me a Coffee (Settings -> Account and the version row). */
export function CoffeeRow() {
  return (
    <Row label={t("settings.account.coffee.title")} description={t("settings.account.coffee.desc")}>
      <Button icon={Coffee} onClick={() => openExternal(BUY_ME_A_COFFEE_URL)}>
        {t("settings.account.coffee.button")}
      </Button>
    </Row>
  );
}

/** Errors from re-authenticating account calls: a forced re-login opens the dialog. */
function useAccountError() {
  const { sync } = useVault();
  return useCallback(
    (e: unknown) => {
      if (needsRelogin(e)) sync.requireRelogin();
    },
    [sync],
  );
}

/** Settings -> Account: link card in local mode, the account's settings in account mode. */
export function AccountSection() {
  const { mode } = useVault();
  return mode === "account" ? <AccountSettings /> : <LinkCard />;
}

function LinkCard() {
  const { startAccountFlow, toast } = useVault();
  const [busy, setBusy] = useState(false);
  const start = async (flow: "signup" | "signin") => {
    setBusy(true);
    try {
      await startAccountFlow(flow);
    } catch (e) {
      toast(errorMessage(e), "error");
      setBusy(false);
    }
  };
  return (
    <>
      <Row label={t("settings.account.link")} description={t("settings.account.linkDesc")}>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" icon={UserPlus} onClick={() => start("signup")} disabled={busy || isDemo}>
            {t("settings.account.linkNew")}
          </Button>
          <Button icon={LogIn} onClick={() => start("signin")} disabled={busy || isDemo}>
            {t("settings.account.linkExisting")}
          </Button>
        </div>
      </Row>
      <CoffeeRow />
    </>
  );
}

function AccountSettings() {
  const { signOut } = useVault();
  const onError = useAccountError();
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [infoError, setInfoError] = useState<unknown>("");
  const [dialog, setDialog] = useState<"password" | "kit" | "twoFactor" | "delete" | "cancelDeletion" | null>(null);

  const load = useCallback(async () => {
    setInfoError("");
    try {
      setInfo(await api.account.request<AccountInfo>("GET", "/v1/account"));
    } catch (e) {
      onError(e);
      setInfoError(e);
    }
  }, [onError]);

  useEffect(() => {
    void load();
    // Once per visit (`load` changes identity with the store).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => setDialog(null);

  return (
    <>
      {info?.deletionScheduledFor && (
        <div className="mt-4 flex gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-200">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <div className="flex flex-col gap-2">
            <p className="text-sm font-semibold">
              {t("settings.account.deletion.banner", { date: new Date(info.deletionScheduledFor).toLocaleString(getLocale(), { dateStyle: "long", timeStyle: "short" }) })}
            </p>
            <p className="text-xs font-medium">{t("settings.account.deletion.bannerHow")}</p>
            <Button size="sm" className="self-start" onClick={() => setDialog("cancelDeletion")}>
              {t("settings.account.deletion.cancel")}
            </Button>
          </div>
        </div>
      )}

      <Row label={t("settings.account.signedIn")}>
        {info ? (
          <span className="text-sm font-medium text-fg">{info.email}</span>
        ) : infoError ? (
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-red-600 dark:text-red-400">
              {t("settings.account.loadFailed")}: {errorMessage(infoError)}
            </span>
            <Button size="sm" icon={RefreshCw} onClick={() => void load()}>
              {t("settings.account.retry")}
            </Button>
          </div>
        ) : (
          <Loader2 size={16} className="animate-spin text-fg-3" />
        )}
      </Row>

      {info && (
        <Row label={t("settings.account.storage")}>
          <div className="flex flex-col gap-2.5">
            <Meter label={t("settings.account.storageAttachments", { used: formatBytes(info.storageUsed), quota: formatBytes(info.storageQuota) })} used={info.storageUsed} quota={info.storageQuota} />
            <Meter label={t("settings.account.storageRecords", { used: formatBytes(info.recordBytes), quota: formatBytes(info.recordQuota) })} used={info.recordBytes} quota={info.recordQuota} />
          </div>
        </Row>
      )}

      <Row label={t("settings.account.devices.title")} description={t("settings.account.devices.desc")}>
        <DevicesList />
      </Row>

      <Row label={t("settings.account.twoFactor.title")} description={t("settings.account.twoFactor.desc")}>
        <div className="flex items-center gap-3">
          <span className={cn("flex items-center gap-1.5 text-sm font-semibold", info?.totpEnabled ? "text-emerald-600 dark:text-emerald-400" : "text-fg-3")}>
            <ShieldCheck size={15} />
            {info ? t(info.totpEnabled ? "settings.account.twoFactor.on" : "settings.account.twoFactor.off") : "…"}
          </span>
          <Button size="sm" disabled={!info} onClick={() => setDialog("twoFactor")}>
            {t(info?.totpEnabled ? "settings.account.twoFactor.disable" : "settings.account.twoFactor.enable")}
          </Button>
        </div>
      </Row>

      <Row label={t("settings.account.kit.title")} description={t("settings.account.kit.desc")}>
        <Button icon={KeyRound} onClick={() => setDialog("kit")}>
          {t("settings.account.kit.rotate")}
        </Button>
      </Row>

      <Row label={t("settings.account.password.title")} description={t("settings.account.password.desc")}>
        <Button icon={KeyRound} onClick={() => setDialog("password")}>
          {t("settings.account.password.change")}
        </Button>
      </Row>

      <Leftovers />

      <Row label={t("settings.account.signOut.title")} description={t("settings.account.signOut.desc")}>
        <Button icon={LogOut} onClick={() => signOut.setOpen(true)}>
          {t("settings.account.signOut.button")}
        </Button>
      </Row>

      <Row label={t("settings.account.delete.button")} description={t("settings.account.delete.desc")}>
        <Button variant="danger" icon={UserX} onClick={() => setDialog("delete")}>
          {t("settings.account.delete.button")}
        </Button>
      </Row>

      <CoffeeRow />

      {dialog === "password" && <AccountPasswordModal onClose={close} onChanged={() => void load()} />}
      {dialog === "kit" && <RotateKitModal email={info?.email ?? ""} onClose={close} />}
      {dialog === "twoFactor" && info && <TwoFactorDialog enabled={info.totpEnabled} onClose={close} onChanged={(on) => setInfo({ ...info, totpEnabled: on })} />}
      {dialog === "delete" && <DeleteAccountModal email={info?.email ?? ""} onClose={close} />}
      {dialog === "cancelDeletion" && <CancelDeletionModal onClose={close} onDone={() => void load()} />}
    </>
  );
}

function Meter({ label, used, quota }: { label: string; used: number; quota: number }) {
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-fg-2 tabular-nums">{label}</span>
      <div className="h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-subtle">
        <div className={cn("h-full rounded-full", pct > 90 ? "bg-red-500" : pct > 75 ? "bg-amber-500" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** A modal whose body is a form submitted by the footer's primary button. */
function FormModal({
  id,
  title,
  busy,
  ready,
  submitLabel,
  danger,
  onClose,
  onSubmit,
  children,
}: {
  id: string;
  title: string;
  busy: boolean;
  ready: boolean;
  submitLabel: string;
  danger?: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready && !busy) onSubmit();
  };
  return (
    <Modal
      open
      onClose={() => !busy && onClose()}
      title={title}
      width="sm:max-w-md"
      footer={
        <>
          <Button type="button" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={id} variant={danger ? "danger" : "primary"} disabled={busy || !ready}>
            {busy && <Loader2 size={15} className="animate-spin" />}
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={id} onSubmit={submit} className="flex flex-col gap-4">
        {children}
      </form>
    </Modal>
  );
}

/** `account_change_password`; a file that could not be updated forces a re-login. */
function AccountPasswordModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { toast } = useVault();
  const onError = useAccountError();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const rule = checkNewPassword(next, confirm);
    if (rule) return setError(rule);
    setError("");
    setBusy(true);
    try {
      await api.account.changePassword(current, next);
      setCurrent("");
      setNext("");
      setConfirm("");
      toast(t("settings.account.password.changed"), "success");
      onChanged();
      onClose();
    } catch (e) {
      onError(e);
      if (needsRelogin(e)) {
        toast(errorMessage(e), "error");
        onClose();
      } else setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormModal id="account-password" title={t("settings.account.password.change")} busy={busy} ready={!!current && !!next && !!confirm} submitLabel={busy ? t("settings.security.encrypting") : t("settings.account.password.change")} onClose={onClose} onSubmit={submit}>
      <Field label={t("settings.security.current")}>
        <SecretInput value={current} onChange={setCurrent} autoFocus />
      </Field>
      <NewPasswordFields password={next} setPassword={setNext} confirm={confirm} setConfirm={setConfirm} label={t("settings.security.new")} />
      <p className="text-xs text-fg-3">{t("settings.account.password.desc")}</p>
      <ErrorText error={error} />
    </FormModal>
  );
}

/** Password, then the new kit (shown once, like after sign-up). */
function RotateKitModal({ email, onClose }: { email: string; onClose: () => void }) {
  const { sync } = useVault();
  const onError = useAccountError();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState<{ recoveryCode: string; localSaved: boolean } | null>(null);
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError("");
    setBusy(true);
    try {
      const kit = await api.account.rotateKit(password);
      setPassword("");
      setCode(kit);
    } catch (e) {
      onError(e);
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (code)
    return (
      <div className="fixed inset-0 z-50 bg-canvas">
        <RecoveryKit
          email={email}
          code={code.recoveryCode}
          replaced
          onContinue={() => {
            if (!code.localSaved) sync.requireRelogin();
            onClose();
          }}
        />
      </div>
    );
  return (
    <FormModal id="rotate-kit" title={t("settings.account.kit.rotate")} busy={busy} ready={!!password} submitLabel={t("settings.account.kit.rotate")} onClose={onClose} onSubmit={submit}>
      <p className="text-sm text-fg-3">{t("settings.account.kit.desc")}</p>
      <Field label={t("settings.account.kit.password")}>
        <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
      </Field>
      <ErrorText error={error} />
    </FormModal>
  );
}

/** Immediate deletion: mailed code, then password + code; then the first-run screen. */
function DeleteAccountModal({ email, onClose }: { email: string; onClose: () => void }) {
  const { signOut, toast } = useVault();
  const onError = useAccountError();
  const [sent, setSent] = useState(false);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);

  const send = async () => {
    setError("");
    setBusy(true);
    try {
      await api.account.deleteStart();
      setSent(true);
    } catch (e) {
      onError(e);
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!sent) return send();
    setError("");
    setBusy(true);
    try {
      await api.account.delete(password, code);
      setPassword("");
      toast(t("settings.account.delete.deleted"), "success");
      signOut.gone();
    } catch (e) {
      onError(e);
      setError(e);
      setBusy(false);
    }
  };

  return (
    <FormModal
      id="delete-account"
      title={t("settings.account.delete.title")}
      busy={busy}
      ready={!sent || (!!password && code.length === 6)}
      submitLabel={sent ? t("settings.account.delete.confirm") : t("settings.account.delete.sendCode")}
      danger
      onClose={onClose}
      onSubmit={submit}
    >
      <Notice tone="warn">{t("settings.account.delete.explain")}</Notice>
      {sent && (
        <>
          <p className="text-sm text-fg-2">{t("settings.account.delete.codeSent", { email })}</p>
          <Field label={t("settings.account.delete.code")}>
            <CodeInput value={code} onChange={setCode} autoFocus />
          </Field>
          <Field label={t("settings.account.delete.password")}>
            <SecretInput value={password} onChange={setPassword} placeholder="••••••••••" />
          </Field>
          <button type="button" onClick={send} disabled={busy} className="self-start text-xs font-semibold text-fg-3 hover:text-fg cursor-pointer disabled:opacity-50">
            {t("settings.account.delete.resend")}
          </button>
        </>
      )}
      <ErrorText error={error} />
    </FormModal>
  );
}

/**
 * A pending email-only deletion is cancelled by any successful sign-in (API.md "Login"), so
 * this signs in again with the master password (keeping this device's cache), then revokes
 * the session it replaced so the devices list doesn't show this computer twice.
 */
function CancelDeletionModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { sync, toast } = useVault();
  const onError = useAccountError();
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);
  const [before, setBefore] = useState<string | null>(null);

  useEffect(() => {
    api.account
      .status()
      .then((s) => setBefore(s.sessionId))
      .catch(() => {});
  }, []);

  const submit = async () => {
    setError("");
    setBusy(true);
    try {
      const res = challenge ? await api.account.login2fa(challenge, code) : await api.account.relogin(password);
      if (res.status === "2fa") {
        setChallenge(res.challenge);
        setPassword("");
        return;
      }
      setPassword("");
      const after = await api.account.status().catch(() => null);
      if (before && after?.sessionId && after.sessionId !== before) await api.account.request("DELETE", `/v1/account/sessions/${encodeURIComponent(before)}`).catch(() => {});
      if (sync.status === "relogin") sync.relogged();
      const info = await api.account.request<AccountInfo>("GET", "/v1/account").catch(() => null);
      toast(info?.deletionScheduledFor ? t("settings.account.deletion.stillScheduled") : t("settings.account.deletion.cancelled"), info?.deletionScheduledFor ? "error" : "success");
      onDone();
      onClose();
    } catch (e) {
      if (e === "api:invalid_challenge") setChallenge(null);
      onError(e);
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormModal
      id="cancel-deletion"
      title={t("settings.account.deletion.cancel")}
      busy={busy}
      ready={challenge ? code.length === 6 : !!password}
      submitLabel={t("settings.account.deletion.cancel")}
      onClose={onClose}
      onSubmit={submit}
    >
      {challenge ? (
        <Field label={t("settings.account.deletion.code")} hint={t("settings.account.deletion.codeDesc")}>
          <CodeInput value={code} onChange={setCode} autoFocus />
        </Field>
      ) : (
        <>
          <p className="text-sm text-fg-3">{t("settings.account.deletion.cancelDesc")}</p>
          <Field label={t("settings.account.delete.password")}>
            <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
          </Field>
        </>
      )}
      <ErrorText error={error} />
    </FormModal>
  );
}

/**
 * Files earlier flows left in the data dir: a `vault.keyra` still here in account mode
 * (move it into the account, or keep it aside), `vault-left-*` and `account-replaced-*`
 * files (delete). Shown only when there is something.
 */
function Leftovers() {
  const { toast, importLocal, pendingImport, finishImport, clearImport } = useVault();
  const [vaultHere, setVaultHere] = useState(false);
  /** The leftover vault is the one a partial import already merged (offer completing it, never a re-import). */
  const [imported, setImported] = useState<ImportMarker | null>(null);
  const [files, setFiles] = useState<Leftover[]>([]);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<Leftover | null>(null);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    if (!isTauri) return;
    const [s, list] = await Promise.all([api.status().catch(() => null), api.account.leftovers().catch(() => [] as Leftover[])]);
    setVaultHere(!!s?.exists);
    const m = pendingImport();
    // Only a provably identical file is "already imported" (retry, which retires it); a
    // different or unidentifiable one is offered as a normal import.
    setImported(m && s && sameVault(m, s) ? m : null);
    setFiles([...list].sort((a, b) => a.name.localeCompare(b.name)));
  }, [pendingImport]);

  useEffect(() => {
    void load();
  }, [load]);

  const retry = async () => {
    setBusy(true);
    try {
      const res = await finishImport();
      if (res === "done") toast(t("settings.account.leftovers.retryDone"), "success");
      else if (res === "partial") toast(t("settings.account.leftovers.retryPartial"), "error");
      else if (res === "changed") toast(t("settings.account.leftovers.retryChanged"), "error");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const keepAside = async () => {
    setBusy(true);
    try {
      const path = await api.vaultKeepAside();
      // The file is no longer at vault.keyra: nothing left to complete.
      await clearImport();
      toast(t("settings.account.leftovers.keptAside", { path }), "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (f: Leftover) => {
    setBusy(true);
    try {
      await api.account.leftoverDelete(f.name);
      toast(t("settings.account.leftovers.deleted"), "success");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  if (!vaultHere && files.length === 0) return null;
  return (
    <Row label={t("settings.account.leftovers.title")} description={t("settings.account.leftovers.desc")}>
      <div className="flex flex-col gap-2">
        {vaultHere && (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
            <span className="text-sm font-semibold text-fg">{t("settings.account.leftovers.vault")}</span>
            <span className="text-xs font-medium text-fg-3">
              {imported ? t(imported.skipped > 0 ? "settings.account.leftovers.importedKept" : "settings.account.leftovers.imported") : t("settings.account.leftovers.vaultDesc")}
            </span>
            <div className="flex flex-wrap gap-2">
              {!imported ? (
                <Button size="sm" variant="primary" icon={FolderInput} disabled={busy} onClick={() => setImporting(true)}>
                  {t("settings.account.leftovers.import")}
                </Button>
              ) : (
                imported.skipped === 0 && (
                  <Button size="sm" variant="primary" icon={RefreshCw} disabled={busy} onClick={retry}>
                    {t("settings.account.leftovers.retry")}
                  </Button>
                )
              )}
              <Button size="sm" disabled={busy} onClick={keepAside}>
                {t("settings.account.leftovers.keepAside")}
              </Button>
            </div>
          </div>
        )}
        {files.map((f) => (
          <div key={f.name} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-xs font-semibold text-fg">{f.name}</div>
              <div className="text-xs font-medium text-fg-3">
                {t("settings.account.leftovers.fileDesc", {
                  kind: t(f.kind === "vaultLeft" ? "settings.account.leftovers.vaultLeft" : "settings.account.leftovers.accountReplaced"),
                  size: formatBytes(f.size),
                  when: f.modifiedMs ? relativeSince(f.modifiedMs) : "—",
                })}
              </div>
              {f.kind === "accountReplaced" && <div className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-400">{t("settings.account.leftovers.accountReplacedHint")}</div>}
            </div>
            <Button size="sm" variant="danger" icon={Trash2} disabled={busy} onClick={() => setDeleting(f)}>
              {t("settings.account.leftovers.delete")}
            </Button>
          </div>
        ))}
      </div>
      <ConfirmModal
        open={!!deleting}
        title={t("settings.account.leftovers.deleteTitle")}
        message={t(deleting?.kind === "accountReplaced" ? "settings.account.leftovers.deleteConfirmAccount" : "settings.account.leftovers.deleteConfirm", { name: deleting?.name ?? "" })}
        confirmLabel={t("settings.account.leftovers.delete")}
        onConfirm={() => deleting && void remove(deleting)}
        onClose={() => setDeleting(null)}
      />
      {importing && <ImportLocalModal onClose={() => setImporting(false)} importLocal={importLocal} />}
    </Row>
  );
}

/** The account password first (the import reopens the session after opening the local vault). */
function ImportLocalModal({ onClose, importLocal }: { onClose: () => void; importLocal: (password: string) => Promise<void> }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setError("");
    setBusy(true);
    try {
      await importLocal(password);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  return (
    <FormModal id="import-local" title={t("settings.account.leftovers.importTitle")} busy={busy} ready={!!password} submitLabel={t("settings.account.leftovers.import")} onClose={onClose} onSubmit={submit}>
      <p className="text-sm text-fg-3">{t("settings.account.leftovers.importDesc")}</p>
      <Field label={t("settings.account.leftovers.importPassword")}>
        <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
      </Field>
      <ErrorText error={error} />
    </FormModal>
  );
}
