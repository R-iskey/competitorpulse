import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { FieldChange } from "../listing/compare.js";
import type { ListingField } from "../listing/fields.js";
import type { PollErrorCode } from "../listing/source-client.js";

export const POLL_REASONS = ["manual", "first", "retry", "scheduled"] as const;
export const PRESENCES = ["unknown", "listed", "not_listed"] as const;
export const OUTCOMES = ["ok", "incomplete", "not_found", "failed"] as const;
export const POLL_NOTES = [
  "first_snapshot",
  "no_change",
  "alternating",
  "never_found",
  "still_not_listed",
] as const;
export const CHANGE_KINDS = ["updated", "delisted", "relisted"] as const;
export const SUMMARY_STATUSES = ["pending", "done", "failed", "skipped", "cancelled"] as const;

export const CALL_RESULTS = ["answered", "unusable", "unavailable", "unclear"] as const;
export const FEEDBACK = ["good", "bad"] as const;

export type PollReason = (typeof POLL_REASONS)[number];
export type Presence = (typeof PRESENCES)[number];
export type Outcome = (typeof OUTCOMES)[number];
export type PollNote = (typeof POLL_NOTES)[number];
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];
export type CallResult = (typeof CALL_RESULTS)[number];
export type Feedback = (typeof FEEDBACK)[number];

const id = () => bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity();
const time = () => timestamp({ withTimezone: true });
const oneOf = (name: string, column: AnyPgColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`);

export const competitors = pgTable(
  "competitors",
  {
    id: id(),
    externalId: text().notNull().unique(),
    createdAt: time().notNull(),
    /** Tracked while empty. */
    removedAt: time(),
    nextPollAt: time().notNull(),
    nextPollReason: text().$type<PollReason>().notNull(),
    /** Identify the poll that is running now. */
    attemptToken: uuid(),
    attemptExpiresAt: time(),
    presence: text().$type<Presence>().notNull().default("unknown"),
    /** The last known value of each field, as received. */
    baselinePrice: text(),
    baselineTitle: text(),
    baselineTagline: text(),
    baselineDescription: text(),
    lastPolledAt: time(),
    lastListingAt: time(),
    lastChangedAt: time(),
    lastOutcome: text().$type<Outcome>(),
    lastMissingFields: text().array().$type<ListingField[]>(),
  },
  (table) => [
    index("competitors_due").on(table.nextPollReason, table.nextPollAt).where(sql`${table.removedAt} is null`),
    oneOf("competitors_reason", table.nextPollReason, POLL_REASONS),
    oneOf("competitors_presence", table.presence, PRESENCES),
    oneOf("competitors_outcome", table.lastOutcome, OUTCOMES),
  ],
);

export const listingVersions = pgTable(
  "listing_versions",
  {
    id: id(),
    competitorId: bigint({ mode: "number" })
      .notNull()
      .references(() => competitors.id),
    createdAt: time().notNull(),
    /** Hash of the fields as they are compared, so formatting does not create a new version. */
    contentHash: text().notNull(),
    price: text(),
    title: text(),
    tagline: text(),
    description: text(),
  },
  (table) => [unique("listing_versions_content").on(table.competitorId, table.contentHash)],
);

export const polls = pgTable(
  "polls",
  {
    id: id(),
    competitorId: bigint({ mode: "number" })
      .notNull()
      .references(() => competitors.id),
    fetchedAt: time().notNull(),
    outcome: text().$type<Outcome>().notNull(),
    versionId: bigint({ mode: "number" }).references(() => listingVersions.id),
    changed: boolean().notNull(),
    note: text().$type<PollNote>(),
    errorCode: text().$type<PollErrorCode>(),
    httpStatus: smallint(),
    durationMs: integer().notNull(),
    reason: text().$type<PollReason>().notNull(),
  },
  (table) => [
    index("polls_timeline").on(table.competitorId, table.id),
    index("polls_timeline_changes").on(table.competitorId, table.id).where(sql`${table.changed}`),
    oneOf("polls_outcome", table.outcome, OUTCOMES),
    oneOf("polls_note", table.note, POLL_NOTES),
    oneOf("polls_reason", table.reason, POLL_REASONS),
  ],
);

export const changes = pgTable(
  "changes",
  {
    id: id(),
    pollId: bigint({ mode: "number" })
      .notNull()
      .unique()
      .references(() => polls.id, { onDelete: "cascade" }),
    competitorId: bigint({ mode: "number" })
      .notNull()
      .references(() => competitors.id),
    detectedAt: time().notNull(),
    kind: text().$type<ChangeKind>().notNull(),
    fields: jsonb().$type<FieldChange[]>().notNull(),
    /** 1 is the most important. */
    priority: smallint().notNull(),
    summary: text(),
    summaryStatus: text().$type<SummaryStatus>().notNull(),
    summarizedAt: time(),
    model: text(),
    /** What the user thinks of the summary. */
    feedback: text().$type<Feedback>(),
    attempts: smallint().notNull().default(0),
    nextTryAt: time(),
    sendAlone: boolean().notNull().default(false),
  },
  (table) => [
    index("changes_waiting")
      .on(table.priority, table.detectedAt)
      .where(sql`${table.summaryStatus} = 'pending'`),
    index("changes_competitor").on(table.competitorId, table.detectedAt),
    oneOf("changes_kind", table.kind, CHANGE_KINDS),
    oneOf("changes_status", table.summaryStatus, SUMMARY_STATUSES),
    oneOf("changes_feedback", table.feedback, FEEDBACK),
    check("changes_summary", sql`(${table.summaryStatus} = 'done') = (${table.summary} is not null)`),
  ],
);

/** LLM calls started per UTC day. */
export const llmUsage = pgTable("llm_usage", {
  day: date({ mode: "string" }).primaryKey(),
  calls: integer().notNull().default(0),
  /** Added by the simulator to show the daily cap. The real count stays untouched. */
  simulatedCalls: integer().notNull().default(0),
});

/** One row per finished LLM call, to compare models. */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: id(),
    finishedAt: time().notNull(),
    model: text().notNull(),
    result: text().$type<CallResult>().notNull(),
    changes: smallint().notNull(),
    validTexts: smallint().notNull(),
    durationMs: integer().notNull(),
    /** Unknown when the call failed. */
    inputTokens: integer(),
    outputTokens: integer(),
  },
  (table) => [
    index("llm_calls_model").on(table.model),
    oneOf("llm_calls_result", table.result, CALL_RESULTS),
  ],
);

/** A single row, inserted by a migration. Locking it makes sure that only one call runs at a time. */
export const llmState = pgTable(
  "llm_state",
  {
    id: smallint().primaryKey().default(1),
    lastCallAt: time(),
    callToken: uuid(),
    callExpiresAt: time(),
    blockedUntil: time(),
    failuresInARow: integer().notNull().default(0),
    lastError: text(),
  },
  (table) => [check("llm_state_single_row", sql`${table.id} = 1`)],
);
