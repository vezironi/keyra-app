import { useEffect, useRef, useState } from "react";
import { HardDrive, LogIn } from "lucide-react";
import { Button, Field, SecretInput } from "@/components/kit";
import { api, errorMessage } from "@/lib/api";
import { emptyVault, migrate } from "@/lib/defaults";
import { finishMove, joinLocalVault, type ImportMarker, legacyAttachmentIds, prepareLocalVault, type MoveDeps, type MoveResult, type PreparedVault } from "@/lib/account/link";
import { applyRemovals, rebase, sync as runEngine, type CacheState, type Transport } from "@/lib/sync/engine";
import { freshCache, serializeCache } from "@/lib/sync/cache";
import { normalizeIds } from "@/lib/sync/records";
import { createTransport } from "@/lib/sync/transport";
import type { VaultData } from "@/lib/types";
import { t } from "@/i18n";
import { Busy, ChoiceButton, ErrorText, FlowCard, SubmitButton } from "./common";

/** The production transport, counting pulled records for the progress line. */
function countingTransport(onPulled?: (n: number) => void): Transport {
  const base = createTransport();
  let total = 0;
  return {
    ...base,
    pull: async (since, resume) => {
      const page = await base.pull(since, resume);
      total += page.records.length;
      onPulled?.(total);
      return page;
    },
  };
}

/**
 * `MoveDeps` over the open account session. `keepAccount`: a failed move leaves the account
 * on this device (importing a leftover local vault into an account already in use).
 */
export function moveDeps(onPulled?: (n: number) => void, keepAccount = false): MoveDeps {
  const tr = countingTransport(onPulled);
  return {
    sync: (state, data) => runEngine(state, data, tr),
    save: (cache) => api.account.save(cache),
    removeLocal: (ids) => applyRemovals(tr, ids),
    retire: (ids) => api.vaultRetire(ids),
    forget: () => (keepAccount ? Promise.resolve() : api.account.forget()),
  };
}

/** Pulls the account into a fresh cache and persists it. */
async function pullFresh(onPulled: (n: number) => void) {
  const tr = countingTransport(onPulled);
  const empty = emptyVault();
  const r = await runEngine(freshCache(empty), empty, tr);
  const rb = rebase(r, empty);
  await api.account.save(serializeCache(rb.state, rb.data));
  await applyRemovals(tr, rb.removeLocal);
  return { state: rb.state, data: rb.data, error: r.report.error };
}

/**
 * First pull after signing in: progress (records received) until the run settles. On an
 * error the user can retry or continue with what arrived (the app keeps syncing).
 */
export function FirstPull({ onDone }: { onDone: (state: CacheState) => void }) {
  const [count, setCount] = useState(0);
  const [failed, setFailed] = useState<{ error: string; state: CacheState } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const started = useRef(-1);

  useEffect(() => {
    if (started.current === attempt) return;
    started.current = attempt;
    setFailed(null);
    pullFresh(setCount)
      .then(({ state, error }) => (error ? setFailed({ error, state }) : onDone(state)))
      .catch((e) => setFailed({ error: typeof e === "string" ? e : "unknown", state: freshCache() }));
  }, [attempt, onDone]);

  if (!failed) return <Busy title={t("onboard.pull.title")} detail={count ? t("onboard.pull.count", { count }) : undefined} />;
  return (
    <FlowCard title={t("onboard.pull.title")} onSubmit={() => setAttempt((a) => a + 1)}>
      <p className="text-sm font-medium text-red-600 dark:text-red-400">{t("onboard.pull.failed", { error: errorMessage(failed.error) })}</p>
      <SubmitButton busy={false}>{t("onboard.move.retry")}</SubmitButton>
      <Button type="button" onClick={() => onDone(failed.state)}>
        {t("onboard.pull.offline")}
      </Button>
    </FlowCard>
  );
}

/**
 * The result of a link or join sync: `done` enters the account, `partial` offers a retry
 * (the local vault stays), `failed` returns to the (unchanged) local vault.
 */
export function MoveOutcomeView({
  prepared,
  result,
  onDone,
  onRolledBack,
  keepAccount,
}: {
  prepared: PreparedVault;
  result: MoveResult;
  keepAccount?: boolean;
  onDone: (state: CacheState, note?: string) => void;
  onRolledBack: () => void;
}) {
  const [current, setCurrent] = useState(result);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>("");

  const reported = useRef(false);
  useEffect(() => {
    if (current.outcome !== "done" || reported.current) return;
    reported.current = true;
    const note = current.retireError ? t("onboard.move.retireFailed", { error: errorMessage(current.retireError) }) : current.keptLocal ? t("onboard.move.keptLocal") : undefined;
    onDone(current.state, note);
  }, [current, onDone]);

  const retry = async () => {
    setBusy(true);
    setError("");
    try {
      setCurrent(await finishMove(prepared, current.state, current.data, moveDeps(undefined, keepAccount), current.pushed));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (current.outcome === "done") return <Busy title={t("onboard.move.progress")} />;
  if (current.outcome === "failed")
    return (
      <FlowCard title={current.restored ? t("onboard.move.importFailed") : t("onboard.move.failed")} onSubmit={onRolledBack}>
        {current.error && <ErrorText error={current.error} />}
        <SubmitButton busy={false}>{t("onboard.continue")}</SubmitButton>
      </FlowCard>
    );
  return (
    <FlowCard title={t("onboard.move.partial")} description={current.restoreFailed ? t("onboard.move.restoreFailedDesc") : t("onboard.move.partialDesc")} onSubmit={retry}>
      {current.error && <ErrorText error={current.error} />}
      <ErrorText error={error} />
      <SubmitButton busy={busy}>{t("onboard.move.retry")}</SubmitButton>
      <Button type="button" disabled={busy} onClick={() => onDone(current.state)}>
        {t("onboard.move.later")}
      </Button>
    </FlowCard>
  );
}

/** Legacy attachments that could not be converted: continue without them, or go back. */
export function SkippedList({ prepared, onContinue, onBack }: { prepared: PreparedVault; onContinue: () => void; onBack?: () => void }) {
  return (
    <FlowCard title={t("onboard.skipped.title")} description={t("onboard.skipped.desc")} onBack={onBack} onSubmit={onContinue}>
      <ul className="flex flex-col gap-1.5 max-h-56 overflow-y-auto">
        {prepared.skipped.map((s) => (
          <li key={s.legacyId} className="flex flex-col rounded-md bg-subtle px-3 py-2">
            <span className="text-sm font-medium text-fg truncate">{s.name}</span>
            <span className="text-xs text-fg-3">{errorMessage(s.reason)}</span>
          </li>
        ))}
      </ul>
      <SubmitButton busy={false}>{t("onboard.skipped.continue")}</SubmitButton>
    </FlowCard>
  );
}

type JoinStage =
  | { kind: "choose" }
  | { kind: "localPassword" }
  | { kind: "busy"; title: string; count?: number }
  | { kind: "skipped"; prepared: PreparedVault }
  | { kind: "outcome"; prepared: PreparedVault; result: MoveResult }
  | { kind: "pull" };

/**
 * After signing in (or recovering) on a device with no account file: when a local vault is
 * present, ask whether to move it into the account or leave it (kept as
 * `vault-left-<stamp>.keyra`); then the first pull. `accountPassword` reopens the account
 * session after the local vault had to be opened to convert its attachments.
 */
export function AfterSignIn({
  accountPassword,
  localExists,
  local,
  onDone,
  onRolledBack,
  keepAccount,
}: {
  accountPassword: string;
  localExists: boolean;
  /** A leftover local vault into an account already in use here: a failure never forgets it. */
  keepAccount?: boolean;
  /** The local vault already in memory (link/join started from Settings). */
  local?: VaultData;
  onDone: (state: CacheState, note?: string) => void;
  onRolledBack: () => void;
}) {
  const [stage, setStage] = useState<JoinStage>(localExists ? { kind: "choose" } : { kind: "pull" });
  const [localPassword, setLocalPassword] = useState("");
  const [error, setError] = useState<unknown>("");
  const [busy, setBusy] = useState(false);
  /** "Leave": where the local vault was kept, shown once inside the app. */
  const [leftNote, setLeftNote] = useState<string | undefined>();

  /** Merges `prepared` into the account (pull first, then push everything) and shows the result. */
  const move = async (prepared: PreparedVault) => {
    setStage({ kind: "busy", title: t("onboard.pull.title") });
    try {
      const pulled = await pullFresh((count) => setStage({ kind: "busy", title: t("onboard.pull.title"), count }));
      if (pulled.error) throw pulled.error;
      setStage({ kind: "busy", title: t("onboard.move.progress") });
      // A leftover vault into an account in use: remember which file was imported, so a
      // partial move is completed later instead of importing it a second time.
      let marker: ImportMarker | undefined;
      if (keepAccount) {
        const s = await api.status().catch(() => null);
        marker = { vaultModifiedMs: s?.modifiedMs ?? null, vaultSize: s?.size ?? null, at: new Date().toISOString(), retireIds: prepared.retireIds, skipped: prepared.skipped.length };
      }
      setStage({ kind: "outcome", prepared, result: await joinLocalVault(prepared, pulled.state, pulled.data, moveDeps(undefined, keepAccount), { keepAccount, marker }) });
    } catch (e) {
      setError(e);
      setStage({ kind: "choose" });
    }
  };

  const proceed = (prepared: PreparedVault) => (prepared.skipped.length ? setStage({ kind: "skipped", prepared }) : move(prepared));

  const chooseImport = async () => {
    setError("");
    // Without legacy attachments the vault in memory is enough; otherwise the local key is needed.
    if (local && legacyAttachmentIds(normalizeIds(local)).length === 0) return proceed(await prepareLocalVault(local, () => Promise.reject("unknown")));
    setStage({ kind: "localPassword" });
  };

  const unlockLocal = async () => {
    setError("");
    setBusy(true);
    let opened = false;
    try {
      // Opens the local vault (the account session is replaced meanwhile), converts its attachments...
      const data = migrate(JSON.parse(await api.unlock(localPassword)));
      opened = true;
      setStage({ kind: "busy", title: t("onboard.move.converting") });
      const prepared = await prepareLocalVault(data, (ids) => api.attachmentsConvertLegacy(ids));
      setLocalPassword("");
      // ...and reopens the account session.
      await api.account.unlock(accountPassword);
      opened = false;
      proceed(prepared);
    } catch (e) {
      setError(e);
      setStage({ kind: "localPassword" });
    } finally {
      if (opened) await api.account.unlock(accountPassword).catch(() => {});
      setBusy(false);
    }
  };

  const leave = async () => {
    setError("");
    setBusy(true);
    try {
      const path = await api.vaultKeepAside();
      setStage({ kind: "pull" });
      setLeftNote(t("onboard.join.left", { path }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  switch (stage.kind) {
    case "pull":
      return <FirstPull onDone={(state) => onDone(state, leftNote)} />;
    case "busy":
      return <Busy title={stage.title} detail={stage.count ? t("onboard.pull.count", { count: stage.count }) : undefined} />;
    case "skipped":
      return <SkippedList prepared={stage.prepared} onContinue={() => move(stage.prepared)} />;
    case "outcome":
      return <MoveOutcomeView prepared={stage.prepared} result={stage.result} onDone={onDone} onRolledBack={onRolledBack} keepAccount={keepAccount} />;
    case "localPassword":
      return (
        <FlowCard title={t("onboard.join.localPassword")} description={t("onboard.join.localPasswordDesc")} onBack={() => setStage({ kind: "choose" })} onSubmit={unlockLocal}>
          <Field label={t("onboard.join.localPassword")}>
            <SecretInput value={localPassword} onChange={setLocalPassword} autoFocus placeholder="••••••••••" />
          </Field>
          <ErrorText error={error} />
          <SubmitButton busy={busy} disabled={!localPassword}>
            {t("onboard.continue")}
          </SubmitButton>
        </FlowCard>
      );
    case "choose":
      return (
        <FlowCard title={t("onboard.join.title")} description={t("onboard.join.desc")}>
          <ChoiceButton icon={LogIn} title={t("onboard.join.import")} description={t("onboard.join.importDesc")} onClick={chooseImport} disabled={busy} />
          <ChoiceButton icon={HardDrive} title={t("onboard.join.leave")} description={t("onboard.join.leaveDesc")} onClick={leave} disabled={busy} />
          <ErrorText error={error} />
        </FlowCard>
      );
  }
}
