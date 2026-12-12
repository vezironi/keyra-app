import { useState } from "react";
import { Field } from "@/components/kit";
import { api, DEFAULT_SERVER, type RecoveryKitResult } from "@/lib/api";
import { emptyVault } from "@/lib/defaults";
import { linkLocalVault, prepareLocalVault, type LinkResult, type PreparedVault } from "@/lib/account/link";
import { freshCache, serializeCache } from "@/lib/sync/cache";
import type { CacheState } from "@/lib/sync/engine";
import type { VaultData } from "@/lib/types";
import { t } from "@/i18n";
import { Busy, checkNewPassword, CodeInput, EmailFields, ErrorText, FlowCard, mailLang, NewPasswordFields, Notice, SubmitButton } from "./common";
import { RecoveryKit } from "./RecoveryKit";
import { moveDeps, MoveOutcomeView, SkippedList } from "./moves";

export interface SignUpProps {
  /** The unlocked local vault to link to the new account (from Settings). */
  local?: VaultData;
  onCancel: () => void;
  onDone: (state: CacheState, note?: string) => void;
  /** The link failed after the account was created: back to the local vault. */
  onRolledBack: () => void;
  /** The account exists but this device's file could not be written: sign in instead. */
  onSignIn: (message: string, email: string, server: string) => void;
}

type Step =
  | { kind: "email" }
  | { kind: "details" }
  | { kind: "converting" }
  | { kind: "skipped"; prepared: PreparedVault }
  | { kind: "working" }
  | { kind: "kit"; kit: RecoveryKitResult; link?: LinkResult; state?: CacheState }
  | { kind: "outcome"; prepared: PreparedVault; link: Extract<LinkResult, { state: CacheState }> };

/**
 * email -> mailed code + master password -> recovery kit. With `local`, the vault is linked:
 * its legacy attachments are converted first (files that can't be moved are listed), the
 * account is created with the vault as its cache, synced, and only then the local file is
 * retired (see lib/account/link.ts).
 */
export function SignUpFlow({ local, onCancel, onDone, onRolledBack, onSignIn }: SignUpProps) {
  const [step, setStep] = useState<Step>({ kind: "email" });
  const [email, setEmail] = useState("");
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);
  /** Converted once per flow and reused when the sign-up is retried (e.g. a mistyped code). */
  const [prepared, setPrepared] = useState<PreparedVault | null>(null);

  const sendCode = async () => {
    setError("");
    setBusy(true);
    try {
      await api.account.signupStart(server.trim(), email, mailLang());
      setStep({ kind: "details" });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const signup = (cache: string) => api.account.signupFinish({ server: server.trim(), email, code, password, lang: mailLang(), cache });

  const create = async (skippedOk = false) => {
    setError("");
    const bad = checkNewPassword(password, confirm);
    if (bad) return setError(bad);
    if (!local) {
      setStep({ kind: "working" });
      try {
        const state = freshCache(emptyVault());
        const kit = await signup(serializeCache(state, state.data));
        setStep({ kind: "kit", kit, state });
      } catch (e) {
        setError(e);
        setStep({ kind: "details" });
      }
      return;
    }
    let p = prepared;
    try {
      if (!p) {
        setStep({ kind: "converting" });
        p = await prepareLocalVault(local, (ids) => api.attachmentsConvertLegacy(ids));
        setPrepared(p);
      }
      if (p.skipped.length && !skippedOk) return setStep({ kind: "skipped", prepared: p });
      setStep({ kind: "working" });
      const link = await linkLocalVault(p, signup, moveDeps());
      setStep({ kind: "kit", kit: link.kit, link });
    } catch (e) {
      setError(e);
      setStep({ kind: "details" });
    }
  };

  const afterKit = (s: Extract<Step, { kind: "kit" }>) => {
    if (!s.kit.localSaved) return onSignIn(t("onboard.notSaved"), email, server);
    if (!s.link) return onDone(s.state ?? freshCache());
    if (s.link.outcome === "notSaved") return onSignIn(t("onboard.notSaved"), email, server);
    setStep({ kind: "outcome", prepared: prepared!, link: s.link });
  };

  switch (step.kind) {
    case "converting":
      return <Busy title={t("onboard.move.converting")} />;
    case "working":
      return <Busy title={local ? t("onboard.move.progress") : t("onboard.signUp.create")} />;
    case "skipped":
      return <SkippedList prepared={step.prepared} onBack={() => setStep({ kind: "details" })} onContinue={() => create(true)} />;
    case "kit":
      return <RecoveryKit email={email.trim().toLowerCase()} code={step.kit.recoveryCode} onContinue={() => afterKit(step)} />;
    case "outcome":
      return <MoveOutcomeView prepared={step.prepared} result={step.link} onDone={onDone} onRolledBack={onRolledBack} />;
    case "details":
      return (
        <FlowCard title={t("onboard.signUp.title")} description={t("onboard.codeSent", { email: email.trim() })} onBack={busy ? undefined : () => setStep({ kind: "email" })} onSubmit={() => create()}>
          <Field label={t("onboard.code")}>
            <CodeInput value={code} onChange={setCode} autoFocus />
          </Field>
          <NewPasswordFields password={password} setPassword={setPassword} confirm={confirm} setConfirm={setConfirm} />
          <Notice tone="warn">{t("onboard.kit.desc")}</Notice>
          <ErrorText error={error} />
          <SubmitButton busy={busy} disabled={code.length !== 6 || !password}>
            {t("onboard.signUp.create")}
          </SubmitButton>
          <button type="button" onClick={sendCode} disabled={busy} className="self-center text-xs font-semibold text-fg-3 hover:text-fg cursor-pointer">
            {t("onboard.resend")}
          </button>
        </FlowCard>
      );
    case "email":
      return (
        <FlowCard title={t("onboard.signUp.title")} description={local ? t("onboard.signUp.linkDesc") : t("onboard.signUp.desc")} onBack={busy ? undefined : onCancel} onSubmit={sendCode}>
          <EmailFields email={email} setEmail={setEmail} server={server} setServer={setServer} />
          <ErrorText error={error} />
          <SubmitButton busy={busy} disabled={!email.trim()}>
            {t("onboard.sendCode")}
          </SubmitButton>
        </FlowCard>
      );
  }
}
