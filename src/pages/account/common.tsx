import { useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, Loader2, type LucideIcon } from "lucide-react";
import { Button, Field, Input, SecretInput } from "@/components/kit";
import { LogoMark } from "@/components/Logo";
import { DEFAULT_SERVER, errorParts, type MailLang } from "@/lib/api";
import { cn } from "@/lib/format";
import { passwordStrength, strengthColor, strengthLabel } from "@/lib/password";
import { getLanguage, t } from "@/i18n";

/** Same minimum as the local vault (`MIN_PASSWORD_LEN` in vault.rs and account/commands.rs). */
export const MIN_PASSWORD = 8;

export const mailLang = (): MailLang => (getLanguage() === "tr" ? "tr" : "en");

/** The lock-screen style card every onboarding step renders in. */
export function FlowCard({
  title,
  description,
  onBack,
  onSubmit,
  children,
}: {
  title: string;
  description?: ReactNode;
  onBack?: () => void;
  onSubmit?: () => void;
  children: ReactNode;
}) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };
  return (
    <div className="h-full overflow-y-auto flex items-center justify-center p-6 bg-canvas">
      <form onSubmit={submit} className="w-full max-w-sm flex flex-col animate-pop-in">
        <div className="flex items-center justify-between mb-5">
          <div className="w-11 h-11 rounded-xl bg-primary text-primary-fg flex items-center justify-center">
            <LogoMark size={24} />
          </div>
          {onBack && (
            <Button type="button" icon={ArrowLeft} onClick={onBack} size="sm">
              {t("onboard.back")}
            </Button>
          )}
        </div>
        <h1 className="text-2xl font-bold text-fg tracking-tight">{title}</h1>
        {description && <div className="text-sm font-medium text-fg-3 mt-1">{description}</div>}
        <div className="flex flex-col gap-4 mt-6 rounded-xl border border-line bg-surface p-5">{children}</div>
      </form>
    </div>
  );
}

/** A translated error; a server code without copy of its own is shown small beside it. */
export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const { text, code } = errorParts(error);
  return (
    <p className="text-sm font-medium text-red-600 dark:text-red-400">
      {text}
      {code && <span className="ml-1.5 font-mono text-[11px] opacity-70">{code}</span>}
    </p>
  );
}

export function Notice({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warn" }) {
  return (
    <div
      className={cn(
        "rounded-lg p-3 text-xs font-medium",
        tone === "warn" ? "bg-amber-500/10 text-amber-800 dark:text-amber-300" : "bg-subtle text-fg-2",
      )}
    >
      {children}
    </div>
  );
}

export function SubmitButton({ busy, disabled, children }: { busy: boolean; disabled?: boolean; children: ReactNode }) {
  return (
    <Button type="submit" variant="primary" disabled={busy || disabled} className="w-full">
      {busy && <Loader2 size={16} className="animate-spin" />}
      {children}
    </Button>
  );
}

/** Email plus the server address under "Advanced" (default https://api.keyra.live). */
export function EmailFields({
  email,
  setEmail,
  server,
  setServer,
}: {
  email: string;
  setEmail: (v: string) => void;
  server: string;
  setServer: (v: string) => void;
}) {
  const [open, setOpen] = useState(server !== DEFAULT_SERVER);
  return (
    <>
      <Field label={t("onboard.email")}>
        <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus autoComplete="email" />
      </Field>
      <div className="flex flex-col gap-2">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-1 self-start text-xs font-semibold text-fg-3 hover:text-fg cursor-pointer">
          <ChevronDown size={13} className={cn("transition-transform", !open && "-rotate-90")} />
          {t("onboard.advanced")}
        </button>
        {open && (
          <Field label={t("onboard.server")} hint={t("onboard.serverHint")}>
            <Input value={server} onChange={(e) => setServer(e.target.value)} spellCheck={false} className="font-mono text-xs" />
          </Field>
        )}
      </div>
    </>
  );
}

/** New master password + confirmation, with the strength meter of the local setup. */
export function NewPasswordFields({
  password,
  setPassword,
  confirm,
  setConfirm,
  label = t("onboard.password"),
}: {
  password: string;
  setPassword: (v: string) => void;
  confirm: string;
  setConfirm: (v: string) => void;
  label?: string;
}) {
  const strength = passwordStrength(password);
  return (
    <>
      <Field label={label}>
        <SecretInput value={password} onChange={setPassword} placeholder="••••••••••" />
      </Field>
      <div className="-mt-2">
        <div className="flex gap-1">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className={cn("h-1 flex-1 rounded-full", password && i < Math.max(1, strength.score) ? strengthColor[strength.score] : "bg-subtle")} />
          ))}
        </div>
        <p className="text-xs text-fg-3 mt-1.5">{password ? t("strength.bits", { label: strengthLabel(strength), bits: strength.bits }) : t("onboard.passwordHint")}</p>
      </div>
      <Field label={t("onboard.passwordRepeat")}>
        <SecretInput value={confirm} onChange={setConfirm} placeholder="••••••••••" />
      </Field>
    </>
  );
}

/** The local rule (lock.tooShort / lock.mismatch), or "" when the pair is fine. */
export function checkNewPassword(password: string, confirm: string): string {
  if ([...password].length < MIN_PASSWORD) return t("lock.tooShort");
  if (password !== confirm) return t("lock.mismatch");
  return "";
}

export function CodeInput({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <Input
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={6}
      autoFocus={autoFocus}
      className="font-mono tracking-[0.3em]"
      placeholder="000000"
    />
  );
}

export function Busy({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 bg-canvas text-fg-3">
      <Loader2 className="animate-spin" />
      <p className="text-sm font-medium">{title}</p>
      {detail && <p className="text-xs font-medium tabular-nums">{detail}</p>}
    </div>
  );
}

export function ChoiceButton({
  icon: Icon,
  title,
  description,
  onClick,
  disabled,
  primary,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={
        "flex items-start gap-3 rounded-lg border p-3 text-left cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-default " +
        (primary ? "border-primary bg-primary/5 hover:bg-primary/10" : "border-line hover:bg-hover")
      }
    >
      <Icon size={18} className="mt-0.5 shrink-0 text-fg-2" />
      <span className="flex flex-col gap-0.5">
        <span className="text-sm font-semibold text-fg">{title}</span>
        {description && <span className="text-xs font-medium text-fg-3">{description}</span>}
      </span>
    </button>
  );
}

