/**
 * Runs writes one at a time, in the order they were queued. `idle()` resolves once every
 * write queued so far has finished (failed ones included), so "saved" can mean "on disk"
 * before the vault is locked.
 */
export interface WriteQueue {
  /** Queues `f`; the returned promise settles with that write. */
  enqueue(f: () => Promise<void>): Promise<void>;
  idle(): Promise<void>;
}

export function createWriteQueue(): WriteQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(f) {
      const p = tail.then(f);
      tail = p.catch(() => {});
      return p;
    },
    idle: () => tail,
  };
}
