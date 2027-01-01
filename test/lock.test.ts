import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KeyedLock } from "../src/lock.ts";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

describe("KeyedLock", () => {
  it("runs operations for the same key strictly one at a time in call order", async () => {
    const lock = new KeyedLock();
    const events: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;

    const first = lock.run("session-a", async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      events.push("first:start");
      await wait(15);
      events.push("first:end");
      concurrent -= 1;
      return 1;
    });
    const second = lock.run("session-a", async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      events.push("second:start");
      events.push("second:end");
      concurrent -= 1;
      return 2;
    });
    const third = lock.run("session-a", () => {
      events.push("third");
      return 3;
    });

    assert.equal(lock.size, 1);
    assert.deepEqual(await Promise.all([first, second, third]), [1, 2, 3]);
    assert.deepEqual(events, ["first:start", "first:end", "second:start", "second:end", "third"]);
    assert.equal(maxConcurrent, 1);
    assert.equal(lock.size, 0);
    assert.equal(lock.isPending("session-a"), false);
  });

  it("releases the lock when an operation rejects so the next queued operation runs", async () => {
    const lock = new KeyedLock();
    const events: string[] = [];

    const failing = lock.run("session-a", async () => {
      events.push("failing:start");
      await wait(5);
      events.push("failing:throw");
      throw new Error("boom");
    });
    const next = lock.run("session-a", () => {
      events.push("next");
      return "ok";
    });

    await assert.rejects(failing, /boom/);
    assert.equal(await withTimeout(next, 200, "next operation was not released after rejection"), "ok");
    assert.deepEqual(events, ["failing:start", "failing:throw", "next"]);
    assert.equal(lock.size, 0);
  });

  it("runs operations for different keys independently", async () => {
    const lock = new KeyedLock();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const a = lock.run("session-a", async () => {
      await gateA;
      return "a";
    });
    const b = lock.run("session-b", async () => "b");

    try {
      assert.equal(await withTimeout(b, 200, "different key was blocked by session-a"), "b");
      assert.equal(lock.isPending("session-a"), true);
      assert.equal(lock.isPending("session-b"), false);
    } finally {
      releaseA();
      assert.equal(await a, "a");
    }
    assert.equal(lock.size, 0);
  });

  it("does not coordinate across separate KeyedLock instances (in-memory scope)", async () => {
    const lockA = new KeyedLock();
    const lockB = new KeyedLock();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const runningA = lockA.run("session-a", async () => {
      await gateA;
      return "a";
    });

    try {
      assert.equal(lockA.isPending("session-a"), true);
      assert.equal(lockB.isPending("session-a"), false);
      // lockB is independent and must not wait for lockA's in-flight work.
      assert.equal(await withTimeout(lockB.run("session-a", () => "b"), 200, "independent lock blocked"), "b");
    } finally {
      releaseA();
      assert.equal(await runningA, "a");
    }
    assert.equal(lockA.size, 0);
  });

  it("keeps an entry while work is queued and removes it once idle", async () => {
    const lock = new KeyedLock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const running = lock.run("session-a", async () => {
      await gate;
    });
    const queued = lock.run("session-a", async () => "done");
    const other = lock.run("session-b", async () => "other");

    assert.equal(lock.size, 2);
    assert.equal(await other, "other");
    assert.equal(lock.size, 1, "session-a still has running/queued work");
    release();
    await running;
    assert.equal(await queued, "done");
    assert.equal(lock.size, 0, "idle keys must be removed from the map");
  });
});
