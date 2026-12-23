import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RateLimitError, Worker, type ConnectionOptions } from "bullmq";
import { and, eq, isNull, lt, lte, or } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { competitors } from "../db/schema.js";
import type { FetchListing } from "../listing/source-client.js";
import type { Logger } from "../log.js";
import type { PollJob, PollQueue } from "./queue.js";
import { millisecondsBetweenRequests, type AdaptiveRate } from "./rate.js";
import { savePoll } from "./save-poll.js";

/** Time to save the result after the request ended. */
const CLAIM_MARGIN_MS = 20_000;
/** Longer than this, a claim could expire before its answer is saved. */
const MAX_WAIT_MS = 15_000;

export interface PollWorkerOptions {
  db: Database;
  queue: PollQueue;
  connection: ConnectionOptions;
  fetchListing: FetchListing;
  log: Logger;
  intervalMs: number;
  sourceTimeoutMs: number;
  requestsPerSecond: number;
  concurrency: number;
  rate: AdaptiveRate;
}

interface Claim {
  token: string;
  externalId: string;
}

export function startPollWorker(options: PollWorkerOptions): Worker<PollJob> {
  const { queue, connection, log, requestsPerSecond, concurrency } = options;
  const gapMs = millisecondsBetweenRequests(requestsPerSecond);
  const pace = createPacer(gapMs);
  const worker = new Worker<PollJob>(queue.name, (job) => runPoll(options, pace, job.data.competitorId), {
    connection: { ...connection, maxRetriesPerRequest: null },
    concurrency,
    // One request at a time, evenly spaced. Several at once could exceed the limit of the source.
    limiter: { max: 1, duration: gapMs },
  });
  worker.on("failed", (job, error) => {
    log.error({ competitorId: job?.data.competitorId, err: error }, "Poll did not finish");
  });
  worker.on("error", (error) => {
    log.error({ err: error }, "Poll queue error");
  });
  return worker;
}

type Pace = (maxWaitMs: number) => Promise<boolean>;

/** Lets one caller through per gap. Returns false when the wait would be too long. */
function createPacer(gapMs: number): Pace {
  let nextStart = 0;
  return async (maxWaitMs) => {
    const now = performance.now();
    const start = Math.max(now, nextStart);
    if (start - now > maxWaitMs) return false;
    nextStart = start + gapMs;
    if (start > now) await sleep(start - now);
    return true;
  };
}

async function runPoll(options: PollWorkerOptions, pace: Pace, competitorId: number): Promise<void> {
  const { db, fetchListing, log, intervalMs, sourceTimeoutMs, rate } = options;
  const claim = await claimPoll(db, competitorId, sourceTimeoutMs + CLAIM_MARGIN_MS);
  if (!claim) return;
  // The queue spaces the jobs. A slow database can hold several up and let them go together, so the
  // requests are spaced once more.
  if (!(await pace(MAX_WAIT_MS))) {
    await releaseClaim(db, competitorId, claim.token);
    throw new RateLimitError();
  }

  const requestedAt = Date.now();
  const startedAt = performance.now();
  const result = await fetchListing(claim.externalId);
  const durationMs = Math.round(performance.now() - startedAt);

  if (result.kind === "rate_limited") {
    await releaseClaim(db, competitorId, claim.token);
    const requestsPerSecond = await rate.lower(requestedAt, result.retryAfterMs);
    log.warn({ retryAfterMs: result.retryAfterMs, requestsPerSecond }, "The source limited our requests");
    // Returns the job to the queue. It does not count as a failure.
    throw new RateLimitError();
  }

  const attempt = { competitorId, token: claim.token, result, fetchedAt: new Date(), durationMs };
  const saved = await savePoll(db, attempt, intervalMs).catch((error: unknown) => {
    log.error({ externalId: claim.externalId, err: error }, "Poll could not be saved");
    // The answer itself may be the reason. A failed poll is visible and keeps the schedule going.
    const notSaved = { kind: "failed", errorCode: "not_saved", httpStatus: null } as const;
    return savePoll(db, { ...attempt, result: notSaved }, intervalMs);
  });
  if (saved?.outcome === "failed") {
    log.warn({ externalId: claim.externalId, durationMs, ...result }, "Poll failed");
  }
}

/** Returns null when the poll is no longer wanted: removed, not due any more, or already running. */
async function claimPoll(db: Database, competitorId: number, claimMs: number): Promise<Claim | null> {
  const now = new Date();
  const token = randomUUID();
  const [row] = await db
    .update(competitors)
    .set({ attemptToken: token, attemptExpiresAt: new Date(now.getTime() + claimMs) })
    .where(
      and(
        eq(competitors.id, competitorId),
        isNull(competitors.removedAt),
        lte(competitors.nextPollAt, now),
        or(isNull(competitors.attemptExpiresAt), lt(competitors.attemptExpiresAt, now)),
      ),
    )
    .returning({ externalId: competitors.externalId });
  return row ? { token, externalId: row.externalId } : null;
}

async function releaseClaim(db: Database, competitorId: number, token: string): Promise<void> {
  await db
    .update(competitors)
    .set({ attemptToken: null, attemptExpiresAt: null })
    .where(and(eq(competitors.id, competitorId), eq(competitors.attemptToken, token)));
}
