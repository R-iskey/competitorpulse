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
    const rates = await Promise.all(Array.from({ length: 20 }, () => rate.lower(burst)));
    expect(rates).toEqual(Array(20).fill(4));
    expect(await queue.getGlobalRateLimit()).toMatchObject({ max: 1, duration: 250 });
    await sleep(5);
    expect(await rate.lower(Date.now())).toBeCloseTo(3.2);
  });

  test("the rate never reaches zero", async () => {
    for (let count = 0; count < 40; count += 1) await rate.lower(Date.now() + count * 1000);
    expect(await rate.current()).toBeCloseTo(0.05);
  });

  test("the rate recovers in steps to the configured one", async () => {
    await rate.lower(Date.now());
    await rate.recover();
    expect(await rate.current()).toBeCloseTo(4.25);
    // A second worker in the same minute does not raise it again.
    await rate.recover();
    expect(await rate.current()).toBeCloseTo(4.25);
  });

  test("a full recovery removes the limit of the queue", async () => {
    const almost = createAdaptiveRate(queue, testRedis(), 5);
    await rate.lower(Date.now());
    const lower = createAdaptiveRate(queue, testRedis(), 3);
    await sleep(100);
    // The configured rate is now below the stored one, for example after a restart with new settings.
    await lower.recover();
    expect(await queue.getGlobalRateLimit()).toBeNull();
    expect(await lower.current()).toBe(3);
    await Promise.all([almost.close(), lower.close()]);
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
