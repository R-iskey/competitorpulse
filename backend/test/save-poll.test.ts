import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { changes, competitors, listingVersions, polls } from "../src/db/schema.js";
import type { Listing } from "../src/listing/fields.js";
import { missingFields } from "../src/listing/compare.js";
import { savePoll, type CompletedPoll } from "../src/polling/save-poll.js";
import { addCompetitor, createTestDatabase, getCompetitor, type TestDatabase } from "./helpers/database.js";

const INTERVAL_MS = 900_000;
const acme: Listing = {
  title: "Acme CRM",
  tagline: "Simple CRM for small teams",
  price: "$39/mo",
  description: "Track leads & deals in one place.",
};
const listed = (listing: Listing): CompletedPoll => ({
  kind: "listing",
  listing,
  missing: missingFields(listing),
  httpStatus: 200,
});
const notFound: CompletedPoll = { kind: "not_found", httpStatus: 404 };
const failed: CompletedPoll = { kind: "failed", errorCode: "timeout", httpStatus: null };

describe("save poll", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase();
  });
  afterAll(() => database.drop());

  /** Claims the competitor and saves one result, like the worker does. */
  async function poll(competitorId: number, result: CompletedPoll, fetchedAt = new Date()) {
    const token = randomUUID();
    await database.db
      .update(competitors)
      .set({ attemptToken: token })
      .where(eq(competitors.id, competitorId));
    const attempt = { competitorId, token, result, fetchedAt, durationMs: 5 };
    return { attempt, saved: await savePoll(database.db, attempt, INTERVAL_MS) };
  }
  const pollsOf = (id: number) =>
    database.db.select().from(polls).where(eq(polls.competitorId, id)).orderBy(asc(polls.id));
  const changesOf = (id: number) =>
    database.db.select().from(changes).where(eq(changes.competitorId, id)).orderBy(asc(changes.id));

  test("the first listing is a snapshot without a change", async () => {
    const { id } = await addCompetitor(database.db, "first");
    await poll(id, listed(acme));

    expect(await pollsOf(id)).toMatchObject([
      { outcome: "ok", changed: false, note: "first_snapshot", reason: "first" },
    ]);
    expect(await changesOf(id)).toEqual([]);
    expect(await getCompetitor(database.db, id)).toMatchObject({
      presence: "listed",
      baselinePrice: "$39/mo",
      nextPollReason: "scheduled",
      attemptToken: null,
      lastChangedAt: null,
    });
  });

  test("a changed price waits for a summary and gets the highest priority", async () => {
    const { id } = await addCompetitor(database.db, "price");
    await poll(id, listed(acme));
    await poll(id, listed({ ...acme, price: "USD 29 per month" }));

    expect(await changesOf(id)).toMatchObject([
      {
        kind: "updated",
        fields: [{ field: "price", old: "$39/mo", new: "$29/mo", reported: true }],
        priority: 1,
        summary: null,
        summaryStatus: "pending",
      },
    ]);
    expect((await getCompetitor(database.db, id)).lastChangedAt).not.toBeNull();
  });

  test("the same text in another format is stored once", async () => {
    const { id } = await addCompetitor(database.db, "format");
    await poll(id, listed(acme));
    await poll(id, listed({ ...acme, price: "$39 / month", title: " Acme&nbsp;CRM" }));

    const versions = await database.db
      .select()
      .from(listingVersions)
      .where(eq(listingVersions.competitorId, id));
    expect(versions).toHaveLength(1);
    expect((await pollsOf(id)).map((row) => row.note)).toEqual(["first_snapshot", "no_change"]);
  });

  test("a failed poll is stored, keeps the baseline and gets one early retry", async () => {
    const { id } = await addCompetitor(database.db, "failed");
    await poll(id, listed(acme));
    const at = new Date();
    await poll(id, failed, at);
    const afterFirst = await getCompetitor(database.db, id);
    expect(afterFirst).toMatchObject({ presence: "listed", baselinePrice: "$39/mo", nextPollReason: "retry" });
    expect(afterFirst.nextPollAt.getTime()).toBe(at.getTime() + 60_000);

    await poll(id, failed, at);
    const afterRetry = await getCompetitor(database.db, id);
    expect(afterRetry.nextPollReason).toBe("scheduled");
    expect(afterRetry.nextPollAt.getTime()).toBe(at.getTime() + INTERVAL_MS);
    expect((await pollsOf(id)).at(-1)).toMatchObject({ outcome: "failed", errorCode: "timeout", reason: "retry" });
  });

  test("a field that stays missing is retried only once", async () => {
    const { id } = await addCompetitor(database.db, "incomplete");
    await poll(id, listed(acme));
    const incomplete = listed({ ...acme, description: null });
    const reasons: string[] = [];
    for (let count = 0; count < 3; count += 1) {
      await poll(id, incomplete);
      reasons.push((await getCompetitor(database.db, id)).nextPollReason);
    }
    expect(reasons).toEqual(["retry", "scheduled", "scheduled"]);
    expect(await changesOf(id)).toEqual([]);
    await poll(id, listed(acme));
    expect(await changesOf(id)).toEqual([]);
  });

  test("disappearing and returning are one change each, with fixed texts", async () => {
    const { id } = await addCompetitor(database.db, "ferry-pay");
    for (const result of [listed(acme), notFound, failed, notFound, listed(acme)]) await poll(id, result);

    expect((await pollsOf(id)).map(({ changed, note }) => [changed, note])).toEqual([
      [false, "first_snapshot"],
      [true, null],
      [false, null],
      [false, "still_not_listed"],
      [true, null],
    ]);
    expect(await changesOf(id)).toMatchObject([
      { kind: "delisted", summary: "No longer listed.", summaryStatus: "done" },
      { kind: "relisted", summary: "Listed again, no new changes.", summaryStatus: "done" },
    ]);
  });

  test("returning with a new price is one change that needs a summary", async () => {
    const { id } = await addCompetitor(database.db, "return");
    for (const result of [listed(acme), notFound, listed({ ...acme, price: "Free" })]) await poll(id, result);
    expect((await changesOf(id)).at(-1)).toMatchObject({
      kind: "relisted",
      fields: [{ field: "price", old: "$39/mo", new: "Free", reported: true }],
      summaryStatus: "pending",
    });
  });

  test("an unknown id is never a change, and its first listing is a first snapshot", async () => {
    const { id } = await addCompetitor(database.db, "unknown");
    for (const result of [notFound, failed, listed(acme)]) await poll(id, result);
    expect((await pollsOf(id)).map((row) => row.note)).toEqual(["never_found", null, "first_snapshot"]);
    expect(await changesOf(id)).toEqual([]);
  });

  test("a repeated tagline switch is reported again only after 7 days", async () => {
    const day = 24 * 60 * 60 * 1000;
    const start = Date.now() - 20 * day;
    const { id } = await addCompetitor(database.db, "alternating", { createdAt: new Date(start) });
    const other = { ...acme, tagline: "The CRM small teams love" };
    const sequence: [number, Listing][] = [[0, acme], [1, other], [2, acme], [3, other], [4, acme], [9, other]];
    for (const [days, listing] of sequence) await poll(id, listed(listing), new Date(start + days * day));
    expect((await pollsOf(id)).map((row) => row.note ?? "change")).toEqual([
      "first_snapshot",
      "change",
      "change",
      "alternating",
      "alternating",
      "change",
    ]);
  });

  test("a job that runs twice saves one poll", async () => {
    const { id } = await addCompetitor(database.db, "twice");
    const { attempt, saved } = await poll(id, listed(acme));
    expect(saved).not.toBeNull();
    await expect(savePoll(database.db, attempt, INTERVAL_MS)).resolves.toBeNull();
    expect(await pollsOf(id)).toHaveLength(1);
  });

  test("two results for the same attempt at the same time create one change", async () => {
    const { id } = await addCompetitor(database.db, "parallel");
    await poll(id, listed(acme));
    const token = randomUUID();
    await database.db.update(competitors).set({ attemptToken: token }).where(eq(competitors.id, id));
    const attempt = {
      competitorId: id,
      token,
      result: listed({ ...acme, price: "$29/mo" }),
      fetchedAt: new Date(),
      durationMs: 5,
    };
    const results = await Promise.all([1, 2, 3].map(() => savePoll(database.db, attempt, INTERVAL_MS)));
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(await changesOf(id)).toHaveLength(1);
  });
});
