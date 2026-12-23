import type {
  changes,
  ChangeKind,
  competitors,
  Feedback,
  listingVersions,
  llmState,
  Outcome,
  PollNote,
  polls,
  Presence,
} from "../db/schema.js";
import { missingFields, normalizeListing, type FieldChange } from "../listing/compare.js";
import { EMPTY_LISTING, type ListingField } from "../listing/fields.js";
import { priceChangePercent } from "../listing/price.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CompetitorView {
  id: string;
  presence: Presence;
  checkStatus: "idle" | "queued" | "checking";
  lastOutcome: Outcome | null;
  lastCheckedAt: string | null;
  lastListingAt: string | null;
  lastChangedAt: string | null;
  changedInLast24h: boolean;
  /** What changed last, so that the list can say it without opening the timeline. */
  lastChange: { kind: ChangeKind; fields: Pick<FieldChange, "field" | "old" | "new">[] } | null;
}

export type SummaryStatusView =
  | "ready"
  | "pending"
  | "waiting_for_cap"
  | "llm_unavailable"
  | "failed"
  | "skipped"
  | "cancelled"
  | "not_needed";

export interface SnapshotView {
  id: string;
  fetchedAt: string;
  outcome: Outcome;
  title: string | null;
  tagline: string | null;
  price: string | null;
  description: string | null;
  missingFields: ListingField[];
  changed: boolean;
  kind: ChangeKind | null;
  note: PollNote | null;
  changes: (FieldChange & { changePercent: number | null })[];
  summary: string | null;
  feedback: Feedback | null;
  summaryStatus: SummaryStatusView;
  /** Present whenever there is no summary. */
  summaryReason: string | null;
}

/** Whether a new summary call can start now. */
export interface LlmAvailability {
  isPaused: boolean;
  isCapReached: boolean;
}

const STATUS_REASONS: Record<Exclude<SummaryStatusView, "ready" | "not_needed">, string> = {
  pending: "Waiting for the next summary call.",
  waiting_for_cap: "Today's limit for summaries is used up. It will be written tomorrow (UTC).",
  llm_unavailable: "The summary service is not available. We will try again.",
  failed: "The summary service did not return a usable text.",
  skipped: "No summary could be written within 48 hours.",
  cancelled: "Tracking was stopped before a summary was written.",
};

const NOTE_REASONS: Record<PollNote, string> = {
  first_snapshot: "First snapshot, nothing to compare with yet.",
  no_change: "No change since the previous snapshot.",
  alternating: "The text switched back to a version we already reported.",
  never_found: "Not found at the source yet.",
  still_not_listed: "Still not listed.",
};

type Poll = typeof polls.$inferSelect;

export function presentCompetitor(
  row: typeof competitors.$inferSelect,
  now: Date,
  lastChange: Pick<typeof changes.$inferSelect, "kind" | "fields"> | null = null,
): CompetitorView {
  const isChecking = row.attemptExpiresAt !== null && row.attemptExpiresAt > now;
  const isDue = row.nextPollAt <= now;
  return {
    id: row.externalId,
    presence: row.presence,
    checkStatus: isChecking ? "checking" : isDue ? "queued" : "idle",
    lastOutcome: row.lastOutcome,
    lastCheckedAt: row.lastPolledAt?.toISOString() ?? null,
    lastListingAt: row.lastListingAt?.toISOString() ?? null,
    lastChangedAt: row.lastChangedAt?.toISOString() ?? null,
    changedInLast24h: row.lastChangedAt !== null && now.getTime() - row.lastChangedAt.getTime() < DAY_MS,
    lastChange: lastChange && {
      kind: lastChange.kind,
      fields: lastChange.fields
        .filter((change) => change.reported)
        .map((change) => ({ field: change.field, old: change.old, new: change.new })),
    },
  };
}

export function presentSnapshot(
  poll: Poll,
  version: typeof listingVersions.$inferSelect | null,
  change: typeof changes.$inferSelect | null,
  llm: LlmAvailability,
): SnapshotView {
  const listing = version ? normalizeListing(version) : EMPTY_LISTING;
  const summaryStatus = summaryStatusOf(change, llm);
  return {
    id: String(poll.id),
    fetchedAt: poll.fetchedAt.toISOString(),
    outcome: poll.outcome,
    title: listing.title,
    tagline: listing.tagline,
    price: listing.price,
    description: listing.description,
    missingFields: version ? missingFields(version) : [],
    changed: poll.changed,
    kind: change?.kind ?? null,
    note: poll.note,
    changes: (change?.fields ?? []).map((field) => ({
      ...field,
      changePercent: field.field === "price" ? priceChangePercent(field.old, field.new) : null,
    })),
    summary: change?.summary ?? null,
    feedback: change?.feedback ?? null,
    summaryStatus,
    summaryReason: summaryReason(poll, summaryStatus),
  };
}

export function availability(
  state: typeof llmState.$inferSelect | undefined,
  callsToday: number,
  dailyCap: number,
  now: Date,
): LlmAvailability {
  const isCallRunning = Boolean(state?.callExpiresAt && state.callExpiresAt > now);
  return {
    isPaused: Boolean(state?.blockedUntil && state.blockedUntil > now),
    // The last call of the day can still bring summaries.
    isCapReached: callsToday >= dailyCap && !isCallRunning,
  };
}

function summaryStatusOf(change: typeof changes.$inferSelect | null, llm: LlmAvailability): SummaryStatusView {
  if (!change) return "not_needed";
  if (change.summaryStatus === "done") return "ready";
  if (change.summaryStatus !== "pending") return change.summaryStatus;
  if (llm.isPaused) return "llm_unavailable";
  return llm.isCapReached ? "waiting_for_cap" : "pending";
}

function summaryReason(poll: Poll, status: SummaryStatusView): string | null {
  if (status === "ready") return null;
  if (status !== "not_needed") return STATUS_REASONS[status];
  if (poll.note) return NOTE_REASONS[poll.note];
  return `The check failed: ${failureCause(poll)}.`;
}

function failureCause(poll: Poll): string {
  switch (poll.errorCode) {
    case "timeout":
      return "the source did not answer in time";
    case "connection":
      return "the source could not be reached";
    case "http_status":
      return `the source answered with the error ${poll.httpStatus ?? "unknown"}`;
    case "invalid_body":
      return "the source sent an unreadable answer";
    case "no_usable_fields":
      return "the source sent an empty listing";
    case "not_saved":
      return "the answer could not be stored";
    case null:
      return "unknown error";
  }
}
