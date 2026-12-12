import { useState } from "react";
import { Field, SecretInput } from "@/components/kit";
import { api, DEFAULT_SERVER } from "@/lib/api";
import type { CacheState } from "@/lib/sync/engine";
import type { VaultData } from "@/lib/types";
import { t } from "@/i18n";
import { CodeInput, EmailFields, ErrorText, FlowCard, Notice, SubmitButton } from "./common";
import { AfterSignIn } from "./moves";

export interface SignInProps {
  /** A local vault file exists on this device (ask whether to move it in). */
  localExists: boolean;
  /** The unlocked local vault, when started from Settings. */
  local?: VaultData;
  initialEmail?: string;
  initialServer?: string;
  /** Shown above the form (e.g. "Couldn't be saved on this device, please sign in."). */
  message?: string;
  onCancel: () => void;
  onRecover: (email: string, server: string) => void;
  onDone: (state: CacheState, note?: string, downloading?: boolean) => void;
  onRolledBack: () => void;
}

/** Email + master password -> optional 2FA code -> (local vault: move or leave) -> first pull. */
export function SignInFlow({ localExists, local, initialEmail = "", initialServer = DEFAULT_SERVER, message, onCancel, onRecover, onDone, onRolledBack }: SignInProps) {
  const [email, setEmail] = useState(initialEmail);
  const [server, setServer] = useState(initialServer);
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError("");
    setBusy(true);
    try {
      const res = challenge ? await api.account.login2fa(challenge, code) : await api.account.login(server.trim(), email, password);
      if (res.status === "2fa") {
        setChallenge(res.challenge);
        setCode("");
      } else setSignedIn(true);
    } catch (e) {
      // A dead challenge cannot be retried: back to the password.
      if (e === "api:invalid_challenge") setChallenge(null);
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (signedIn) return <AfterSignIn accountPassword={password} localExists={localExists} local={local} onDone={onDone} onRolledBack={onRolledBack} />;

  if (challenge)
    return (
      <FlowCard title={t("onboard.signIn.twoFactor")} description={t("onboard.signIn.twoFactorDesc")} onBack={() => setChallenge(null)} onSubmit={submit}>
        <Field label={t("onboard.signIn.twoFactor")}>
          <CodeInput value={code} onChange={setCode} autoFocus />
        </Field>
        <ErrorText error={error} />
        <SubmitButton busy={busy} disabled={code.length !== 6}>
          {t("onboard.signIn.verify")}
        </SubmitButton>
      </FlowCard>
    );

  return (
    <FlowCard title={t("onboard.signIn.title")} description={t("onboard.signIn.desc")} onBack={busy ? undefined : onCancel} onSubmit={submit}>
      {message && <Notice tone="warn">{message}</Notice>}
      <EmailFields email={email} setEmail={setEmail} server={server} setServer={setServer} />
      <Field label={t("onboard.password")}>
        <SecretInput value={password} onChange={setPassword} placeholder="••••••••••" />
      </Field>
      <ErrorText error={error} />
      <SubmitButton busy={busy} disabled={!email.trim() || !password}>
        {t("onboard.signIn.submit")}
      </SubmitButton>
      <button type="button" onClick={() => onRecover(email, server)} disabled={busy} className="self-center text-xs font-semibold text-fg-3 hover:text-fg cursor-pointer">
        {t("lock.forgot")}
      </button>
    </FlowCard>
  );
}
