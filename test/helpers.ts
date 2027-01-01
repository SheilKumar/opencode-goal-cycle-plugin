import type { StorageLike } from "../src/state.ts";

/** In-memory JSON storage that mimics `ctx.storage` (values are cloned like JSON). */
export class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getCalls: string[] = [];
  setCalls: string[] = [];
  removeCalls: string[] = [];

  async get(key: string): Promise<unknown> {
    this.getCalls.push(key);
    const raw = this.data.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.setCalls.push(key);
    this.data.set(key, JSON.stringify(value));
  }

  async remove(key: string): Promise<void> {
    this.removeCalls.push(key);
    this.data.delete(key);
  }

  has(key: string): boolean {
    return this.data.has(key);
  }

  peek(key: string): unknown {
    const raw = this.data.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
}
