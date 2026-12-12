import { useCallback, useEffect, useState } from "react";
import { Laptop, Loader2, LogOut } from "lucide-react";
import { Button, ConfirmModal } from "@/components/kit";
import { api, errorMessage, type AccountSession } from "@/lib/api";
import { needsRelogin, useVault } from "@/lib/store";
import { relativeSince } from "@/lib/format";
import { t } from "@/i18n";
import { ErrorText } from "./common";

/**
 * The account's signed-in devices (`GET /v1/account/sessions`), this one first and marked.
 * "Sign out" revokes another device's session; on this device it is the guarded sign-out.
 */
export function DevicesList() {
  const { signOut, sync, toast } = useVault();
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [error, setError] = useState<unknown>("");
  const [revoking, setRevoking] = useState<AccountSession | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const list = await api.account.request<AccountSession[]>("GET", "/v1/account/sessions");
      setSessions([...list].sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt.localeCompare(a.lastUsedAt)));
    } catch (e) {
      if (needsRelogin(e)) sync.requireRelogin();
      setError(e);
    }
  }, [sync]);

  useEffect(() => {
    void load();
    // Loaded once per visit; `sync` changes identity every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const revoke = async (s: AccountSession) => {
    setBusy(true);
    try {
      await api.account.request("DELETE", `/v1/account/sessions/${encodeURIComponent(s.id)}`);
      toast(t("settings.account.devices.revoked", { name: s.deviceName }), "success");
      await load();
    } catch (e) {
      if (needsRelogin(e)) sync.requireRelogin();
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };

  if (error) return <ErrorText error={error} />;
  if (!sessions) return <Loader2 size={16} className="animate-spin text-fg-3" />;
  if (sessions.length === 0) return <p className="text-xs font-medium text-fg-3">{t("settings.account.devices.empty")}</p>;
  return (
    <>
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {sessions.map((s) => (
          <li key={s.id} className="flex items-center gap-3 px-3 py-2.5">
            <Laptop size={16} className="shrink-0 text-fg-3" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-fg">
                <span className="truncate">{s.deviceName}</span>
                {s.current && <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">{t("settings.account.devices.current")}</span>}
              </div>
              <div className="text-xs font-medium text-fg-3">{t("settings.account.devices.lastUsed", { when: relativeSince(Date.parse(s.lastUsedAt)) })}</div>
            </div>
            <Button size="sm" icon={LogOut} disabled={busy} onClick={() => (s.current ? signOut.setOpen(true) : setRevoking(s))}>
              {t("settings.account.devices.revoke")}
            </Button>
          </li>
        ))}
      </ul>
      <ConfirmModal
        open={!!revoking}
        title={t("settings.account.devices.revokeTitle")}
        message={t("settings.account.devices.revokeConfirm", { name: revoking?.deviceName ?? "" })}
        confirmLabel={t("settings.account.devices.revoke")}
        onConfirm={() => revoking && void revoke(revoking)}
        onClose={() => setRevoking(null)}
      />
    </>
  );
}
