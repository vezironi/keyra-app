import { useState } from "react";
import { Field } from "@/components/kit";
import { api, DEFAULT_SERVER, type RecoveryKitResult } from "@/lib/api";
import { emptyVault } from "@/lib/defaults";
import { finishLink, linkLocalVault, prepareLocalVault, type MoveResult, type PreparedVault } from "@/lib/account/link";
import { freshCache, serializeCache } from "@/lib/sync/cache";
import type { CacheState } from "@/lib/sync/engine";
import type { VaultData } from "@/lib/types";
import { legalLinks } from "@/lib/links";
import { openExternal } from "@/pages/vault/ItemDetail";
import { t } from "@/i18n";
import { Busy, checkNewPassword, CodeInput, EmailFields, ErrorText, FlowCard, mailLang, NewPasswordFields, Notice, SubmitButton } from "./common";
import { RecoveryKit } from "./RecoveryKit";
import { importMarker, moveDeps, MoveOutcomeView, SkippedList } from "./moves";

/** Terms and privacy notice, readable before the email address leaves the device. */
function LegalNote({ server }: { server: string }) {
  const links = legalLinks(server, mailLang());
  if (!links) return null;
  const link = "font-semibold text-fg-2 underline underline-offset-2 hover:text-fg cursor-pointer";
  return (
    <div className="flex flex-col gap-1.5 text-xs font-medium text-fg-3">
      <p>{t("onboard.signUp.legal")}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <button type="button" className={link} onClick={() => openExternal(links.terms)}>
          {t("onboard.signUp.terms")}
        </button>
        <button type="button" className={link} onClick={() => openExternal(links.privacy)}>
          {t("onboard.signUp.privacy")}
        </button>
      </div>
    </div>
  );
}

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
  /** `prepared`: a link, whose move runs after the kit (behind its continue button). */
  | { kind: "kit"; kit: RecoveryKitResult; state: CacheState; prepared?: PreparedVault }
  | { kind: "outcome"; prepared: PreparedVault; result: MoveResult };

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
      // The kit comes back right after sign-up; the sync and uploads run after it was shown.
      // The marker: a vault.keyra a partial link leaves behind is completed later, never re-imported.
      const { kit, state } = await linkLocalVault(p, signup, await importMarker(p));
      setStep({ kind: "kit", kit, state, prepared: p });
    } catch (e) {
      setError(e);
      setStep({ kind: "details" });
    }
  };

  const afterKit = async (s: Extract<Step, { kind: "kit" }>) => {
    if (!s.kit.localSaved) return onSignIn(t("onboard.notSaved"), email, server);
    if (!s.prepared) return onDone(s.state);
    setStep({ kind: "working" });
    setStep({ kind: "outcome", prepared: s.prepared, result: await finishLink(s.prepared, s.state, moveDeps()) });
  };

  switch (step.kind) {
    case "converting":
      return <Busy title={t("onboard.move.converting")} />;
    case "working":
      return <Busy title={local ? t("onboard.move.progress") : t("onboard.signUp.create")} />;
    case "skipped":
      return <SkippedList prepared={step.prepared} onBack={() => setStep({ kind: "details" })} onContinue={() => create(true)} />;
    case "kit":
      return <RecoveryKit email={email.trim().toLowerCase()} code={step.kit.recoveryCode} onContinue={() => void afterKit(step)} />;
    case "outcome":
      return <MoveOutcomeView prepared={step.prepared} result={step.result} onDone={onDone} onRolledBack={onRolledBack} />;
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
          <LegalNote server={server} />
        </FlowCard>
      );
  }
}
