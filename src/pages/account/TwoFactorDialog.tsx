import { useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { Loader2 } from "lucide-react";
import { Button, Field, Modal, SecretInput } from "@/components/kit";
import { api, type TotpSetup } from "@/lib/api";
import { needsRelogin, useVault } from "@/lib/store";
import { t } from "@/i18n";
import { CodeInput, ErrorText } from "./common";

type Step = { kind: "password" } | { kind: "scan"; setup: TotpSetup; qr: string };

/**
 * Two-step verification. Turning it on: master password (`2fa/setup`), then the QR code of
 * the `otpauth://` URI plus the secret as text, then a code from the app (`2fa/enable`).
 * Turning it off: master password and the current code (`2fa/disable`). The secret lives only
 * in this dialog's state and is dropped when it closes.
 */
export function TwoFactorDialog({ enabled, onClose, onChanged }: { enabled: boolean; onClose: () => void; onChanged: (on: boolean) => void }) {
  const { toast, copy, sync } = useVault();
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>("");

  const fail = (e: unknown) => {
    if (needsRelogin(e)) {
      sync.requireRelogin();
      onClose();
    }
    setError(e);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (enabled) {
        await api.account.twoFactorDisable(password, code);
        setPassword("");
        toast(t("settings.account.twoFactor.disabled"), "success");
        onChanged(false);
        onClose();
      } else if (step.kind === "password") {
        const setup = await api.account.twoFactorSetup(password);
        setPassword("");
        const qr = await QRCode.toDataURL(setup.uri, { margin: 1, width: 200, errorCorrectionLevel: "M" });
        setStep({ kind: "scan", setup, qr });
      } else {
        await api.account.twoFactorEnable(code);
        toast(t("settings.account.twoFactor.enabled"), "success");
        onChanged(true);
        onClose();
      }
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const scanning = !enabled && step.kind === "scan";
  const ready = enabled ? password.length > 0 && code.length === 6 : scanning ? code.length === 6 : password.length > 0;
  const title = enabled ? t("settings.account.twoFactor.disableTitle") : t("settings.account.twoFactor.enableTitle");
  const submitLabel = enabled ? t("settings.account.twoFactor.disable") : scanning ? t("settings.account.twoFactor.confirm") : t("settings.account.twoFactor.continue");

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
          <Button type="submit" form="twofactor-form" variant={enabled ? "danger" : "primary"} disabled={busy || !ready}>
            {busy && <Loader2 size={15} className="animate-spin" />}
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id="twofactor-form" onSubmit={submit} className="flex flex-col gap-4">
        {enabled ? (
          <>
            <p className="text-sm text-fg-3">{t("settings.account.twoFactor.disableDesc")}</p>
            <Field label={t("settings.account.delete.password")}>
              <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
            </Field>
            <Field label={t("settings.account.twoFactor.code")}>
              <CodeInput value={code} onChange={setCode} />
            </Field>
          </>
        ) : step.kind === "password" ? (
          <>
            <p className="text-sm text-fg-3">{t("settings.account.twoFactor.password")}</p>
            <Field label={t("settings.account.delete.password")}>
              <SecretInput value={password} onChange={setPassword} autoFocus placeholder="••••••••••" />
            </Field>
          </>
        ) : (
          <>
            <p className="text-sm text-fg-3">{t("settings.account.twoFactor.scan")}</p>
            <img src={step.qr} alt={t("settings.account.twoFactor.secretLabel")} width={200} height={200} className="self-center rounded-lg border border-line bg-white p-1" />
            <Field label={t("settings.account.twoFactor.secret")}>
              <div className="flex items-center gap-2">
                <code className="flex-1 min-w-0 break-all rounded-md bg-subtle px-2.5 py-2 font-mono text-xs text-fg select-all">{step.setup.secret}</code>
                <Button type="button" size="sm" onClick={() => copy(step.setup.secret, t("settings.account.twoFactor.secretLabel"))}>
                  {t("settings.account.twoFactor.copySecret")}
                </Button>
              </div>
            </Field>
            <Field label={t("settings.account.twoFactor.code")}>
              <CodeInput value={code} onChange={setCode} autoFocus />
            </Field>
          </>
        )}
        <ErrorText error={error} />
      </form>
    </Modal>
  );
}
