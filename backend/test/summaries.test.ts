import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { changes, llmState, llmUsage, polls } from "../src/db/schema.js";
import type { FieldChange } from "../src/listing/compare.js";
import { finishCall, startCall, utcDay, type CallRules, type LlmResult } from "../src/summaries/claim.js";
import { createLlmClient } from "../src/summaries/llm-client.js";
import { shorten } from "../src/summaries/prompt.js";
import { createRandomChoice, describeWaitingChanges } from "../src/summaries/timer.js";
import { addCompetitor, createTestDatabase, type TestDatabase } from "./helpers/database.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
const price = (from: string, to: string): FieldChange => ({ field: "price", old: from, new: to, reported: true });
const tagline = (to: string): FieldChange => ({ field: "tagline", old: "Old", new: to, reported: true });
const minutes = (count: number) => count * 60_000;

interface ChatRequest {
  messages: { role: string; content: string }[];
  response_format?: unknown;
}

describe("summaries", () => {
  let database: TestDatabase;
  let llm: StubServer;
  let nextId = 0;
  const rules: CallRules = { dailyCap: 100, minSecondsBetweenCalls: 0, groupSize: 20, timeoutMs: 500 };

  beforeAll(async () => {
    database = await createTestDatabase();
  });
  afterAll(() => database.drop());
  beforeEach(async () => {
    llm = await startStubServer(likeTheMock);
  });
  afterEach(async () => {
    await llm.close();
    await database.db.delete(changes);
    await database.db.delete(llmUsage);
    await database.db.update(llmState).set({
      lastCallAt: null,
      callToken: null,
      callExpiresAt: null,
      blockedUntil: null,
      failuresInARow: 0,
      lastError: null,
    });
  });

  /** Answers like the provided mock server. */
  const likeTheMock: Parameters<StubServer["handle"]>[0] = (request, response) => {
    const content = lastUserMessage(request.body).trim().replaceAll("\n", " ").slice(0, 160);
    sendJson(response, 200, completion(`Mock AI summary (not a real model). Based on what you sent: "${content}"`));
  };
  const lastUserMessage = (body: string) => (JSON.parse(body) as ChatRequest).messages.at(-1)?.content ?? "";
  const completion = (content: string, finishReason = "stop") => ({
    id: "stub",
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [
      { index: 0, message: { role: "assistant", content }, logprobs: null, finish_reason: finishReason },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const answerWith = (content: string, finishReason?: string) => {
    llm.handle((_request, response) => {
      sendJson(response, 200, completion(content, finishReason));
    });
  };

  async function addChange(values: Partial<typeof changes.$inferInsert> = {}, competitorId?: number) {
    nextId += 1;
    const owner = competitorId ?? (await addCompetitor(database.db, `competitor-${nextId}`)).id;
    const [poll] = await database.db
      .insert(polls)
      .values({
        competitorId: owner,
        fetchedAt: new Date(),
        outcome: "ok",
        changed: true,
        durationMs: 1,
        reason: "scheduled",
      })
      .returning();
    const [change] = await database.db
      .insert(changes)
      .values({
        pollId: poll?.id ?? 0,
        competitorId: owner,
        detectedAt: new Date(),
        kind: "updated",
        fields: [price("$39/mo", "$29/mo")],
        priority: 1,
        summaryStatus: "pending",
        ...values,
      })
      .returning();
    if (!change) throw new Error("The change was not inserted");
    return change;
  }
  const allChanges = () => database.db.select().from(changes).orderBy(asc(changes.id));
  const state = async () => (await database.db.select().from(llmState))[0];
  const callsToday = async () =>
    (await database.db.select().from(llmUsage).where(eq(llmUsage.day, utcDay(new Date()))))[0]?.calls ?? 0;
  const run = (overrides: Partial<CallRules> = {}) =>
    describeWaitingChanges({
      db: database.db,
      rules: { ...rules, ...overrides },
      choose: createRandomChoice([
        {
          model: "stub",
          describe: createLlmClient({ baseUrl: `${llm.url}/v1`, model: "stub", apiKey: "stub", timeoutMs: 500 }),
        },
      ]),
      log,
    });
  /** Starts a call and ends it with a given result. */
  const callWith = async (result: LlmResult | "answers", at: Date) => {
    const call = await startCall(database.db, rules, at);
    if (!call) return null;
    const texts = new Map(call.changes.map((change) => [change.changeId, "Text"]));
    await finishCall(database.db, call, result === "answers" ? { kind: "answered", texts, model: "m" } : result, at);
    return call.changes.map((change) => Number(change.changeId));
  };

  describe("one change per call", () => {
    const single = { groupSize: 1 };

    test("the answer of the mock is accepted for every kind of price", async () => {
      const long = "Track leads and deals in one place. ".repeat(20);
      await addChange();
      await addChange({ fields: [price("€96/yr", "Free")] });
      await addChange({ fields: [price("$999/mo", "$1,200/mo")] });
      await addChange({ fields: [price("$10/mo", "Contact us")] });
      await addChange({
        fields: [price("€96/yr", "€8/seat/mo"), { field: "description", old: long, new: `${long}!`, reported: true }],
      });
      await run(single);
      expect((await allChanges()).map((change) => change.summaryStatus)).toEqual(Array(5).fill("done"));
      expect(await callsToday()).toBe(5);
    });

    test("only reported fields are sent, without a structured format", async () => {
      await addChange({ fields: [price("$39/mo", "$29/mo"), { ...tagline("Secret"), reported: false }] });
      await run(single);
      const request = JSON.parse(llm.requests[0]?.body ?? "") as ChatRequest;
      expect(request.response_format).toBeUndefined();
      expect(request.messages.map((message) => message.role)).toEqual(["system", "user"]);
      expect(lastUserMessage(llm.requests[0]?.body ?? "")).toMatch(/^price: \$39\/mo -> \$29\/mo\nCompetitor: /);
    });

    test.each([
      ["an empty answer", "", "stop"],
      ["a very long answer", `$29 ${"x".repeat(500)}`, "stop"],
      ["an answer without the new price", "The price dropped to $290.", "stop"],
      ["a cut-off answer", "Price dropped to $29", "length"],
      ["a refused answer", "$29", "content_filter"],
    ])("%s is tried three times and then marked as failed", async (_name, content, finishReason) => {
      await addChange();
      answerWith(content, finishReason);
      await run(single);
      expect(await allChanges()).toMatchObject([{ summaryStatus: "failed", summary: null, attempts: 3 }]);
      expect(llm.requests).toHaveLength(3);
      expect(await callsToday()).toBe(3);
    });

    test("earlier prices are sent when a price returns", async () => {
      const { competitorId } = await addChange({ fields: [price("$39/mo", "$29/mo")], summaryStatus: "failed" });
      await addChange({ fields: [price("$29/mo", "$39/mo")] }, competitorId);
      await run(single);
      expect(lastUserMessage(llm.requests[0]?.body ?? "")).toContain("Earlier prices: $39/mo, $29/mo");
    });
  });

  describe("failures of the LLM", () => {
    test.each([
      ["a server error", 500],
      ["a wrong key", 401],
      ["a wrong model name", 404],
      ["its own limit", 429],
    ])("%s pauses all calls after one request and loses nothing", async (_name, status) => {
      await addChange();
      await addChange();
      llm.handle((_request, response) => {
        sendJson(response, status, { error: { message: "stub" } });
      });
      await run();
      expect(llm.requests).toHaveLength(1);
      expect((await allChanges()).map((change) => change.summaryStatus)).toEqual(["pending", "pending"]);
      expect((await state())?.blockedUntil?.getTime()).toBeGreaterThan(Date.now() + 50_000);
      expect(await callsToday()).toBe(1);
    });

    test("no connection and a timeout pause all calls", async () => {
      await addChange();
      llm.handle(() => undefined);
      await run();
      expect(await state()).toMatchObject({ failuresInARow: 1, callToken: null });
      await database.db.update(llmState).set({ blockedUntil: null });
      llm.handle((_request, response) => response.destroy());
      await run();
      expect(await state()).toMatchObject({ failuresInARow: 2, callToken: null });
    });

    test("the pause grows to 10 minutes and ends with a success", async () => {
      await addChange();
      let now = new Date();
      const pauses: number[] = [];
      for (let count = 0; count < 5; count += 1) {
        await callWith({ kind: "unavailable", error: "down" }, now);
        const until = (await state())?.blockedUntil ?? now;
        pauses.push((until.getTime() - now.getTime()) / minutes(1));
        now = until;
      }
      expect(pauses).toEqual([1, 2, 5, 10, 10]);
      expect(await callWith("answers", now)).toHaveLength(1);
      expect(await state()).toMatchObject({ blockedUntil: null, failuresInARow: 0, lastError: null });
    });

    test("one change that always times out does not hold back the others", async () => {
      const bad = await addChange({ priority: 1 });
      const start = Date.now();
      const slow: LlmResult = { kind: "unclear", error: "timeout" };
      expect(await callWith(slow, new Date(start))).toEqual([bad.id]);

      const good = await addChange({ priority: 4, fields: [tagline("New")] });
      expect(await callWith("answers", new Date(start + minutes(1)))).toEqual([good.id]);
      // The LLM works, so the next failures are the fault of the change itself.
      for (let time = 2; time < 60; time += 1) await callWith(slow, new Date(start + minutes(time)));
      const [first, second] = await allChanges();
      expect(second?.summaryStatus).toBe("done");
      expect(first?.summaryStatus).toBe("pending");
      expect(first?.attempts).toBe(2);
    });
  });

  describe("groups", () => {
    const answerGroup = (change: (entry: Record<string, string>, index: number) => Record<string, string> | null) => {
      llm.handle((request, response) => {
        const entries = JSON.parse(lastUserMessage(request.body)) as { changeId: string; competitorId: string }[];
        const summaries = entries
          .map(({ changeId, competitorId }, index) =>
            change({ changeId, competitorId, summary: `Now $29, number ${index}.` }, index),
          )
          .filter((entry) => entry !== null);
        sendJson(response, 200, completion(JSON.stringify({ summaries })));
      });
    };

    test("all waiting changes share calls of at most 20", async () => {
      for (let count = 0; count < 25; count += 1) await addChange();
      answerGroup((entry) => entry);
      await run();
      expect((await allChanges()).every((change) => change.summaryStatus === "done")).toBe(true);
      expect(llm.requests).toHaveLength(2);
      expect((JSON.parse(llm.requests[0]?.body ?? "") as ChatRequest).response_format).toBeDefined();
    });

    test("bad entries are sent alone later, and valid ones are saved", async () => {
      for (let count = 0; count < 5; count += 1) await addChange();
      answerGroup((entry, index) => {
        if (index === 1) return null;
        if (index === 2) return { ...entry, competitorId: "someone-else" };
        if (index === 3) return { ...entry, summary: "The price changed." };
        return entry;
      });
      const call = await startCall(database.db, rules, new Date());
      if (!call) throw new Error("No call was started");
      const describeChanges = createLlmClient({
        baseUrl: `${llm.url}/v1`,
        model: "stub",
        apiKey: "stub",
        timeoutMs: 500,
      });
      await finishCall(database.db, call, await describeChanges(call.changes), new Date());
      expect((await allChanges()).map((change) => [change.summaryStatus, change.sendAlone])).toEqual([
        ["done", false],
        ["pending", true],
        ["pending", true],
        ["pending", true],
        ["done", false],
      ]);
      expect((await startCall(database.db, rules, new Date()))?.changes).toHaveLength(1);
    });

    test("an answer in the wrong form counts for the whole group", async () => {
      await addChange();
      await addChange();
      llm.handle((request, response) => {
        const isGroup = lastUserMessage(request.body).startsWith("[");
        sendJson(response, 200, completion(isGroup ? "Sorry, no JSON." : "Now $29."));
      });
      await run();
      expect(await allChanges()).toMatchObject([
        { summaryStatus: "done", attempts: 2 },
        { summaryStatus: "done", attempts: 2 },
      ]);
      expect(llm.requests).toHaveLength(3);
    });
  });

  describe("rules for starting a call", () => {
    test("the cap holds with parallel workers", async () => {
      for (let count = 0; count < 10; count += 1) await addChange();
      await Promise.all(Array.from({ length: 8 }, () => run({ dailyCap: 3, groupSize: 1 })));
      await run({ dailyCap: 3, groupSize: 1 });
      expect(llm.requests).toHaveLength(3);
      expect(await callsToday()).toBe(3);
    });

    test("only one call runs at a time, also when many workers try", async () => {
      for (let count = 0; count < 5; count += 1) await addChange();
      const started = await Promise.all(
        Array.from({ length: 8 }, () => startCall(database.db, { ...rules, groupSize: 1 }, new Date())),
      );
      expect(started.filter((call) => call !== null)).toHaveLength(1);
    });

    test("the next UTC day has its own cap", async () => {
      await addChange();
      await addChange();
      const oneCall = { ...rules, dailyCap: 1, groupSize: 1 };
      const evening = new Date("2026-12-23T23:59:00Z");
      const morning = new Date("2026-12-24T00:01:00Z");
      await database.db.update(changes).set({ detectedAt: evening });
      const call = await startCall(database.db, oneCall, evening);
      if (!call) throw new Error("No call was started");
      await finishCall(database.db, call, { kind: "unusable", error: "" }, evening);
      expect(await startCall(database.db, oneCall, evening)).toBeNull();
      expect(await startCall(database.db, oneCall, morning)).not.toBeNull();
    });

    test("calls keep their distance", async () => {
      await addChange();
      await addChange();
      const spaced = { ...rules, minSecondsBetweenCalls: 45, groupSize: 1 };
      const start = Date.now();
      const call = await startCall(database.db, spaced, new Date(start));
      if (!call) throw new Error("No call was started");
      await finishCall(database.db, call, { kind: "unusable", error: "" }, new Date(start + 1000));
      expect(await startCall(database.db, spaced, new Date(start + 44_000))).toBeNull();
      expect(await startCall(database.db, spaced, new Date(start + 45_000))).not.toBeNull();
    });

    test("a call without an answer expires, stays counted, and its late answer is ignored", async () => {
      await addChange();
      const start = Date.now();
      const lost = await startCall(database.db, rules, new Date(start));
      expect(await startCall(database.db, rules, new Date(start + 1000))).toBeNull();
      const again = await startCall(database.db, rules, new Date(start + 60_000));
      expect(again?.changes).toEqual(lost?.changes);
      expect(await callsToday()).toBe(2);
      if (!lost) throw new Error("No call was started");
      const texts = new Map(lost.changes.map((change) => [change.changeId, "Late"]));
      expect(await finishCall(database.db, lost, { kind: "answered", texts, model: "m" }, new Date())).toBe(false);
      expect(await allChanges()).toMatchObject([{ summaryStatus: "pending" }]);
    });

    test("a change is skipped after 48 hours, even during a pause", async () => {
      await addChange({ detectedAt: new Date(Date.now() - minutes(49 * 60)) });
      await database.db.update(llmState).set({ blockedUntil: new Date(Date.now() + minutes(5)) });
      await run();
      expect(await allChanges()).toMatchObject([{ summaryStatus: "skipped" }]);
      expect(llm.requests).toEqual([]);
    });

    test("a change that is cancelled during the call stays cancelled", async () => {
      await addChange();
      const call = await startCall(database.db, rules, new Date());
      await database.db.update(changes).set({ summaryStatus: "cancelled" });
      if (!call) throw new Error("No call was started");
      const texts = new Map(call.changes.map((change) => [change.changeId, "Text"]));
      await finishCall(database.db, call, { kind: "answered", texts, model: "m" }, new Date());
      expect(await allChanges()).toMatchObject([{ summaryStatus: "cancelled", summary: null }]);
    });

    test("the most important change goes first, then the oldest", async () => {
      const at = (ago: number) => new Date(Date.now() - minutes(ago));
      const other = await addChange({ priority: 4, detectedAt: at(9) });
      const newPrice = await addChange({ priority: 1, detectedAt: at(1) });
      const oldPrice = await addChange({ priority: 1, detectedAt: at(2) });
      const call = await startCall(database.db, rules, new Date());
      expect(call?.changes.map((change) => Number(change.changeId))).toEqual([oldPrice.id, newPrice.id, other.id]);
    });
  });

  test("a long text is cut around the first difference", () => {
    const start = "a".repeat(5000);
    const { before, after } = shorten({
      field: "description",
      old: `${start}OLD${"b".repeat(5000)}`,
      new: `${start}NEW${"b".repeat(5000)}`,
      reported: true,
    });
    expect(before).toContain("OLD");
    expect(after).toContain("NEW");
    expect(after.length).toBeLessThan(1100);
  });
});
