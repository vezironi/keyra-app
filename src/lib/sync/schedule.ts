/**
 * When account-mode sync runs (Global Constraints "Sync triggers"): on demand (unlock, the
 * toolbar button), on window focus, 2 s after the last local save, and every 60 s while the
 * window has focus. One run at a time: a trigger that comes due during a run waits for it
 * and then runs once; `now()` during a run joins it.
 *
 * The run reports how it went: `ok` (back to the 60 s cadence, backoff reset), `incomplete`
 * (more to do: again in 2 s), `retry` (offline or an error: backoff 15 s, 30 s, 60 s, 120 s,
 * then 300 s; saves and focus do not cut it short) or `stop` (re-login needed: no timer or
 * passive trigger runs until an explicit `now()` succeeds). A rejected run counts as `retry`.
 * `stop()` is the same from outside; a run already in flight when it is called cannot undo
 * it. A focus within 10 s of the last finished run is ignored.
 */
export type RunOutcome = "ok" | "incomplete" | "retry" | "stop";

export const AFTER_SAVE_MS = 2000;
export const INCOMPLETE_MS = 2000;
export const INTERVAL_MS = 60_000;
export const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
/** A focus within this long after the last run finished does not start another. */
export const FOCUS_MIN_GAP_MS = 10_000;

export interface SchedulerOptions {
  run: () => Promise<RunOutcome>;
  /** `document.hasFocus()` in the app; the 60 s timer only runs while it is true. */
  hasFocus: () => boolean;
}

export interface Scheduler {
  /** Runs now (or joins the run in flight); resolves when that run has finished. */
  now(): Promise<void>;
  /** A local save landed: run 2 s after the last one (debounced). */
  afterSave(): void;
  /** The window gained focus. */
  focus(): void;
  /** Same as a `stop` outcome (e.g. re-login needed, seen outside a run). */
  stop(): void;
  /** True after a `stop` until a run succeeds. */
  paused(): boolean;
  /** Cancels every timer; later triggers and outcomes are ignored. */
  dispose(): void;
}

type TimerKind = "save" | "interval" | "incomplete" | "backoff";

export function createScheduler({ run, hasFocus }: SchedulerOptions): Scheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let kind: TimerKind | null = null;
  let inflight: Promise<void> | null = null;
  /** A timer came due during a run. */
  let queued = false;
  let failures = 0;
  let stopped = false;
  let disposed = false;
  /** Bumped by `stop()`: a run that began before the latest stop cannot resume the scheduler. */
  let stopEpoch = 0;
  /** When the last run finished (ms), for the focus gap. */
  let lastFinished = -Infinity;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    kind = null;
  };

  const arm = (k: TimerKind, ms: number) => {
    clear();
    kind = k;
    timer = setTimeout(() => {
      timer = undefined;
      kind = null;
      if (k === "interval" && !hasFocus()) return; // focus() picks it up again
      if (inflight) queued = true;
      else void start();
    }, ms);
  };

  const settle = (outcome: RunOutcome, epoch: number) => {
    if (disposed) return;
    lastFinished = Date.now();
    // stop() came in while this run was in flight: it stays stopped whatever the run says.
    if (epoch !== stopEpoch) outcome = "stop";
    if (outcome === "stop") {
      stopped = true;
      queued = false;
      clear();
      return;
    }
    if (outcome === "retry") {
      queued = false;
      arm("backoff", BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]);
      failures++;
      return;
    }
    failures = 0;
    stopped = false;
    if (queued) {
      queued = false;
      clear();
      void start();
      return;
    }
    if (outcome === "incomplete") arm("incomplete", INCOMPLETE_MS);
    // A save during the run already armed its own (earlier) timer.
    else if (kind !== "save") arm("interval", INTERVAL_MS);
  };

  const start = (): Promise<void> => {
    if (inflight) return inflight;
    // This run covers whatever a pending timer was for.
    clear();
    queued = false;
    const epoch = stopEpoch;
    const p = (async () => {
      let outcome: RunOutcome;
      try {
        outcome = await run();
      } catch {
        outcome = "retry";
      }
      inflight = null;
      settle(outcome, epoch);
    })();
    inflight = p;
    return p;
  };

  /** Saves and focus wait out a backoff and do nothing after `stop`. */
  const passive = () => !disposed && !stopped && kind !== "backoff";

  return {
    now: () => (disposed ? Promise.resolve() : start()),
    afterSave: () => {
      if (passive()) arm("save", AFTER_SAVE_MS);
    },
    focus: () => {
      if (!passive() || Date.now() - lastFinished < FOCUS_MIN_GAP_MS) return;
      clear();
      if (inflight) queued = true;
      else void start();
    },
    stop: () => {
      stopEpoch++;
      stopped = true;
      queued = false;
      clear();
    },
    paused: () => stopped,
    dispose: () => {
      disposed = true;
      queued = false;
      clear();
    },
  };
}
