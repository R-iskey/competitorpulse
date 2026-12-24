import { setTimeout as sleep } from "node:timers/promises";
import { asc, eq } from "drizzle-orm";
import type { Worker } from "bullmq";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAnnouncer } from "../src/api/announce.js";
import { competitors, polls } from "../src/db/schema.js";
import { createSourceClient } from "../src/listing/source-client.js";
import { selectDuePolls } from "../src/polling/dispatcher.js";
import { startPollWorker } from "../src/polling/poll-worker.js";
import { createAdaptiveRate, type AdaptiveRate } from "../src/polling/rate.js";
import { createPollQueue, enqueuePolls, type PollQueue } from "../src/polling/queue.js";
import { addCompetitor, createTestDatabase, getCompetitor, type TestDatabase } from "./helpers/database.js";
import { testRedis, uniqueName } from "./helpers/redis.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

const listing = { title: "Acme CRM", tagline: "Simple CRM", price: "$39/mo", description: "Track leads." };
const log = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("polling", () => {
  let database: TestDatabase;
  let source: StubServer;
  let queue: PollQueue;
  let worker: Worker | undefined;
  let rate: AdaptiveRate;

  beforeAll(async () => {
    database = await createTestDatabase();
  });
  afterAll(() => database.drop());
  beforeEach(async () => {
    source = await startStubServer((_request, response) => {
      sendJson(response, 200, listing);
    });
    queue = createPollQueue(testRedis(), uniqueName("polls"));
    await queue.waitUntilReady();
    rate = createAdaptiveRate(queue, testRedis(), 50);
  });
  afterEach(async () => {
    await worker?.close(true);
    worker = undefined;
    await rate.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await source.close();
    await database.db.delete(polls);
    await database.db.update(competitors).set({ removedAt: new Date() });
  });

  const start = (requestsPerSecond = 50) => {
    worker = startPollWorker({
      db: database.db,
      queue,
      connection: testRedis(),
      fetchListing: createSourceClient({ baseUrl: source.url, timeoutMs: 1000 }),
      log,
      intervalMs: 900_000,
      sourceTimeoutMs: 1000,
      requestsPerSecond,
      concurrency: 50,
      rate,
    });
  };
  const dispatch = async () => {
    await enqueuePolls(queue, await selectDuePolls(database.db, new Date()));
  };
  const until = async (condition: () => Promise<boolean> | boolean) => {
    const deadline = performance.now() + 10_000;
    while (!(await condition())) {
      if (performance.now() > deadline) throw new Error("Condition was not met in time");
      await sleep(20);
    }
  };
  const pollsOf = (id: number) =>
    database.db.select().from(polls).where(eq(polls.competitorId, id)).orderBy(asc(polls.id));

  test("a due competitor is polled once, although the dispatcher runs often", async () => {
    const { id } = await addCompetitor(database.db, "once");
    start();
    for (let run = 0; run < 5; run += 1) await dispatch();
    await until(async () => (await pollsOf(id)).length > 0);
    await dispatch();
    await sleep(300);
    expect(await pollsOf(id)).toHaveLength(1);
    expect(source.requests).toHaveLength(1);
  });

  test("a 429 creates no poll, pauses everything, and the poll runs later", async () => {
    const { id } = await addCompetitor(database.db, "limited");
    let answers = 0;
    source.handle((_request, response) => {
      answers += 1;
      if (answers === 1) sendJson(response, 429, {}, { "retry-after": "1" });
      else sendJson(response, 200, listing);
    });
    start();
    await dispatch();
    await until(() => answers === 1);
    await sleep(500);
    expect(await pollsOf(id)).toEqual([]);
    expect((await getCompetitor(database.db, id)).attemptToken).toBeNull();
    expect(answers).toBe(1);
    expect(await rate.current()).toBeCloseTo(40);

    await until(async () => (await pollsOf(id)).length === 1);
    const [first, second] = source.requests;
    expect((second?.receivedAt ?? 0) - (first?.receivedAt ?? 0)).toBeGreaterThan(950);
  });

  test("a competitor removed during the request saves nothing", async () => {
    const { id } = await addCompetitor(database.db, "removed");
    source.handle((_request, response) => {
      setTimeout(() => {
        sendJson(response, 200, listing);
      }, 300);
    });
    start();
    await dispatch();
    await until(() => source.requests.length === 1);
    await database.db
      .update(competitors)
      .set({ removedAt: new Date(), attemptToken: null, attemptExpiresAt: null })
      .where(eq(competitors.id, id));
    await sleep(500);
    expect(await pollsOf(id)).toEqual([]);
  });

  test("a job for a competitor that is no longer due sends no request", async () => {
    const later = new Date(Date.now() + 60_000);
    const { id } = await addCompetitor(database.db, "not-due", { nextPollAt: later });
    start();
    await enqueuePolls(queue, [{ competitorId: id, isManual: false }]);
    await sleep(300);
    expect(source.requests).toEqual([]);
  });

  test("due polls come back after Redis loses the queue", async () => {
    const { id } = await addCompetitor(database.db, "lost");
    await dispatch();
    await queue.obliterate({ force: true });
    start();
    await dispatch();
    await until(async () => (await pollsOf(id)).length === 1);
  });

  test("a retry does not wait behind many new competitors", async () => {
    const past = (seconds: number) => new Date(Date.now() - seconds * 1000);
    for (let index = 0; index < 20; index += 1) {
      await addCompetitor(database.db, `new-${index}`, { nextPollAt: past(600) });
    }
    const retry = await addCompetitor(database.db, "retry", { nextPollAt: past(1), nextPollReason: "retry" });
    const [next] = await selectDuePolls(database.db, new Date(), 10);
    expect(next?.competitorId).toBe(retry.id);
  });

  test("many new competitors do not displace the ones that are already due", async () => {
    const scheduled = { nextPollReason: "scheduled" as const };
    const announce = createAnnouncer(queue, log);
    const fresh: number[] = [];
    for (let index = 0; index < 120; index += 1) {
      const { id } = await addCompetitor(database.db, `fresh-${index}`);
      fresh.push(id);
      await announce([id], false);
    }
    for (let index = 0; index < 30; index += 1) await addCompetitor(database.db, `known-${index}`, scheduled);
    start(200);
    const keepDispatching = setInterval(() => void dispatch(), 100);
    await until(() => source.requests.length === 150);
    clearInterval(keepDispatching);
    const order = source.requests.map((request) => request.path.includes("known"));
    // At most the 50 that were queued first can stand before them, and then they alternate.
    expect(order.lastIndexOf(true)).toBeLessThan(120);
  });

  test("a manual check goes ahead of polls that are already queued", async () => {
    const past = (seconds: number) => new Date(Date.now() - seconds * 1000);
    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const values = { nextPollAt: past(100 - index), nextPollReason: "scheduled" as const };
      ids.push((await addCompetitor(database.db, `queue-${index}`, values)).id);
    }
    await dispatch();
    const last = ids.at(-1) ?? 0;
    await database.db.update(competitors).set({ nextPollReason: "manual" }).where(eq(competitors.id, last));
    await dispatch();
    start(10);
    await until(() => source.requests.length === 4);
    expect(source.requests.map((request) => request.path.split("-").at(-1))).toEqual(["3", "0", "1", "2"]);
  });

  test("first polls and retries take at most half of the places when scheduled polls wait", async () => {
    const add = async (prefix: string, count: number, nextPollReason: "first" | "scheduled" | "manual") => {
      for (let index = 0; index < count; index += 1) {
        await addCompetitor(database.db, `${prefix}-${index}`, { nextPollReason });
      }
    };
    await add("share-first", 20, "first");
    const reasons = async () => {
      const selected = await selectDuePolls(database.db, new Date(), 10);
      const rows = await Promise.all(selected.map((poll) => getCompetitor(database.db, poll.competitorId)));
      return rows.map((row) => row.nextPollReason);
    };
    expect(await reasons()).toEqual(Array(10).fill("first"));

    await add("share-scheduled", 20, "scheduled");
    const mixed = await reasons();
    expect(mixed.filter((reason) => reason === "first")).toHaveLength(5);
    expect(mixed.slice(0, 4)).toEqual(["first", "scheduled", "first", "scheduled"]);

    await add("share-manual", 2, "manual");
    expect((await reasons()).slice(0, 2)).toEqual(["manual", "manual"]);
  });
});
