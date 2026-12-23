import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createServer, type ServerOptions } from "../src/api/server.js";
import type { StatusView } from "../src/api/status.js";
import { competitors, llmState, llmUsage } from "../src/db/schema.js";
import { createLlmClient } from "../src/summaries/llm-client.js";
import { startTracing } from "../src/summaries/tracing.js";
import { addCompetitor, createTestDatabase, getCompetitor, type TestDatabase } from "./helpers/database.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

describe("checks, status, simulator and tracing", () => {
  let database: TestDatabase;
  let provided: StubServer;
  let app: FastifyInstance;
  let announced: { ids: number[]; isManual: boolean }[] = [];

  const start = async (options: Partial<ServerOptions> = {}) =>
    createServer({
      db: database.db,
      announce: (ids, isManual) => {
        announced.push({ ids, isManual });
        return Promise.resolve();
      },
      dailyCap: 7,
      status: { intervalSeconds: 900, requestsPerSecond: 4.5, readRate: () => Promise.resolve(null) },
      ...options,
    });

  beforeAll(async () => {
    database = await createTestDatabase();
  });
  afterAll(() => database.drop());
  beforeEach(async () => {
    announced = [];
    provided = await startStubServer((_request, response) => {
      sendJson(response, 200, {});
    });
    app = await start();
  });
  afterEach(async () => {
    await app.close();
    await provided.close();
  });
  const status = async (server = app) => (await server.inject("/api/status")).json<StatusView>();
  const check = (ids: unknown) => app.inject({ method: "POST", url: "/api/checks", payload: { ids } });

  test("a manual check makes the poll due now", async () => {
    const later = new Date(Date.now() + 600_000);
    const values = { nextPollAt: later, nextPollReason: "scheduled" as const };
    const idle = await addCompetitor(database.db, "idle", values);
    const running = await addCompetitor(database.db, "running", { ...values, attemptExpiresAt: later });
    await addCompetitor(database.db, "removed", { ...values, removedAt: new Date() });

    const response = await check(["idle", " idle ", "running", "removed", "unknown"]);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: ["idle", "running"], notTracked: ["removed", "unknown"] });
    expect(announced).toEqual([{ ids: [idle.id], isManual: true }]);
    const checked = await getCompetitor(database.db, idle.id);
    expect(checked.nextPollReason).toBe("manual");
    expect(checked.nextPollAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await getCompetitor(database.db, running.id)).nextPollReason).toBe("scheduled");
  });

  test("invalid manual checks are rejected", async () => {
    for (const ids of [undefined, [], "idle", Array.from({ length: 51 }, (_, index) => `id-${index}`)]) {
      expect((await check(ids)).statusCode).toBe(400);
    }
  });

  test("the status shows coverage, the rate and LLM usage", async () => {
    await database.db.update(competitors).set({ removedAt: new Date() });
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await addCompetitor(database.db, "old", { presence: "listed", lastPolledAt: at(20) });
    await addCompetitor(database.db, "new", { presence: "not_listed", lastPolledAt: at(5) });
    await addCompetitor(database.db, "typo", { presence: "unknown", lastPolledAt: at(60) });
    const result = await status();
    expect(result).toMatchObject({
      tracked: 3,
      currentRequestsPerSecond: null,
      estimatedCycleSeconds: 900,
      llm: { callsToday: 0, dailyCap: 7, waitingChanges: 0, unavailableUntil: null },
      devTools: false,
    });
    expect(Date.parse(result.oldestCheckAt ?? "")).toBeCloseTo(at(20).getTime(), -3);

    const slow = await start({
      status: {
        intervalSeconds: 1,
        requestsPerSecond: 4.5,
        readRate: () => Promise.resolve({ requestsPerSecond: 0.5, pausedUntil: null }),
      },
    });
    expect(await status(slow)).toMatchObject({ currentRequestsPerSecond: 0.5, estimatedCycleSeconds: 6 });
    await slow.close();
  });

  test("the simulator does not exist by default", async () => {
    expect((await app.inject({ method: "POST", url: "/api/dev/restart" })).statusCode).toBe(404);
  });

  test("the simulator controls the provided services and the daily cap", async () => {
    const server = await start({ dev: { sourceUrl: provided.url, mockLlmUrl: provided.url } });
    const act = async (action: string) =>
      (await server.inject({ method: "POST", url: `/api/dev/${action}` })).statusCode;
    expect((await status(server)).devTools).toBe(true);
    expect(await act("next-version")).toBe(204);
    expect(await act("llm-fails")).toBe(204);
    expect(provided.requests.map(({ path, body }) => [path, body])).toEqual([
      ["/control/advance", "{}"],
      ["/control/configure", '{"failNext":3}'],
    ]);
    await database.db.insert(llmUsage).values({ day: new Date().toISOString().slice(0, 10), calls: 3 });
    expect(await act("cap-reached")).toBe(204);
    expect((await status(server)).llm.callsToday).toBeGreaterThanOrEqual(7);
    await database.db.update(llmState).set({ blockedUntil: new Date(Date.now() + 60_000) });
    expect(await act("restart")).toBe(204);
    // The calls that were really made still count.
    expect((await status(server)).llm).toMatchObject({ callsToday: 3, unavailableUntil: null });
    expect(await act("unknown")).toBe(404);
    provided.handle((_request, response) => {
      sendJson(response, 404, {});
    });
    expect(await act("next-version")).toBe(502);
    await server.close();
    await database.db.delete(llmUsage);
  });

  test("with a real model the simulator leaves the LLM alone, and the rest still works", async () => {
    const server = await start({ dev: { sourceUrl: provided.url, mockLlmUrl: null } });
    const act = (action: string) => server.inject({ method: "POST", url: `/api/dev/${action}` });
    expect((await act("restart")).statusCode).toBe(204);
    expect((await act("llm-fails")).statusCode).toBe(409);
    expect(provided.requests.map((request) => request.path)).toEqual(["/control/reset"]);
    await server.close();
    await database.db.delete(llmUsage);
  });

  test("summaries work without Langfuse and when it cannot be reached", async () => {
    expect(startTracing({}).callbacks).toEqual([]);
    const tracing = startTracing({
      LANGFUSE_PUBLIC_KEY: "public",
      LANGFUSE_SECRET_KEY: "secret",
      LANGFUSE_BASE_URL: "http://127.0.0.1:1",
    });
    provided.handle((_request, response) => {
      sendJson(response, 200, {
        id: "stub",
        object: "chat.completion",
        created: 0,
        model: "stub",
        choices: [{ index: 0, message: { role: "assistant", content: "Now $29." }, finish_reason: "stop" }],
      });
    });
    const describeChanges = createLlmClient({
      baseUrl: `${provided.url}/v1`,
      model: "stub",
      apiKey: "stub",
      timeoutMs: 1000,
      callbacks: tracing.callbacks,
    });
    const change = {
      changeId: "1",
      competitorId: "acme-crm",
      kind: "updated" as const,
      fields: [{ field: "price" as const, old: "$39", new: "$29", reported: true }],
      earlierPrices: [],
    };
    await expect(describeChanges([change])).resolves.toMatchObject({ kind: "answered" });
    const startedAt = performance.now();
    await tracing.stop();
    expect(performance.now() - startedAt).toBeLessThan(6000);
  });

  test.each([
    [401, "unavailable"],
    [402, "unavailable"],
    [455, "unavailable"],
    [500, "unclear"],
    [422, "unusable"],
  ])("an error %i hidden in a 200 answer is %s", async (code, kind) => {
    provided.handle((_request, response) => {
      sendJson(response, 200, { code, msg: "Hidden problem" });
    });
    const describeChanges = createLlmClient({
      baseUrl: provided.url,
      model: "stub",
      apiKey: "stub",
      timeoutMs: 1000,
    });
    const change = { changeId: "1", competitorId: "a", kind: "updated" as const, fields: [], earlierPrices: [] };
    await expect(describeChanges([change])).resolves.toMatchObject({ kind });
    await expect(describeChanges([change, { ...change, changeId: "2" }])).resolves.toMatchObject({ kind });
    expect(provided.requests).toHaveLength(2);
  });

  test("every competitor id in a check is matched exactly", async () => {
    await addCompetitor(database.db, "Exact");
    expect((await check(["exact"])).json()).toEqual({ accepted: [], notTracked: ["exact"] });
    const [row] = await database.db.select().from(competitors).where(eq(competitors.externalId, "Exact"));
    expect(row?.nextPollReason).toBe("first");
  });
});
