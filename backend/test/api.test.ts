import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAnnouncer } from "../src/api/announce.js";
import { createServer } from "../src/api/server.js";
import type { CompetitorView, SnapshotView } from "../src/api/present.js";
import { connectDatabase } from "../src/db/client.js";
import { changes, competitors, llmState, llmUsage } from "../src/db/schema.js";
import { missingFields } from "../src/listing/compare.js";
import type { Listing } from "../src/listing/fields.js";
import { createPollQueue } from "../src/polling/queue.js";
import { savePoll, type CompletedPoll } from "../src/polling/save-poll.js";
import { utcDay } from "../src/summaries/claim.js";
import { createTestDatabase, type TestDatabase } from "./helpers/database.js";

const acme: Listing = {
  title: "Acme CRM",
  tagline: "Simple  CRM for small teams",
  price: "USD 39 per month",
  description: "Track leads &amp; deals.",
};
const listed = (listing: Listing): CompletedPoll => ({
  kind: "listing",
  listing,
  missing: missingFields(listing),
  httpStatus: 200,
});

describe("API", () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  let announced: number[] = [];

  beforeAll(async () => {
    database = await createTestDatabase();
    app = await createServer({
      db: database.db,
      announce: (ids) => {
        announced.push(...ids);
        return Promise.resolve();
      },
      dailyCap: 2,
      status: { intervalSeconds: 900, requestsPerSecond: 4.5, readRate: () => Promise.resolve(null) },
    });
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  beforeEach(() => {
    announced = [];
  });

  const add = (id: unknown) => app.inject({ method: "POST", url: "/api/competitors", payload: { id } });
  const remove = (id: string) =>
    app.inject({ method: "DELETE", url: `/api/competitors/${encodeURIComponent(id)}` });
  const list = async (query = "") =>
    (await app.inject(`/api/competitors${query}`)).json<CompetitorView[]>();
  const snapshots = async (id: string, query = "") => {
    const response = await app.inject(`/api/competitors/${encodeURIComponent(id)}/snapshots${query}`);
    return { response, items: response.json<SnapshotView[]>() };
  };
  const poll = async (externalId: string, result: CompletedPoll) => {
    const token = randomUUID();
    const [row] = await database.db
      .update(competitors)
      .set({ attemptToken: token })
      .where(eq(competitors.externalId, externalId))
      .returning();
    const attempt = { competitorId: row?.id ?? 0, token, result, fetchedAt: new Date(), durationMs: 1 };
    await savePoll(database.db, attempt, 900_000);
  };

  test("adds, lists and removes a competitor", async () => {
    const created = await add("  acme-crm ");
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: "acme-crm", presence: "unknown", checkStatus: "queued" });
    expect(announced).toHaveLength(1);

    expect((await add("acme-crm")).statusCode).toBe(200);
    expect(announced).toHaveLength(1);
    expect((await list()).map((competitor) => competitor.id)).toEqual(["acme-crm"]);

    const removed = await remove("acme-crm");
    expect([removed.statusCode, removed.body]).toEqual([204, ""]);
    expect(await list()).toEqual([]);
    expect((await remove("acme-crm")).statusCode).toBe(404);
    expect((await snapshots("acme-crm")).response.statusCode).toBe(404);
  });

  test.each([undefined, 5, "", "   ", ".", "..", "constructor", "__proto__", "toString", "a\nb", "x".repeat(201)])(
    "rejects the id %j",
    async (id) => {
      const response = await add(id);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "invalid_id" } });
    },
  );

  test("a body that is not JSON is the fault of the client", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/competitors",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  test.each(["a/b", "50% off?", "ünï©ode", "€".repeat(200)])("the id %s works in every route", async (id) => {
    expect((await add(id)).statusCode).toBe(201);
    expect((await snapshots(id)).response.statusCode).toBe(200);
    expect((await remove(id)).statusCode).toBe(204);
  });

  test("shows the timeline in the form of the contract", async () => {
    await add("timeline");
    await poll("timeline", listed(acme));
    await poll("timeline", listed({ ...acme, price: "$29.00/mo" }));
    const { items } = await snapshots("timeline");
    expect(items[0]).toMatchObject({
      outcome: "ok",
      title: "Acme CRM",
      tagline: "Simple CRM for small teams",
      price: "$29/mo",
      description: "Track leads & deals.",
      missingFields: [],
      changed: true,
      kind: "updated",
      changes: [{ field: "price", old: "$39/mo", new: "$29/mo", changePercent: -25.6, reported: true }],
      summary: null,
      summaryStatus: "pending",
    });
    expect(items[1]).toMatchObject({ changed: false, note: "first_snapshot", summaryStatus: "not_needed" });
    expect(new Date(items[0]?.fetchedAt ?? "").toISOString()).toBe(items[0]?.fetchedAt);
    expect((await list("?q=TIME"))[0]).toMatchObject({
      id: "timeline",
      changedInLast24h: true,
      lastChange: { kind: "updated", fields: [{ field: "price", old: "$39/mo", new: "$29/mo" }] },
    });
  });

  test("explains every missing summary", async () => {
    await add("reasons");
    const failed = (errorCode: "timeout" | "http_status", httpStatus: number | null): CompletedPoll => ({
      kind: "failed",
      errorCode,
      httpStatus,
    });
    const notFound: CompletedPoll = { kind: "not_found", httpStatus: 404 };
    await poll("reasons", notFound);
    await poll("reasons", listed(acme));
    await poll("reasons", listed(acme));
    await poll("reasons", failed("timeout", null));
    await poll("reasons", failed("http_status", 503));
    await poll("reasons", notFound);
    await poll("reasons", notFound);
    await poll("reasons", listed({ ...acme, description: null }));
    const { items } = await snapshots("reasons");
    expect(items.map((item) => item.summary ?? item.summaryReason).reverse()).toEqual([
      "Not found at the source yet.",
      "First snapshot, nothing to compare with yet.",
      "No change since the previous snapshot.",
      "The check failed: the source did not answer in time.",
      "The check failed: the source answered with the error 503.",
      "No longer listed.",
      "Still not listed.",
      "Listed again, no new changes.",
    ]);
    expect(items[0]).toMatchObject({ outcome: "incomplete", missingFields: ["description"], description: null });
    expect(items[3]).toMatchObject({ outcome: "failed", title: null, price: null });
  });

  test("tells an outage, the daily cap and other states apart", async () => {
    await add("states");
    await poll("states", listed(acme));
    await poll("states", listed({ ...acme, price: "$1/mo" }));
    const status = async () => {
      const [latest] = (await snapshots("states")).items;
      return [latest?.summaryStatus, latest?.summaryReason];
    };
    const day = utcDay(new Date());
    await database.db.insert(llmUsage).values({ day, calls: 2 });
    expect((await status())[0]).toBe("waiting_for_cap");
    await database.db.update(llmState).set({ blockedUntil: new Date(Date.now() + 60_000) });
    expect((await status())[0]).toBe("llm_unavailable");
    await database.db.update(llmState).set({ blockedUntil: null });
    await database.db.delete(llmUsage);
    expect((await status())[0]).toBe("pending");
    for (const summaryStatus of ["failed", "skipped"] as const) {
      await database.db.update(changes).set({ summaryStatus }).where(eq(changes.summaryStatus, "pending"));
      const [shown, reason] = await status();
      expect(shown).toBe(summaryStatus);
      expect(reason).toBeTruthy();
      await database.db.update(changes).set({ summaryStatus: "pending" }).where(eq(changes.summaryStatus, summaryStatus));
    }
  });

  test("adding again starts fresh, keeps history and explains cancelled summaries", async () => {
    await add("again");
    await poll("again", listed(acme));
    await poll("again", listed({ ...acme, price: "$1/mo" }));
    await remove("again");
    expect((await add("again")).statusCode).toBe(201);
    expect((await list("?q=again"))[0]).toMatchObject({
      presence: "unknown",
      changedInLast24h: false,
      lastChange: null,
    });
    await poll("again", listed({ ...acme, price: "$99/mo" }));
    const { items } = await snapshots("again");
    expect(items.map((item) => item.note ?? item.summaryStatus)).toEqual([
      "first_snapshot",
      "cancelled",
      "first_snapshot",
    ]);
  });

  test("pages through the timeline and filters changes", async () => {
    await add("pages");
    await poll("pages", listed(acme));
    for (let count = 0; count < 4; count += 1) await poll("pages", listed(acme));
    await poll("pages", listed({ ...acme, price: "$1/mo" }));
    const first = await snapshots("pages", "?limit=4");
    expect(first.items).toHaveLength(4);
    expect(first.response.headers["x-has-more"]).toBe("true");
    const second = await snapshots("pages", `?limit=4&before=${first.items.at(-1)?.id ?? ""}`);
    expect(second.items).toHaveLength(2);
    expect(second.response.headers["x-has-more"]).toBe("false");
    expect((await snapshots("pages", "?changesOnly=true")).items).toHaveLength(1);
    for (const query of ["?limit=0", "?limit=501", "?limit=x", "?before=x", "?changesOnly=yes"]) {
      expect((await snapshots("pages", query)).response.statusCode).toBe(400);
    }
  });

  test("announcing a poll gives up quickly while Redis is down", async () => {
    const warnings: unknown[] = [];
    const log = { info: () => undefined, warn: (detail: unknown) => warnings.push(detail), error: () => undefined };
    const queue = createPollQueue({ host: "127.0.0.1", port: 1 });
    queue.on("error", () => undefined);
    const startedAt = performance.now();
    await createAnnouncer(queue, log)([1], true);
    expect(performance.now() - startedAt).toBeLessThan(900);
    expect(warnings).toHaveLength(1);
    await queue.close();
  });

  test("health is good with a database and bad without one", async () => {
    expect((await app.inject("/health")).json()).toEqual({ status: "ok" });
    const lost = connectDatabase("postgres://127.0.0.1:1/none", () => undefined);
    const server = await createServer({
      db: lost.db,
      announce: () => Promise.resolve(),
      dailyCap: 1,
      status: { intervalSeconds: 1, requestsPerSecond: 1, readRate: () => Promise.resolve(null) },
    });
    const response = await server.inject("/health");
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("127.0.0.1");
    await server.close();
    await lost.close();
  });
});
