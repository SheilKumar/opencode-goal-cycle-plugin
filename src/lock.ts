/**
 * Minimal dependency-free keyed async mutex.
 *
 * Operations sharing a key run strictly one at a time in call order; an error
 * rejects only its caller (the lock is still released for the next queued
 * operation). Operations on different keys are independent. Keys are removed
 * once no operation is running or queued for them, so the map never grows
 * unbounded across sessions.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  /** Number of keys with an operation currently running or queued. */
  get size(): number {
    return this.tails.size;
  }

  /** True while an operation is running or queued for `key`. */
  isPending(key: string): boolean {
    return this.tails.has(key);
  }

  async run<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The tail resolves only after this operation's gate is released, so the
    // next queued operation waits even when `fn` throws or rejects.
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    try {
      await previous;
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}

export function createKeyedLock(): KeyedLock {
  return new KeyedLock();
}
