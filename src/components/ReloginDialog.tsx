import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button, Field, Input, Modal, SecretInput } from "@/components/kit";
import { api, errorMessage } from "@/lib/api";
import { useVault } from "@/lib/store";
import { t } from "@/i18n";

/**
 * Asks for the master password (and a 2FA code when the server wants one) after
 * `session_expired` or `password_changed_local_failed`. Closing it keeps the vault usable
 * offline; syncing stays paused until the sign-in succeeds.
 */
export function ReloginDialog() {
  const { sync } = useVault();
  const open = sync.reloginOpen;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPassword("");
    setChallenge(null);
    setCode("");
    setError("");
    api.account
      .status()
      .then((s) => setEmail(s.email ?? ""))
      .catch(() => {});
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = challenge ? await api.account.login2fa(challenge, code.trim()) : await api.account.relogin(password);
      if (res.status === "2fa") {
        setChallenge(res.challenge);
        setPassword("");
      } else {
        setPassword("");
        sync.relogged();
      }
    } catch (err) {
      // A dead challenge cannot be retried: start over from the password.
      if (err === "api:invalid_challenge") setChallenge(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const ready = challenge ? code.trim().length > 0 : password.length > 0;

  return (
    <Modal
      open={open}
      onClose={() => !busy && sync.setReloginOpen(false)}
      title={t("sync.reloginDialog.title")}
      width="sm:max-w-md"
      footer={
        <>
          <Button type="button" onClick={() => sync.setReloginOpen(false)} disabled={busy}>
            {t("sync.reloginDialog.later")}
          </Button>
          <Button type="submit" form="relogin-form" variant="primary" disabled={busy || !ready}>
            {busy && <Loader2 size={16} className="animate-spin" />}
            {t(challenge ? "sync.reloginDialog.verify" : "sync.reloginDialog.submit")}
          </Button>
        </>
      }
    >
      <form id="relogin-form" onSubmit={submit} className="flex flex-col gap-4">
        <p className="text-sm text-fg-3">{t("sync.reloginDialog.desc")}</p>
        <Field label={t("sync.reloginDialog.email")}>
          <Input value={email} readOnly disabled />
        </Field>
        {challenge ? (
          <Field label={t("sync.reloginDialog.code")} hint={t("sync.reloginDialog.codeDesc")}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus className="font-mono" />
          </Field>
        ) : (
          <Field label={t("sync.reloginDialog.password")}>
            <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
          </Field>
        )}
        {error && <p className="text-sm font-medium text-red-600 dark:text-red-400">{error}</p>}
      </form>
    </Modal>
  );
}
