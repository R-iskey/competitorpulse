import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Worker } from "bullmq";
import { asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createServer } from "../src/api/server.js";
import { connectDatabase } from "../src/db/client.js";
import { changes, competitors, polls } from "../src/db/schema.js";
import { createSourceClient } from "../src/listing/source-client.js";
import { selectDuePolls } from "../src/polling/dispatcher.js";
import { startPollWorker } from "../src/polling/poll-worker.js";
import { createPollQueue, enqueuePolls, type PollQueue } from "../src/polling/queue.js";
import { createAdaptiveRate, type AdaptiveRate } from "../src/polling/rate.js";
import { addCompetitor, createTestDatabase, getCompetitor, type TestDatabase } from "./helpers/database.js";
import { testRedis, uniqueName } from "./helpers/redis.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

const listing = { title: "Acme CRM", tagline: "Simple CRM", price: "$39/mo", description: "Track leads." };
const log = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("recovery", () => {
  let database: TestDatabase;
  let source: StubServer;
  let queue: PollQueue;
  let rate: AdaptiveRate;
  let app: FastifyInstance;
  const workers: Worker[] = [];

  beforeAll(async () => {
    database = await createTestDatabase();
    app = await createServer({
      db: database.db,
      announce: () => Promise.resolve(),
      dailyCap: 10,
      status: { intervalSeconds: 900, requestsPerSecond: 4.5, readRate: () => Promise.resolve(null) },
    });
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  beforeEach(async () => {
    source = await startStubServer((_request, response) => {
      sendJson(response, 200, listing);
    });
    queue = createPollQueue(testRedis(), uniqueName("polls"));
    await queue.waitUntilReady();
    rate = createAdaptiveRate(queue, testRedis(), 50);
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.close(true)));
    await rate.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await source.close();
    await database.db.update(competitors).set({ removedAt: new Date() });
  });

  const startWorker = (requestsPerSecond = 50) => {
    const worker = startPollWorker({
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
    workers.push(worker);
    return worker;
  };
  const dispatch = async () => {
    await enqueuePolls(queue, await selectDuePolls(database.db, new Date()));
  };
  const until = async (condition: () => Promise<boolean> | boolean, timeoutMs = 10_000) => {
    const deadline = performance.now() + timeoutMs;
    while (!(await condition())) {
      if (performance.now() > deadline) throw new Error("Condition was not met in time");
      await sleep(20);
    }
  };
  const pollsOf = (id: number) =>
    database.db.select().from(polls).where(eq(polls.competitorId, id)).orderBy(asc(polls.id));
  const makeDue = (id: number) =>
    database.db.update(competitors).set({ nextPollAt: new Date(Date.now() - 1000) }).where(eq(competitors.id, id));
  const pollAgain = async (id: number) => {
    const before = (await pollsOf(id)).length;
    await makeDue(id);
    await dispatch();
    await until(async () => (await pollsOf(id)).length > before, 3000);
  };

  test("a lost PostgreSQL connection during a transaction fails that transaction, not the process", async () => {
    const errors: Error[] = [];
    const { db, close } = connectDatabase(database.url, (error) => errors.push(error));
    const lost = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await database.db.execute(sql`select pg_terminate_backend(${rows[0]?.pid})`);
      await sleep(200);
      await tx.execute(sql`select 1`);
    });
    await expect(lost).rejects.toThrow();
    // Without a listener on the connection itself, this error would stop the process.
    expect(errors.map((error) => error.message)).toContain(
      "terminating connection due to administrator command",
    );
    expect((await db.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }]);
    await close();
  });

  test("a listing with half of an emoji does not stop its competitor", async () => {
    const { id } = await addCompetitor(database.db, "emoji");
    source.handle((_request, response) => {
      sendJson(response, 200, { ...listing, description: "Great tool \ud83d" });
    });
    startWorker();
    await pollAgain(id);
    await pollAgain(id);
    expect((await pollsOf(id)).map((poll) => poll.note)).toEqual(["first_snapshot", "no_change"]);
  });

  test("a poll that another worker started and lost is taken again after its claim expires", async () => {
    const { id } = await addCompetitor(database.db, "crashed", {
      attemptToken: randomUUID(),
      attemptExpiresAt: new Date(Date.now() + 700),
    });
    startWorker();
    await dispatch();
    await sleep(300);
    expect(await pollsOf(id)).toEqual([]);
    await sleep(500);
    await dispatch();
    await until(async () => (await pollsOf(id)).length === 1);
  });

  test("removing and adding again during a request drops the old answer and starts fresh", async () => {
    const { id } = await addCompetitor(database.db, "again");
    let answers = 0;
    source.handle((_request, response) => {
      answers += 1;
      const price = answers === 1 ? "$1/mo" : "$39/mo";
      setTimeout(
        () => {
          sendJson(response, 200, { ...listing, price });
        },
        answers === 1 ? 600 : 0,
      );
    });
    startWorker();
    await dispatch();
    await until(() => answers === 1);
    expect((await app.inject({ method: "DELETE", url: "/api/competitors/again" })).statusCode).toBe(204);
    const added = await app.inject({ method: "POST", url: "/api/competitors", payload: { id: "again" } });
    expect(added.statusCode).toBe(201);
    await sleep(800);
    await dispatch();
    await until(async () => (await pollsOf(id)).length > 0);
    await sleep(200);
    expect(await pollsOf(id)).toMatchObject([{ note: "first_snapshot" }]);
    expect((await getCompetitor(database.db, id)).baselinePrice).toBe("$39/mo");
    expect(await database.db.select().from(changes).where(eq(changes.competitorId, id))).toEqual([]);
  });

  test("slow database answers do not turn into a burst of requests", async () => {
    for (let index = 0; index < 20; index += 1) await addCompetitor(database.db, `burst-${index}`);
    await dispatch();
    // Holds every claim back for 2.5 seconds, while the queue goes on releasing jobs.
    const blocked = database.db.transaction(async (tx) => {
      await tx.execute(sql`lock table competitors in share row exclusive mode`);
      await sleep(2500);
    });
    startWorker(5);
    await blocked;
    await until(() => source.requests.length === 20, 12_000);
    const times = source.requests.map((request) => request.receivedAt);
    const busiest = Math.max(...times.map((from) => times.filter((at) => at >= from && at < from + 1000).length));
    // 5 per second, and one more for the borders of the second.
    expect(busiest).toBeLessThanOrEqual(6);
  });

  test("polling goes on when every claim is slow", async () => {
    await database.db.execute(sql`
      create function slow_claim() returns trigger language plpgsql as $$
      begin
        if new.attempt_token is not null then perform pg_sleep(1.2); end if;
        return new;
      end $$`);
    await database.db.execute(
      sql`create trigger slow_claim before update on competitors for each row execute function slow_claim()`,
    );
    const { id } = await addCompetitor(database.db, "slow-claim");
    startWorker(5);
    await dispatch();
    await until(async () => (await pollsOf(id)).length === 1, 5000);
    await database.db.execute(sql`drop trigger slow_claim on competitors`);
  });
});
