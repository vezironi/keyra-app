import { describe, expect, it } from "vitest";
import { createWriteQueue } from "./writeQueue";

const later = () => {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { p, resolve, reject };
};

describe("write queue", () => {
  it("runs writes in order, one at a time", async () => {
    const q = createWriteQueue();
    const log: string[] = [];
    const a = later();
    const pa = q.enqueue(async () => {
      log.push("a start");
      await a.p;
      log.push("a end");
    });
    const pb = q.enqueue(async () => void log.push("b"));
    await Promise.resolve();
    expect(log).toEqual(["a start"]);
    a.resolve();
    await Promise.all([pa, pb]);
    expect(log).toEqual(["a start", "a end", "b"]);
  });

  it("idle() waits for writes already queued (lock must not overtake a queued save)", async () => {
    const q = createWriteQueue();
    const gate = later();
    let saved = false;
    q.enqueue(() => gate.p);
    q.enqueue(async () => void (saved = true));
    let idle = false;
    const done = q.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    gate.resolve();
    await done;
    expect(saved).toBe(true);
  });

  it("a failed write rejects its own promise but neither blocks the queue nor idle()", async () => {
    const q = createWriteQueue();
    const bad = q.enqueue(() => Promise.reject("write_failed"));
    let ran = false;
    const good = q.enqueue(async () => void (ran = true));
    await expect(bad).rejects.toBe("write_failed");
    await good;
    await expect(q.idle()).resolves.toBeUndefined();
    expect(ran).toBe(true);
  });
});
