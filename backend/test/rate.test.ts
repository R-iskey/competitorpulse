import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createPollQueue, type PollQueue } from "../src/polling/queue.js";
import { createAdaptiveRate, readRate, type AdaptiveRate } from "../src/polling/rate.js";
import { testRedis, uniqueName } from "./helpers/redis.js";

describe("adaptive rate", () => {
  let queue: PollQueue;
  let rate: AdaptiveRate;

  beforeEach(async () => {
    queue = createPollQueue(testRedis(), uniqueName("rate"));
    rate = createAdaptiveRate(queue, testRedis(), 5);
    await queue.waitUntilReady();
    while ((await readRate(queue, rate)) === null) await sleep(20);
  });
  afterEach(async () => {
    await rate.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  test("answers to one burst lower the rate once", async () => {
    const burst = Date.now() - 10;
    const rates = await Promise.all(Array.from({ length: 20 }, () => rate.lower(burst, 0)));
    expect(rates).toEqual(Array(20).fill(4));
    expect(await queue.getGlobalRateLimit()).toMatchObject({ max: 1, duration: 250 });
    await sleep(5);
    expect(await rate.lower(Date.now(), 0)).toBeCloseTo(3.2);
  });

  test("the rate never reaches zero", async () => {
    for (let count = 0; count < 40; count += 1) await rate.lower(Date.now() + count * 1000, 0);
    expect(await rate.current()).toBeCloseTo(0.05);
  });

  test("the rate recovers step by step until the limit of the queue is gone", async () => {
    await rate.lower(Date.now(), 0);
    let now = Date.now();
    const steps: number[] = [];
    for (let minute = 0; minute < 4; minute += 1) {
      now += 60_000;
      await rate.recover(now);
      // A second worker in the same minute does not raise it again.
      await rate.recover(now + 1000);
      steps.push(Math.round((await rate.current()) * 100) / 100);
    }
    expect(steps).toEqual([4.25, 4.5, 4.75, 5]);
    expect(await queue.getGlobalRateLimit()).toBeNull();
  });

  test("a stored rate above a new, lower setting is not used", async () => {
    await rate.lower(Date.now(), 0);
    expect(await queue.getGlobalRateLimit()).not.toBeNull();
    const restarted = createAdaptiveRate(queue, testRedis(), 3);
    await restarted.start();
    expect(await queue.getGlobalRateLimit()).toBeNull();
    expect(await restarted.current()).toBe(3);
    await restarted.close();
  });

  test("a long pause is not shortened by answers that arrive with it", async () => {
    await Promise.all([10_000, 1000, 500, 2000].map((pause) => rate.lower(Date.now(), pause)));
    expect(await queue.getRateLimitTtl()).toBeGreaterThan(9000);
  });

  test("a pause is visible, and a missing Redis is reported as unknown", async () => {
    expect(await readRate(queue, rate)).toEqual({ requestsPerSecond: 5, pausedUntil: null });
    await queue.rateLimit(10_000);
    const paused = await readRate(queue, rate);
    expect(paused?.pausedUntil?.getTime()).toBeGreaterThan(Date.now() + 8000);

    const lostQueue = createPollQueue({ host: "127.0.0.1", port: 1 }, "lost");
    lostQueue.on("error", () => undefined);
    const lostRate = createAdaptiveRate(lostQueue, { host: "127.0.0.1", port: 1 }, 5);
    expect(await readRate(lostQueue, lostRate)).toBeNull();
    await lostRate.close();
    await lostQueue.close();
  });
});
