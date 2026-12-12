import { useState } from "react";
import { Field, Input } from "@/components/kit";
import { api, DEFAULT_SERVER, type RecoveryKitResult } from "@/lib/api";
import type { CacheState } from "@/lib/sync/engine";
import type { VaultData } from "@/lib/types";
import { t } from "@/i18n";
import { checkNewPassword, CodeInput, EmailFields, ErrorText, FlowCard, mailLang, NewPasswordFields, Notice, SubmitButton } from "./common";
import { RecoveryKit } from "./RecoveryKit";
import { AfterSignIn } from "./moves";

export interface RecoveryProps {
  initialEmail?: string;
  initialServer?: string;
  /** `account.keyra` exists on this device (its cache is kept when it is the same account). */
  accountExists: boolean;
  localExists: boolean;
  local?: VaultData;
  onCancel: () => void;
  onDone: (state: CacheState, note?: string, downloading?: boolean) => void;
  onRolledBack: () => void;
  onSignIn: (message: string, email: string, server: string) => void;
  /** `accountExists`: the cache JSON of the (kept) account file, opened with the new password. */
  onUnlocked: (json: string) => void;
}

type Step = { kind: "email" } | { kind: "details" } | { kind: "kit"; kit: RecoveryKitResult } | { kind: "signedIn" };

/** email -> mailed code + recovery kit code + new master password -> the NEW kit -> into the account. */
export function RecoveryFlow({ initialEmail = "", initialServer = DEFAULT_SERVER, accountExists, localExists, local, onCancel, onDone, onRolledBack, onSignIn, onUnlocked }: RecoveryProps) {
  const [step, setStep] = useState<Step>({ kind: "email" });
  const [email, setEmail] = useState(initialEmail);
  const [server, setServer] = useState(initialServer);
  const [code, setCode] = useState("");
  const [kitCode, setKitCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);

  const sendCode = async () => {
    setError("");
    setBusy(true);
    try {
      await api.account.recoverStart(server.trim(), email, mailLang());
      setStep({ kind: "details" });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    setError("");
    const bad = checkNewPassword(password, confirm);
    if (bad) return setError(bad);
    setBusy(true);
    try {
      const kit = await api.account.recoverFinish({ server: server.trim(), email, code, recoveryCode: kitCode, newPassword: password });
      setKitCode("");
      setStep({ kind: "kit", kit });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const afterKit = async (kit: RecoveryKitResult) => {
    if (!kit.localSaved) return onSignIn(t("onboard.notSaved"), email, server);
    // An account file was here before: its cache (and unsynced edits) were kept if it is this account.
    if (accountExists) {
      try {
        onUnlocked(await api.account.unlock(password));
      } catch {
        onSignIn(t("onboard.notSaved"), email, server);
      }
      return;
    }
    setStep({ kind: "signedIn" });
  };

  switch (step.kind) {
    case "signedIn":
      return <AfterSignIn accountPassword={password} localExists={localExists} local={local} onDone={onDone} onRolledBack={onRolledBack} />;
    case "kit":
      return <RecoveryKit email={email.trim().toLowerCase()} code={step.kit.recoveryCode} replaced onContinue={() => void afterKit(step.kit)} />;
    case "details":
      return (
        <FlowCard title={t("onboard.recover.title")} description={t("onboard.codeSent", { email: email.trim() })} onBack={busy ? undefined : () => setStep({ kind: "email" })} onSubmit={finish}>
          <Field label={t("onboard.code")}>
            <CodeInput value={code} onChange={setCode} autoFocus />
          </Field>
          <Field label={t("onboard.recover.kit")}>
            <Input value={kitCode} onChange={(e) => setKitCode(e.target.value)} spellCheck={false} autoComplete="off" className="font-mono uppercase" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX" />
          </Field>
          <NewPasswordFields label={t("onboard.recover.newPassword")} password={password} setPassword={setPassword} confirm={confirm} setConfirm={setConfirm} />
          <Notice>{t("onboard.recover.note")}</Notice>
          <ErrorText error={error} />
          <SubmitButton busy={busy} disabled={code.length !== 6 || !kitCode.trim() || !password}>
            {t("onboard.recover.submit")}
          </SubmitButton>
        </FlowCard>
      );
    case "email":
      return (
        <FlowCard title={t("onboard.recover.title")} description={t("onboard.recover.desc")} onBack={busy ? undefined : onCancel} onSubmit={sendCode}>
          <EmailFields email={email} setEmail={setEmail} server={server} setServer={setServer} />
          <ErrorText error={error} />
          <SubmitButton busy={busy} disabled={!email.trim()}>
            {t("onboard.sendCode")}
          </SubmitButton>
        </FlowCard>
      );
  }
}
