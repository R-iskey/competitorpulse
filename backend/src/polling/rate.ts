import { setTimeout as sleep } from "node:timers/promises";
import type { ConnectionOptions } from "bullmq";
import { Redis, type RedisOptions } from "ioredis";
import type { PollQueue } from "./queue.js";

const DROP_FACTOR = 0.8;
const RECOVERY_SHARE = 0.05;
const MIN_REQUESTS_PER_SECOND = 0.05;
const READ_TIMEOUT_MS = 500;

export function millisecondsBetweenRequests(requestsPerSecond: number): number {
  return Math.ceil(1000 / requestsPerSecond);
}

/**
 * Lowers the shared request rate when the source allows less than configured, and restores it slowly.
 * The state is in Redis, so it is the same for all workers. Without it, every worker uses the configured rate.
 */
export interface AdaptiveRate {
  /**
   * Pauses the queue and lowers the rate, unless the request started before the last drop.
   * Returns the current rate.
   */
  lower: (requestedAt: number, pauseMs: number) => Promise<number>;
  recover: (now?: number) => Promise<void>;
  /** Waits for Redis and applies the stored rate, but never more than the configured one. */
  start: () => Promise<void>;
  current: () => Promise<number>;
  close: () => Promise<void>;
}

/** Runs as one step, so several workers cannot apply the same drop twice. */
const LOWER_SCRIPT = `
local rate = tonumber(redis.call("HGET", KEYS[1], "rate") or ARGV[1])
local droppedAt = tonumber(redis.call("HGET", KEYS[1], "droppedAt") or "0")
if tonumber(ARGV[2]) > droppedAt then
  rate = math.max(rate * ${DROP_FACTOR}, tonumber(ARGV[4]))
  redis.call("HSET", KEYS[1], "rate", tostring(rate), "droppedAt", ARGV[3])
end
return tostring(rate)`;

/** With several workers, only the first one in each minute raises the rate. */
const RECOVER_SCRIPT = `
local rate = tonumber(redis.call("HGET", KEYS[1], "rate") or ARGV[1])
local raisedAt = tonumber(redis.call("HGET", KEYS[1], "raisedAt") or "0")
if tonumber(ARGV[2]) - raisedAt >= 50000 then
  rate = rate + tonumber(ARGV[1]) * ${RECOVERY_SHARE}
  redis.call("HSET", KEYS[1], "rate", tostring(rate), "raisedAt", ARGV[2])
end
if rate >= tonumber(ARGV[1]) then
  redis.call("DEL", KEYS[1])
  return ARGV[1]
end
return tostring(rate)`;

export function createAdaptiveRate(
  queue: PollQueue,
  connection: ConnectionOptions,
  configured: number,
): AdaptiveRate {
  const options: Omit<RedisOptions, "replyMapping"> = { ...(connection as RedisOptions), enableOfflineQueue: false };
  const redis = new Redis(options);
  // The queue has the same connection and already reports its problems.
  redis.on("error", () => undefined);
  const key = `${queue.name}:rate`;
  const lowest = Math.min(MIN_REQUESTS_PER_SECOND, configured);

  const apply = async (rate: number) => {
    // A rate on the queue replaces the one of the worker.
    if (rate >= configured) await queue.removeGlobalRateLimit();
    else await queue.setGlobalRateLimit(1, millisecondsBetweenRequests(rate));
  };

  const current = async () => Math.min(Number((await redis.hget(key, "rate")) ?? configured), configured);

  // Up to 50 polls can report a 429 together. One after another, none undoes what another one set.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const result = last.then(task);
    last = result.catch(() => undefined);
    return result;
  };

  return {
    lower: (requestedAt, pauseMs) =>
      inTurn(async () => {
        if (pauseMs > Math.max(0, await queue.getRateLimitTtl())) await queue.rateLimit(Math.ceil(pauseMs));
        const rate = Number(await redis.eval(LOWER_SCRIPT, 1, key, configured, requestedAt, Date.now(), lowest));
        await apply(rate);
        return rate;
      }),
    recover: (now = Date.now()) =>
      inTurn(async () => {
        if (redis.status !== "ready") return;
        await apply(Number(await redis.eval(RECOVER_SCRIPT, 1, key, configured, now)));
      }),
    start: async () => {
      const tryOnce = () =>
        inTurn(async () => {
          await apply(await current());
        }).then(
          () => true,
          () => false,
        );
      // Redis can also go away again at this very moment.
      while (redis.status !== "ready" || !(await tryOnce())) await sleep(100);
    },
    current,
    close: () => {
      redis.disconnect();
      return Promise.resolve();
    },
  };
}

export interface RateView {
  requestsPerSecond: number;
  /** End of a pause after a 429. */
  pausedUntil: Date | null;
}

/** Returns null when Redis does not answer in time. */
export async function readRate(queue: PollQueue, rate: AdaptiveRate): Promise<RateView | null> {
  const reading = Promise.all([rate.current(), queue.getRateLimitTtl()]).then(
    ([requestsPerSecond, waitMs]): RateView => {
      // Between two requests there is always a short wait.
      const isPause = waitMs > millisecondsBetweenRequests(requestsPerSecond);
      return { requestsPerSecond, pausedUntil: isPause ? new Date(Date.now() + waitMs) : null };
    },
  );
  const timeout = new Promise<null>((resolve) => {
    setTimeout(resolve, READ_TIMEOUT_MS, null).unref();
  });
  return Promise.race([reading.catch(() => null), timeout]);
}
