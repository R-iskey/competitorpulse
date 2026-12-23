import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Database, Transaction } from "../db/client.js";
import { changes, competitors, llmCalls, llmState, llmUsage, type ChangeKind } from "../db/schema.js";
import type { FieldChange } from "../listing/compare.js";
import { storableText } from "../text.js";

const MINUTE_MS = 60 * 1000;
const SKIP_AFTER_MS = 48 * 60 * MINUTE_MS;
const PRICE_HISTORY_MS = 90 * 24 * 60 * MINUTE_MS;
const PRICE_HISTORY_LENGTH = 5;
/** Time to save the answer after the call ended. */
const CALL_MARGIN_MS = 30 * 1000;
const PUT_BEHIND_OTHERS_MS = 10 * MINUTE_MS;
const PAUSES_MS = [1, 2, 5, 10].map((minutes) => minutes * MINUTE_MS);
const MAX_ATTEMPTS = 3;

export interface CallRules {
  dailyCap: number;
  minSecondsBetweenCalls: number;
  groupSize: number;
  timeoutMs: number;
}

export interface ChangeToDescribe {
  changeId: string;
  competitorId: string;
  kind: ChangeKind;
  /** Only the changes that matter. */
  fields: FieldChange[];
  /** Oldest first. Filled only when the price returned to an earlier value. */
  earlierPrices: string[];
}

export interface LlmCall {
  token: string;
  changes: ChangeToDescribe[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type LlmResult =
  /** One text for each change. Null means that the text is missing or not valid. */
  | { kind: "answered"; texts: Map<string, string | null>; model: string; usage?: TokenUsage | null }
  /** The whole answer cannot be used, and nothing shows which change caused it. */
  | { kind: "unusable"; error: string; usage?: TokenUsage | null }
  /** The LLM cannot be used at all: no connection, wrong key or address, or its own limit. */
  | { kind: "unavailable"; error: string }
  /** A timeout or server error. Either the LLM or one of the changes is at fault. */
  | { kind: "unclear"; error: string };

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Calls that count toward the daily cap. */
export function countedCalls(usage: typeof llmUsage.$inferSelect | undefined): number {
  return usage ? usage.calls + usage.simulatedCalls : 0;
}

/**
 * Starts a call when the rules allow it: counts it, marks it as running, and returns its changes.
 * The lock on the single state row makes sure that two workers cannot start a call together.
 */
export async function startCall(db: Database, rules: CallRules, now: Date): Promise<LlmCall | null> {
  return db.transaction(async (tx) => {
    const state = await lockState(tx);
    if (state.callToken && state.callExpiresAt && state.callExpiresAt > now) return null;
    await skipOldChanges(tx, now);

    if (state.blockedUntil && state.blockedUntil > now) return null;
    const nextStart = (state.lastCallAt?.getTime() ?? 0) + rules.minSecondsBetweenCalls * 1000;
    if (nextStart > now.getTime()) return null;
    const day = utcDay(now);
    const [usage] = await tx.select().from(llmUsage).where(eq(llmUsage.day, day));
    if (countedCalls(usage) >= rules.dailyCap) return null;

    const group = await chooseChanges(tx, rules.groupSize, now);
    if (group.length === 0) return null;

    await tx
      .insert(llmUsage)
      .values({ day, calls: 1 })
      .onConflictDoUpdate({ target: llmUsage.day, set: { calls: sql`${llmUsage.calls} + 1` } });
    const token = randomUUID();
    const callExpiresAt = new Date(now.getTime() + rules.timeoutMs + CALL_MARGIN_MS);
    await tx.update(llmState).set({ lastCallAt: now, callToken: token, callExpiresAt });
    return { token, changes: group };
  });
}

export interface CallRecord {
  model: string;
  durationMs: number;
}

/** Saves the result and ends the call. Returns false when the call had expired. Then nothing is saved. */
export async function finishCall(
  db: Database,
  call: LlmCall,
  result: LlmResult,
  now: Date,
  record?: CallRecord,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const state = await lockState(tx);
    if (state.callToken !== call.token) return false;

    const ids = call.changes.map((change) => Number(change.changeId));
    // Locked in one fixed order, so that removing a competitor at the same moment cannot cause a deadlock.
    await tx.select({ id: changes.id }).from(changes).where(inArray(changes.id, ids)).orderBy(changes.id).for("update");
    const isAlone = ids.length === 1;
    switch (result.kind) {
      case "answered":
        for (const [changeId, text] of result.texts) {
          if (text !== null) await saveSummary(tx, Number(changeId), text, result.model, now);
        }
        await countAttempt(tx, ids.filter((id) => !result.texts.get(String(id))), now);
        break;
      case "unusable":
        await countAttempt(tx, ids, now);
        break;
      case "unavailable":
        await putBehindOthers(tx, ids, now);
        break;
      case "unclear":
        // A single change is at fault only if the LLM worked just before.
        if (isAlone && state.failuresInARow === 0) await countAttempt(tx, ids, now);
        else await putBehindOthers(tx, ids, now, { sendAlone: true });
        break;
    }

    if (record) {
      const usage = "usage" in result ? result.usage : null;
      const texts = result.kind === "answered" ? [...result.texts.values()] : [];
      await tx.insert(llmCalls).values({
        ...record,
        finishedAt: now,
        result: result.kind,
        changes: ids.length,
        validTexts: texts.filter((text) => text !== null).length,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
      });
    }

    const answered = result.kind === "answered" || result.kind === "unusable";
    const failuresInARow = answered ? 0 : state.failuresInARow + 1;
    const pauseMs = PAUSES_MS[Math.min(failuresInARow, PAUSES_MS.length) - 1] ?? 0;
    await tx.update(llmState).set({
      callToken: null,
      callExpiresAt: null,
      failuresInARow,
      blockedUntil: answered ? null : new Date(now.getTime() + pauseMs),
      lastError: result.kind === "answered" ? null : storableText(result.error).slice(0, 500),
    });
    return true;
  });
}

async function lockState(tx: Transaction): Promise<typeof llmState.$inferSelect> {
  const [state] = await tx.select().from(llmState).for("update");
  if (!state) throw new Error("The llm_state row is missing. Run the migrations.");
  return state;
}

async function skipOldChanges(tx: Transaction, now: Date): Promise<void> {
  await tx
    .update(changes)
    .set({ summaryStatus: "skipped" })
    .where(
      and(
        eq(changes.summaryStatus, "pending"),
        lt(changes.detectedAt, new Date(now.getTime() - SKIP_AFTER_MS)),
      ),
    );
}

async function chooseChanges(tx: Transaction, groupSize: number, now: Date): Promise<ChangeToDescribe[]> {
  const waiting = (limit: number, onlyGroupable: boolean) =>
    tx
      .select({ change: changes, externalId: competitors.externalId })
      .from(changes)
      .innerJoin(competitors, eq(competitors.id, changes.competitorId))
      .where(
        and(
          eq(changes.summaryStatus, "pending"),
          onlyGroupable ? eq(changes.sendAlone, false) : undefined,
        ),
      )
      .orderBy(
        // Changes of a failed call go behind the others for a while.
        sql`coalesce(${changes.nextTryAt} > ${now.toISOString()}, false)`,
        asc(changes.priority),
        asc(changes.detectedAt),
        asc(changes.id),
      )
      .limit(limit);

  const [first] = await waiting(1, false);
  if (!first) return [];
  const rows = first.change.sendAlone || groupSize === 1 ? [first] : await waiting(groupSize, true);
  const chosen: ChangeToDescribe[] = [];
  for (const { change, externalId } of rows) {
    chosen.push({
      changeId: String(change.id),
      competitorId: externalId,
      kind: change.kind,
      fields: change.fields.filter((field) => field.reported),
      earlierPrices: await earlierPrices(tx, change),
    });
  }
  return chosen;
}

async function earlierPrices(tx: Transaction, change: typeof changes.$inferSelect): Promise<string[]> {
  const price = change.fields.find((field) => field.field === "price");
  if (!price) return [];
  const rows = await tx
    .select({ fields: changes.fields })
    .from(changes)
    .where(
      and(
        eq(changes.competitorId, change.competitorId),
        gte(changes.detectedAt, new Date(change.detectedAt.getTime() - PRICE_HISTORY_MS)),
        lt(changes.id, change.id),
        sql`${changes.fields} @> '[{"field":"price"}]'`,
      ),
    )
    .orderBy(desc(changes.id))
    .limit(PRICE_HISTORY_LENGTH);
  const prices = rows.flatMap((row) => row.fields.filter((field) => field.field === "price"));
  const earlier = prices.map((field) => field.old).reverse();
  return earlier.includes(price.new) ? [...earlier, price.old].slice(-PRICE_HISTORY_LENGTH) : [];
}

/** A change that was cancelled during the call keeps its status. */
const stillPending = (ids: number[]) => and(inArray(changes.id, ids), eq(changes.summaryStatus, "pending"));

async function saveSummary(
  tx: Transaction,
  id: number,
  summary: string,
  model: string,
  now: Date,
): Promise<void> {
  await tx
    .update(changes)
    .set({ summary, summaryStatus: "done", summarizedAt: now, model, attempts: sql`${changes.attempts} + 1` })
    .where(stillPending([id]));
}

async function countAttempt(tx: Transaction, ids: number[], now: Date): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(changes)
    .set({
      attempts: sql`${changes.attempts} + 1`,
      sendAlone: true,
      nextTryAt: new Date(now.getTime() + PUT_BEHIND_OTHERS_MS),
      summaryStatus: sql`case when ${changes.attempts} + 1 >= ${MAX_ATTEMPTS} then 'failed' else 'pending' end`,
    })
    .where(stillPending(ids));
}

async function putBehindOthers(
  tx: Transaction,
  ids: number[],
  now: Date,
  extra: { sendAlone?: true } = {},
): Promise<void> {
  await tx
    .update(changes)
    .set({ nextTryAt: new Date(now.getTime() + PUT_BEHIND_OTHERS_MS), ...extra })
    .where(stillPending(ids));
}
