import { setTimeout as sleep } from "node:timers/promises";
import { Queue, RateLimitError, Worker, type Processor } from "bullmq";
import { Redis } from "ioredis";
import { describe, expect, test } from "vitest";
import { testRedis, uniqueName } from "./helpers/redis.js";

/** These tests check behaviour of BullMQ that the polling design depends on. */

const RATE = { max: 1, duration: 222 };

interface Setup {
  queue: Queue;
  startWorker: (processor: Processor) => Worker;
  close: () => Promise<void>;
}

function setup(db = 0): Setup {
  const name = uniqueName("rate");
  const queue = new Queue(name, {
    connection: testRedis(db),
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  const workers: Worker[] = [];
  return {
    queue,
    startWorker(processor) {
      const worker = new Worker(name, processor, {
        connection: testRedis(db),
        concurrency: 50,
        limiter: RATE,
      });
      worker.on("error", () => undefined);
      workers.push(worker);
      return worker;
    },
    async close() {
      await Promise.all(workers.map((worker) => worker.close(true)));
      await queue.obliterate({ force: true });
      await queue.close();
    },
  };
}

function jobs(count: number, prefix = "poll") {
  return Array.from({ length: count }, (_, index) => ({
    name: "poll",
    data: {},
    opts: { jobId: `${prefix}-${index}`, priority: 2 },
  }));
}

async function waitFor(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("Condition was not met in time");
    await sleep(20);
  }
}

function busiestSecond(starts: number[]): number {
  return Math.max(...starts.map((from) => starts.filter((at) => at >= from && at < from + 1000).length));
}

describe.concurrent("BullMQ rate limit", () => {
  test("slow parallel jobs start at the configured rate across two workers", async () => {
    const { queue, startWorker, close } = setup();
    const starts: number[] = [];
    const processor = async () => {
      starts.push(performance.now());
      await sleep(900);
    };
    startWorker(processor);
    startWorker(processor);
    await queue.addBulk(jobs(36));
    await waitFor(() => starts.length === 36);

    const perSecond = 35 / (((starts.at(-1) ?? 0) - (starts[0] ?? 0)) / 1000);
    expect(busiestSecond(starts)).toBeLessThanOrEqual(5);
    expect(perSecond).toBeGreaterThan(4);
    expect(perSecond).toBeLessThanOrEqual(4.6);
    await close();
  });

  test("a pause after a 429 stops all jobs, loses none and counts no failure", async () => {
    const { queue, startWorker, close } = setup();
    const starts: number[] = [];
    const done = new Set<string>();
    let pausedAt = 0;
    let failures = 0;
    const worker = startWorker(async (job) => {
      starts.push(performance.now());
      if (starts.length === 4) {
        await queue.rateLimit(2000);
        pausedAt = performance.now();
        throw new RateLimitError();
      }
      done.add(job.id ?? "");
    });
    worker.on("failed", () => (failures += 1));
    await queue.addBulk(jobs(10));
    await waitFor(() => done.size === 10);

    const duringPause = starts.filter((at) => at > pausedAt + 20 && at < pausedAt + 1900);
    expect(duringPause).toHaveLength(0);
    expect(failures).toBe(0);
    await close();
  });

  test("the rate can be lowered and restored while workers run", async () => {
    const { queue, startWorker, close } = setup();
    const starts: number[] = [];
    startWorker(() => {
      starts.push(performance.now());
      return Promise.resolve();
    });
    await queue.setGlobalRateLimit(1, 1000);
    await queue.addBulk(jobs(60));
    await sleep(4000);
    const slow = starts.length;
    await queue.removeGlobalRateLimit();
    await sleep(3000);
    const fast = starts.length - slow;

    expect(slow).toBeGreaterThanOrEqual(3);
    expect(slow).toBeLessThanOrEqual(5);
    expect(fast).toBeGreaterThanOrEqual(10);
    await close();
  });

  test("a queued job can be moved ahead, and a duplicate id is ignored", async () => {
    const { queue, startWorker, close } = setup();
    await queue.addBulk(jobs(5));
    await queue.add("poll", {}, { jobId: "poll-4", priority: 1 });
    const job = await queue.getJob("poll-4");
    await job?.changePriority({ priority: 1 });
    const order: string[] = [];
    startWorker((current) => {
      order.push(current.id ?? "");
      return Promise.resolve();
    });
    await waitFor(() => order.length === 5);
    await sleep(500);

    expect(order).toEqual(["poll-4", "poll-0", "poll-1", "poll-2", "poll-3"]);
    await close();
  });

  test("the worker keeps its own rate right after Redis loses all data", async () => {
    // This test has its own database, because it deletes everything in it.
    const { queue, startWorker, close } = setup(1);
    const starts: number[] = [];
    startWorker(() => {
      starts.push(performance.now());
      return Promise.resolve();
    });
    await queue.setGlobalRateLimit(1, 400);
    await queue.addBulk(jobs(3, "before"));
    await waitFor(() => starts.length === 3);

    const redis = new Redis({ ...(testRedis(1) as object) });
    await redis.flushdb();
    redis.disconnect();
    starts.length = 0;
    await queue.addBulk(jobs(12, "after"));
    await waitFor(() => starts.length === 12);

    expect(busiestSecond(starts)).toBeLessThanOrEqual(5);
    await close();
  });
});
