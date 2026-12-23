import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { ModelStatsView } from "../src/api/models.js";
import { createServer } from "../src/api/server.js";
import { llmModels, loadConfig } from "../src/config.js";
import { changes, llmCalls, llmState, llmUsage, polls } from "../src/db/schema.js";
import { createLlmClient } from "../src/summaries/llm-client.js";
import { createRandomChoice, describeWaitingChanges } from "../src/summaries/timer.js";
import { addCompetitor, createTestDatabase, type TestDatabase } from "./helpers/database.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
const rules = { dailyCap: 100, minSecondsBetweenCalls: 0, groupSize: 1, timeoutMs: 1000 };
const chatAnswer = {
  id: "stub",
  object: "chat.completion",
  created: 0,
  model: "a",
  choices: [{ index: 0, message: { role: "assistant", content: "Now $29." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
};
const responsesAnswer = (text: string, status = "completed") => ({
  id: "stub",
  object: "response",
  created_at: 0,
  status,
  model: "b",
  output: [
    { type: "message", id: "m", role: "assistant", status, content: [{ type: "output_text", text, annotations: [] }] },
  ],
  usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
});

describe("A/B test of models", () => {
  let database: TestDatabase;
  let llm: StubServer;
  let app: FastifyInstance;
  let nextId = 0;

  beforeAll(async () => {
    database = await createTestDatabase();
    app = await createServer({
      db: database.db,
      announce: () => Promise.resolve(),
      dailyCap: 100,
      status: { intervalSeconds: 900, requestsPerSecond: 4.5, readRate: () => Promise.resolve(null) },
      models: [{ model: "a", inputPrice: 1, outputPrice: 10 }, { model: "b" }],
    });
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  beforeEach(async () => {
    llm = await startStubServer((request, response) => {
      sendJson(response, 200, request.path.endsWith("/responses") ? responsesAnswer("Now $29.") : chatAnswer);
    });
  });
  afterEach(async () => {
    await llm.close();
    await database.db.delete(changes);
    await database.db.delete(llmCalls);
    await database.db.delete(llmUsage);
    await database.db.update(llmState).set({ blockedUntil: null, failuresInARow: 0, lastCallAt: null });
  });

  const client = (model: string, api: "chat" | "responses") =>
    createLlmClient({
      baseUrl: `${llm.url}/v1`,
      model,
      apiKey: "stub",
      timeoutMs: 1000,
      api,
      reasoningEffort: "low",
    });
  const variants = () => [
    { model: "a", describe: client("a", "chat") },
    { model: "b", describe: client("b", "responses") },
  ];
  async function addChange() {
    nextId += 1;
    const externalId = `competitor-${nextId}`;
    const { id } = await addCompetitor(database.db, externalId);
    const values = { competitorId: id, fetchedAt: new Date(), outcome: "ok", changed: true } as const;
    const [poll] = await database.db.insert(polls).values({ ...values, durationMs: 1, reason: "first" }).returning();
    await database.db.insert(changes).values({
      pollId: poll?.id ?? 0,
      competitorId: id,
      detectedAt: new Date(),
      kind: "updated",
      fields: [{ field: "price", old: "$39/mo", new: "$29/mo", reported: true }],
      priority: 1,
      summaryStatus: "pending",
    });
    return { externalId, snapshotId: String(poll?.id) };
  }
  const stats = async () => (await app.inject("/api/models")).json<ModelStatsView[]>();

  test("both models write summaries without extra calls, and their numbers are kept apart", async () => {
    for (let count = 0; count < 4; count += 1) await addChange();
    const picks = [0.1, 0.9, 0.9, 0.9];
    const choose = createRandomChoice(variants(), () => picks.shift() ?? 0);
    await describeWaitingChanges({ db: database.db, rules, choose, log });
    expect(llm.requests.map((request) => request.path)).toEqual([
      "/v1/chat/completions",
      "/v1/responses",
      "/v1/responses",
      "/v1/responses",
    ]);
    expect(await stats()).toMatchObject([
      { model: "a", calls: 1, failedCalls: 0, changes: 1, validTexts: 1, inputTokens: 100, costUsd: 0.0002 },
      { model: "b", calls: 3, failedCalls: 0, changes: 3, validTexts: 3, inputTokens: 600, costUsd: null },
    ]);
  });

  test("the wish for less reasoning reaches both formats, and streaming is off", async () => {
    const change = {
      changeId: "1",
      competitorId: "acme-crm",
      kind: "updated" as const,
      fields: [{ field: "price" as const, old: "$39", new: "$29", reported: true }],
      earlierPrices: [],
    };
    for (const variant of variants()) await variant.describe([change]);
    const [chat, responses] = llm.requests.map((request) => JSON.parse(request.body) as Record<string, unknown>);
    expect(chat).toMatchObject({ reasoning_effort: "low" });
    expect(responses).toMatchObject({ reasoning: { effort: "low" }, stream: false });
  });

  test.each([
    ["chat", "```json\n", "\n```"],
    ["responses", "<escape>", "</escape>"],
    ["responses", "", ""],
  ] as const)(
    "a group answer is read in the %s format when %j stands before it",
    async (api, before, after) => {
      const entry = { competitorId: "acme-crm", kind: "updated" as const, earlierPrices: [] };
      const fields = [{ field: "price" as const, old: "$39", new: "$29", reported: true }];
      const group = ["1", "2"].map((changeId) => ({ ...entry, changeId, fields }));
      const summaries = group.map(({ changeId, competitorId }) => ({ changeId, competitorId, summary: "Now $29." }));
      const text = `${before}${JSON.stringify({ summaries })}${after}`;
      llm.handle((_request, response) => {
        const [choice] = chatAnswer.choices;
        const chat = { ...chatAnswer, choices: [{ ...choice, message: { role: "assistant", content: text } }] };
        sendJson(response, 200, api === "chat" ? chat : responsesAnswer(text));
      });
      const result = await client("x", api)(group);
      expect(result).toMatchObject({ kind: "answered", usage: { inputTokens: api === "chat" ? 100 : 200 } });
      expect(result.kind === "answered" && [...result.texts.values()]).toEqual(["Now $29.", "Now $29."]);
      const body = llm.requests[0]?.body ?? "";
      expect(body).toContain('"strict":true');
      expect(body).toContain("Answer only with JSON");
    },
  );

  test("a cut-off answer in the Responses format is not used", async () => {
    await addChange();
    llm.handle((_request, response) => {
      sendJson(response, 200, responsesAnswer("Now $29", "incomplete"));
    });
    const choose = createRandomChoice(variants().slice(1));
    await describeWaitingChanges({ db: database.db, rules, choose, log });
    expect((await database.db.select().from(changes))[0]?.summaryStatus).toBe("failed");
    expect(await stats()).toMatchObject([{ model: "b", calls: 3, changes: 3, validTexts: 0, inputTokens: 600 }]);
  });

  test("after a failure of one model the next call goes to the other", async () => {
    await addChange();
    llm.handle((request, response) => {
      if (request.path.endsWith("/responses")) sendJson(response, 503, {});
      else sendJson(response, 200, chatAnswer);
    });
    const choose = createRandomChoice(variants(), () => 0.9);
    await describeWaitingChanges({ db: database.db, rules, choose, log });
    await database.db.update(llmState).set({ blockedUntil: null });
    await describeWaitingChanges({ db: database.db, rules, choose, log });
    expect((await database.db.select().from(changes))[0]).toMatchObject({ summaryStatus: "done", model: "a" });
    expect(await stats()).toMatchObject([
      { model: "a", failedCalls: 0 },
      { model: "b", failedCalls: 1, changes: 0, medianDurationMs: null },
    ]);
  });

  test("a summary can be rated, and the model stays hidden", async () => {
    const { externalId, snapshotId } = await addChange();
    const rate = (feedback: unknown, snapshot = snapshotId) =>
      app.inject({
        method: "PUT",
        url: `/api/competitors/${externalId}/snapshots/${snapshot}/feedback`,
        payload: { feedback },
      });
    expect((await rate("good")).statusCode).toBe(404);
    await describeWaitingChanges({ db: database.db, rules, choose: createRandomChoice(variants(), () => 0), log });
    expect((await rate("good")).statusCode).toBe(204);
    expect(await stats()).toMatchObject([{ model: "a", good: 1, bad: 0 }]);
    const [snapshot] = (await app.inject(`/api/competitors/${externalId}/snapshots`)).json<object[]>();
    expect(snapshot).toMatchObject({ feedback: "good" });
    expect(snapshot).not.toHaveProperty("model");
    expect((await rate("bad")).statusCode).toBe(204);
    expect((await rate(null)).statusCode).toBe(204);
    expect(await stats()).toMatchObject([{ good: 0, bad: 0 }]);
    expect((await rate("great")).statusCode).toBe(400);
    expect((await rate("good", "x")).statusCode).toBe(400);
    expect((await rate("good", "999999")).statusCode).toBe(404);
  });
});

describe("LLM settings", () => {
  const base = {
    DATABASE_URL: "postgres://localhost/x",
    REDIS_URL: "redis://localhost",
    LISTING_SOURCE_URL: "http://localhost:1/",
    LLM_BASE_URL: "http://localhost:2/v1/",
    LLM_MODEL: "a",
    LLM_API_KEY: "key",
  };

  test("one model by default, and a second one with its own or the same address", () => {
    expect(llmModels(loadConfig({ ...base, LLM_B_MODEL: "" }))).toHaveLength(1);
    const [, second] = llmModels(loadConfig({ ...base, LLM_B_MODEL: "b", LLM_B_API: "responses" }));
    expect(second).toMatchObject({ baseUrl: "http://localhost:2/v1", model: "b", apiKey: "key", api: "responses" });
    expect(() => llmModels(loadConfig({ ...base, LLM_B_MODEL: "a" }))).toThrow("LLM_B_MODEL");
  });

  test("invalid settings are named without their values", () => {
    const load = () => loadConfig({ ...base, LLM_API_KEY: "", DATABASE_URL: "secret-value", LLM_GROUP_SIZE: "0" });
    expect(load).toThrow(/DATABASE_URL[\s\S]*LLM_API_KEY[\s\S]*LLM_GROUP_SIZE/);
    expect(load).not.toThrow(/secret-value/);
  });
});
