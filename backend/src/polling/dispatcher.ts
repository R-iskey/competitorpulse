import { and, asc, eq, isNull, lt, lte, or } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { competitors, type PollReason } from "../db/schema.js";
import type { DuePoll } from "./queue.js";

const MIN_BATCH_SIZE = 50;

/** Enough work for two runs of the dispatcher, so that a fast source is never left waiting. */
export function batchSize(requestsPerSecond: number, dispatchEveryMs: number): number {
  return Math.max(MIN_BATCH_SIZE, Math.ceil((requestsPerSecond * dispatchEveryMs * 2) / 1000));
}

/**
 * Selects the next polls: manual checks, then retries and first polls together with scheduled polls.
 * When there is enough scheduled work, first polls and retries take at most half of the remaining places.
 */
export async function selectDuePolls(db: Database, now: Date, size = MIN_BATCH_SIZE): Promise<DuePoll[]> {
  const [manual, retry, first, scheduled] = await Promise.all([
    due(db, "manual", now, size),
    due(db, "retry", now, size),
    due(db, "first", now, size),
    due(db, "scheduled", now, size),
  ]);
  const places = size - manual.length;
  // Retries are few and due soon. After a bulk add, they would otherwise wait behind every new competitor.
  const urgent = [...retry, ...first];
  const urgentPlaces = Math.max(Math.ceil(places / 2), places - scheduled.length);
  const chosenUrgent = urgent.slice(0, urgentPlaces);
  const chosenScheduled = scheduled.slice(0, places - chosenUrgent.length);
  return [
    ...manual.map((competitorId) => ({ competitorId, isManual: true })),
    ...interleave(chosenUrgent, chosenScheduled).map((competitorId) => ({ competitorId, isManual: false })),
  ];
}

/** Most overdue first. Competitors that are being polled now are left out. */
async function due(db: Database, reason: PollReason, now: Date, limit: number): Promise<number[]> {
  const rows = await db
    .select({ id: competitors.id })
    .from(competitors)
    .where(
      and(
        isNull(competitors.removedAt),
        eq(competitors.nextPollReason, reason),
        lte(competitors.nextPollAt, now),
        or(isNull(competitors.attemptExpiresAt), lt(competitors.attemptExpiresAt, now)),
      ),
    )
    .orderBy(asc(competitors.nextPollAt), asc(competitors.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

function interleave(left: number[], right: number[]): number[] {
  const length = Math.max(left.length, right.length);
  return Array.from({ length }, (_, index) => [left[index], right[index]])
    .flat()
    .filter((value) => value !== undefined);
}
