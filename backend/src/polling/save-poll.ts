import { createHash } from "node:crypto";
import { and, eq, gte } from "drizzle-orm";
import type { Database, Transaction } from "../db/client.js";
import {
  changes,
  competitors,
  listingVersions,
  polls,
  type ChangeKind,
  type Outcome,
  type PollNote,
  type PollReason,
  type Presence,
} from "../db/schema.js";
import {
  compareListing,
  mergeBaseline,
  normalizeListing,
  type FieldChange,
  type Switch,
} from "../listing/compare.js";
import { LISTING_FIELDS, type Listing } from "../listing/fields.js";
import type { SourceResult } from "../listing/source-client.js";
import { summaryPriority } from "../summaries/priority.js";

const REPEAT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;

export type CompletedPoll = Exclude<SourceResult, { kind: "rate_limited" }>;

export interface PollAttempt {
  competitorId: number;
  token: string;
  result: CompletedPoll;
  fetchedAt: Date;
  durationMs: number;
}

export interface SavedPoll {
  outcome: Outcome;
  changed: boolean;
}

type Competitor = typeof competitors.$inferSelect;

/** What one poll means for the competitor, before anything is written. */
interface Evaluation {
  outcome: Outcome;
  presence: Presence;
  note: PollNote | null;
  change: { kind: ChangeKind; fields: FieldChange[]; fixedSummary: string | null } | null;
  needsRetry: boolean;
}

/**
 * Saves the poll, the listing text, the change and the new baseline in one transaction.
 * Returns null when the attempt is no longer valid: the competitor was removed, or another attempt replaced it.
 */
export async function savePoll(
  db: Database,
  attempt: PollAttempt,
  intervalMs: number,
): Promise<SavedPoll | null> {
  return db.transaction(async (tx) => {
    const [competitor] = await tx
      .select()
      .from(competitors)
      .where(eq(competitors.id, attempt.competitorId))
      .for("update");
    if (competitor?.attemptToken !== attempt.token) return null;

    const { result, fetchedAt } = attempt;
    const listing = result.kind === "listing" ? result.listing : null;
    const baseline = baselineOf(competitor);
    const evaluation = evaluate(competitor, baseline, result, await recentSwitches(tx, competitor, fetchedAt));
    const versionId = listing ? await saveVersion(tx, competitor.id, listing, fetchedAt) : null;

    const [poll] = await tx
      .insert(polls)
      .values({
        competitorId: competitor.id,
        fetchedAt,
        outcome: evaluation.outcome,
        versionId,
        changed: evaluation.change !== null,
        note: evaluation.note,
        errorCode: result.kind === "failed" ? result.errorCode : null,
        httpStatus: result.httpStatus,
        durationMs: attempt.durationMs,
        reason: competitor.nextPollReason,
      })
      .returning({ id: polls.id });
    if (!poll) throw new Error("The poll was not inserted");

    if (evaluation.change) {
      const { kind, fields, fixedSummary } = evaluation.change;
      await tx.insert(changes).values({
        pollId: poll.id,
        competitorId: competitor.id,
        detectedAt: fetchedAt,
        kind,
        fields,
        priority: summaryPriority(fields, competitor.nextPollReason),
        summary: fixedSummary,
        summaryStatus: fixedSummary === null ? "pending" : "done",
        summarizedAt: fixedSummary === null ? null : fetchedAt,
      });
    }

    const next = nextPoll(competitor.nextPollReason, evaluation.needsRetry, intervalMs, fetchedAt);
    const newBaseline = listing ? mergeBaseline(baseline, listing) : baseline;
    await tx
      .update(competitors)
      .set({
        nextPollAt: next.at,
        nextPollReason: next.reason,
        attemptToken: null,
        attemptExpiresAt: null,
        presence: evaluation.presence,
        baselinePrice: newBaseline.price,
        baselineTitle: newBaseline.title,
        baselineTagline: newBaseline.tagline,
        baselineDescription: newBaseline.description,
        lastPolledAt: fetchedAt,
        lastOutcome: evaluation.outcome,
        ...(result.kind === "listing" && { lastListingAt: fetchedAt, lastMissingFields: result.missing }),
        ...(evaluation.change && { lastChangedAt: fetchedAt }),
      })
      .where(eq(competitors.id, competitor.id));

    return { outcome: evaluation.outcome, changed: evaluation.change !== null };
  });
}

function evaluate(
  competitor: Competitor,
  baseline: Listing,
  result: CompletedPoll,
  recentlyReported: Switch[],
): Evaluation {
  const { presence } = competitor;
  if (result.kind === "failed") {
    return { outcome: "failed", presence, note: null, change: null, needsRetry: true };
  }

  if (result.kind === "not_found") {
    const base = { outcome: "not_found", needsRetry: false } as const;
    if (presence === "listed") {
      const change: Evaluation["change"] = {
        kind: "delisted",
        fields: [],
        fixedSummary: "No longer listed.",
      };
      return { ...base, presence: "not_listed", note: null, change };
    }
    return { ...base, presence, note: presence === "unknown" ? "never_found" : "still_not_listed", change: null };
  }

  const base = {
    outcome: result.missing.length > 0 ? "incomplete" : "ok",
    presence: "listed",
    needsRetry: result.missing.some((field) => !competitor.lastMissingFields?.includes(field)),
  } as const;
  const fields = compareListing(baseline, result.listing, recentlyReported);
  const hasNews = fields.some((change) => change.reported);

  if (presence === "not_listed") {
    const fixedSummary = hasNews ? null : "Listed again, no new changes.";
    return { ...base, note: null, change: { kind: "relisted", fields, fixedSummary } };
  }
  if (hasNews) return { ...base, note: null, change: { kind: "updated", fields, fixedSummary: null } };
  if (presence === "unknown") return { ...base, note: "first_snapshot", change: null };
  return { ...base, note: fields.length > 0 ? "alternating" : "no_change", change: null };
}

/** One early retry after a problem, unless this poll was already a retry or the next poll comes sooner. */
function nextPoll(
  reason: PollReason,
  needsRetry: boolean,
  intervalMs: number,
  now: Date,
): { at: Date; reason: PollReason } {
  const isRetry = needsRetry && reason !== "retry" && RETRY_DELAY_MS < intervalMs;
  return {
    at: new Date(now.getTime() + (isRetry ? RETRY_DELAY_MS : intervalMs)),
    reason: isRetry ? "retry" : "scheduled",
  };
}

/** Switches reported in the last 7 days, but not before the competitor was added or added again. */
async function recentSwitches(tx: Transaction, competitor: Competitor, now: Date): Promise<Switch[]> {
  const since = new Date(Math.max(now.getTime() - REPEAT_WINDOW_MS, competitor.createdAt.getTime()));
  const rows = await tx
    .select({ fields: changes.fields })
    .from(changes)
    .where(and(eq(changes.competitorId, competitor.id), gte(changes.detectedAt, since)));
  return rows.flatMap((row) => row.fields).filter((change) => change.reported);
}

async function saveVersion(
  tx: Transaction,
  competitorId: number,
  listing: Listing,
  now: Date,
): Promise<number> {
  const normalized = normalizeListing(listing);
  const content = JSON.stringify(LISTING_FIELDS.map((field) => normalized[field]));
  const contentHash = createHash("sha256").update(content).digest("hex");
  const [created] = await tx
    .insert(listingVersions)
    .values({ competitorId, contentHash, createdAt: now, ...listing })
    .onConflictDoNothing()
    .returning({ id: listingVersions.id });
  if (created) return created.id;

  const [existing] = await tx
    .select({ id: listingVersions.id })
    .from(listingVersions)
    .where(and(eq(listingVersions.competitorId, competitorId), eq(listingVersions.contentHash, contentHash)));
  if (!existing) throw new Error("The listing version was not found");
  return existing.id;
}

function baselineOf(competitor: Competitor): Listing {
  return {
    price: competitor.baselinePrice,
    title: competitor.baselineTitle,
    tagline: competitor.baselineTagline,
    description: competitor.baselineDescription,
  };
}
