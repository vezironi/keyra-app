import { useEffect, useState } from "react";
import { Download, Loader2, LogOut, RefreshCw } from "lucide-react";
import { Button, Modal } from "@/components/kit";
import { isTauri } from "@/lib/api";
import { needsRelogin, useVault } from "@/lib/store";
import type { SignOutCheck } from "@/lib/account/signout";
import { ErrorText, Notice } from "@/pages/account/common";
import { exportAccountBackup } from "@/pages/account/exportBackup";
import { t } from "@/i18n";

type Stage = { kind: "checking" } | { kind: "ready"; check: SignOutCheck } | { kind: "anyway"; count: number };

/**
 * Sign-out with the guard (Global Constraints: refused while unsynced changes exist). Clear:
 * a plain confirmation. Blocked: "Sync now" and "Export"; when every blocker is a record sync
 * skipped (syncing again won't help) also "Sign out anyway", behind a second confirmation that
 * names the count. Opened through `signOut.setOpen(true)` from Settings, the sidebar menu or
 * the devices list.
 */
export function SignOutDialog() {
  const { signOut, sync, data, saveNow, toast } = useVault();
  const open = signOut.open;
  const [stage, setStage] = useState<Stage>({ kind: "checking" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>("");

  const recheck = async () => {
    setStage({ kind: "checking" });
    try {
      setStage({ kind: "ready", check: await signOut.check() });
    } catch (e) {
      setError(e);
      setStage({ kind: "ready", check: { blocked: true, issueOnly: false, count: 1 } });
    }
  };

  useEffect(() => {
    if (!open) return;
    setError("");
    void recheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const act = (f: () => Promise<void>) => async () => {
    setBusy(true);
    setError("");
    try {
      await f();
    } catch (e) {
      if (needsRelogin(e)) sync.requireRelogin();
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const syncNow = act(async () => {
    await sync.run();
    await recheck();
  });

  const exportNow = act(async () => {
    const r = await exportAccountBackup(data, saveNow);
    if (!r) return;
    if (r.missing) toast(t("settings.backup.exportedMissing", { count: r.missing }), "error");
    else toast(t("settings.account.signOut.exported"), "success");
  });

  const leave = (force: boolean) =>
    act(async () => {
      await signOut.run(force);
    });

  const close = () => !busy && signOut.setOpen(false);
  const check = stage.kind === "ready" ? stage.check : null;

  let body: React.ReactNode;
  let footer: React.ReactNode;
  if (stage.kind === "checking") {
    body = (
      <p className="flex items-center gap-2 text-sm text-fg-3">
        <Loader2 size={15} className="animate-spin" /> {t("settings.account.signOut.checking")}
      </p>
    );
    footer = <Button onClick={close}>{t("common.cancel")}</Button>;
  } else if (stage.kind === "anyway") {
    body = <Notice tone="warn">{t("settings.account.signOut.anywayConfirm", { count: stage.count })}</Notice>;
    footer = (
      <>
        <Button onClick={() => void recheck()} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button variant="danger" icon={LogOut} onClick={leave(true)} disabled={busy}>
          {t("settings.account.signOut.anyway")}
        </Button>
      </>
    );
  } else if (check && check.blocked) {
    body = (
      <Notice tone="warn">
        {t(check.issueOnly ? "settings.account.signOut.issueOnly" : "settings.account.signOut.blocked", { count: check.count })}
      </Notice>
    );
    footer = (
      <>
        {check.issueOnly && (
          <Button variant="danger" onClick={() => setStage({ kind: "anyway", count: check.count })} disabled={busy} className="mr-auto">
            {t("settings.account.signOut.anyway")}
          </Button>
        )}
        <Button icon={Download} onClick={exportNow} disabled={busy || !isTauri}>
          {t("settings.account.signOut.export")}
        </Button>
        <Button variant="primary" icon={RefreshCw} onClick={syncNow} disabled={busy}>
          {t("settings.account.signOut.syncNow")}
        </Button>
      </>
    );
  } else {
    body = <p className="text-sm text-fg-2">{t("settings.account.signOut.confirm")}</p>;
    footer = (
      <>
        <Button onClick={close} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button variant="danger" icon={LogOut} onClick={leave(false)} disabled={busy}>
          {busy && <Loader2 size={15} className="animate-spin" />}
          {t("settings.account.signOut.button")}
        </Button>
      </>
    );
  }

  return (
    <Modal open={open} onClose={close} title={check?.blocked ? t("settings.account.signOut.blockedTitle") : t("settings.account.signOut.title")} width="sm:max-w-md" footer={footer}>
      <div className="flex flex-col gap-3">
        {body}
        <ErrorText error={error} />
      </div>
    </Modal>
  );
}
