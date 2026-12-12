import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AFTER_SAVE_MS, BACKOFF_MS, FOCUS_MIN_GAP_MS, INCOMPLETE_MS, INTERVAL_MS, createScheduler, type RunOutcome } from "./schedule";

/** A run whose outcome the test decides; each call resolves after `ms` of fake time. */
function runner(outcomes: RunOutcome[] = [], ms = 0) {
  const calls: number[] = [];
  let running = 0;
  let maxRunning = 0;
  const run = vi.fn(async (): Promise<RunOutcome> => {
    calls.push(Date.now());
    running++;
    maxRunning = Math.max(maxRunning, running);
    if (ms) await new Promise((r) => setTimeout(r, ms));
    running--;
    return outcomes.length ? outcomes.shift()! : "ok";
  });
  return { run, calls, maxRunning: () => maxRunning };
}

describe("sync scheduler", () => {
  let focused = true;
  const hasFocus = () => focused;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    focused = true;
  });
  afterEach(() => vi.useRealTimers());

  it("uses the exact intervals", () => {
    expect(AFTER_SAVE_MS).toBe(2000);
    expect(INCOMPLETE_MS).toBe(2000);
    expect(INTERVAL_MS).toBe(60_000);
    expect(BACKOFF_MS).toEqual([15_000, 30_000, 60_000, 120_000, 300_000]);
  });

  it("debounces saves: one run 2 s after the last save", async () => {
    const r = runner();
    const s = createScheduler({ run: r.run, hasFocus });
    s.afterSave();
    await vi.advanceTimersByTimeAsync(1500);
    s.afterSave();
    await vi.advanceTimersByTimeAsync(1999);
    expect(r.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.calls).toEqual([3500]);
    s.dispose();
  });

  it("runs every 60 s only while the window is focused", async () => {
    const r = runner();
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    expect(r.calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls).toEqual([0, 60_000]);
    focused = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.calls).toEqual([0, 60_000]);
    s.dispose();
  });

  it("runs on window focus and resumes the 60 s timer", async () => {
    const r = runner();
    focused = false;
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(r.calls).toEqual([0]);
    focused = true;
    s.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.calls).toEqual([0, 120_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls).toEqual([0, 120_000, 180_000]);
    s.dispose();
  });

  it("backs off 15 s, 30 s, 60 s, 120 s, 300 s (cap) and resets on success", async () => {
    const r = runner(["retry", "retry", "retry", "retry", "retry", "retry", "ok", "retry"]);
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    for (const ms of [15_000, 30_000, 60_000, 120_000, 300_000, 300_000]) await vi.advanceTimersByTimeAsync(ms);
    const gaps = r.calls.slice(1).map((c, i) => c - r.calls[i]);
    expect(gaps).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 300_000]);
    // The 7th run succeeded: back to the 60 s cadence, then a failure starts again at 15 s.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls.length).toBe(8);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.calls.length).toBe(9);
    s.dispose();
  });

  it("does not shorten a backoff on save or focus; the explicit run still goes", async () => {
    const r = runner(["retry", "retry"]);
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    s.afterSave();
    s.focus();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.calls).toEqual([0]);
    await s.now();
    expect(r.calls).toEqual([0, 10_000]);
    s.dispose();
  });

  it("re-runs 2 s after an incomplete run", async () => {
    const r = runner(["incomplete"]);
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.calls).toEqual([0, 2000]);
    s.dispose();
  });

  it("is single-flight: a trigger during a run joins it and queues one follow-up", async () => {
    const r = runner([], 1000);
    const s = createScheduler({ run: r.run, hasFocus });
    const a = s.now();
    const b = s.now();
    s.afterSave();
    await vi.advanceTimersByTimeAsync(500);
    s.afterSave();
    await vi.advanceTimersByTimeAsync(500);
    await a;
    await b;
    expect(r.calls).toEqual([0]);
    // The saves during the run are covered by one run 2 s after the last save, never two at once.
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.calls).toEqual([0, 2500]);
    expect(r.maxRunning()).toBe(1);
    s.dispose();
  });

  it("a timer firing during a run waits for it, then runs once", async () => {
    const r = runner([], 3000);
    const s = createScheduler({ run: r.run, hasFocus });
    s.afterSave();
    await vi.advanceTimersByTimeAsync(2000); // run 1 starts at 2000, ends at 5000
    s.afterSave(); // due at 4000, while run 1 is still going
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.calls).toEqual([2000, 5000]);
    expect(r.maxRunning()).toBe(1);
    s.dispose();
  });

  it("stops every timer after 'stop' until a run succeeds", async () => {
    const r = runner(["stop"]);
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    s.afterSave();
    s.focus();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.calls).toEqual([0]);
    expect(s.paused()).toBe(true);
    await s.now();
    expect(s.paused()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls).toEqual([0, 600_000, 660_000]);
    s.dispose();
  });

  it("stop() pauses like a 'stop' outcome", async () => {
    const r = runner();
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    s.stop();
    s.afterSave();
    s.focus();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.calls).toEqual([0]);
    await s.now();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.calls).toEqual([0, 600_000, 660_000]);
    s.dispose();
  });

  it("stop() during a run stays stopped even if that run then succeeds", async () => {
    const r = runner(["ok", "ok"], 1000);
    const s = createScheduler({ run: r.run, hasFocus });
    const p = s.now();
    await vi.advanceTimersByTimeAsync(500);
    s.stop();
    await vi.advanceTimersByTimeAsync(500);
    await p;
    expect(s.paused()).toBe(true);
    s.afterSave();
    s.focus();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.calls).toEqual([0]);
    // An explicit run started after the stop (the re-login) resumes.
    const q = s.now();
    await vi.advanceTimersByTimeAsync(1000);
    await q;
    expect(s.paused()).toBe(false);
    s.dispose();
  });

  it("skips a focus run within 10 s of the last finished run", async () => {
    expect(FOCUS_MIN_GAP_MS).toBe(10_000);
    const r = runner();
    const s = createScheduler({ run: r.run, hasFocus });
    await s.now();
    await vi.advanceTimersByTimeAsync(9_999);
    s.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    s.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.calls).toEqual([0, 10_000]);
    s.dispose();
  });

  it("treats a rejected run as a retry", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("bug")).mockResolvedValue("ok");
    const s = createScheduler({ run, hasFocus });
    await s.now();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(run).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it("dispose cancels timers and ignores a run finishing afterwards", async () => {
    const r = runner(["retry"], 1000);
    const s = createScheduler({ run: r.run, hasFocus });
    const p = s.now();
    s.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    s.afterSave();
    s.focus();
    await s.now();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.calls).toEqual([0]);
  });
});
