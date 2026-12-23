import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { createChatModel } from "../src/summaries/llm-client.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

/** These tests check behaviour of LangChain that the daily cap depends on. */

const Answer = z.object({ summaries: z.array(z.object({ changeId: z.string(), summary: z.string() })) });

function sendCompletion(response: ServerResponse, content: string): void {
  sendJson(response, 200, {
    id: "stub",
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [
      { index: 0, message: { role: "assistant", content }, logprobs: null, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

describe("LangChain client", () => {
  let server: StubServer;
  const model = (timeoutMs = 2000) =>
    createChatModel({ baseUrl: `${server.url}/v1`, model: "stub", apiKey: "stub", timeoutMs });

  beforeEach(async () => {
    server = await startStubServer((_request, response) => {
      sendCompletion(response, "Price dropped.");
    });
  });
  afterEach(() => server.close());

  test("returns plain text with one request", async () => {
    const answer = await model().invoke("Describe");
    expect(answer.text).toBe("Price dropped.");
    expect(server.requests.map((request) => request.path)).toEqual(["/v1/chat/completions"]);
  });

  test.each([400, 401, 408, 409, 429, 500, 503])("a %i answer sends one request", async (status) => {
    server.handle((_request, response) => {
      sendJson(response, status, { error: { message: "stub" } }, { "retry-after": "0" });
    });
    await expect(model().invoke("Describe")).rejects.toThrow();
    await expect(
      model().withStructuredOutput(Answer, { method: "jsonSchema" }).invoke("Describe"),
    ).rejects.toThrow();
    expect(server.requests).toHaveLength(2);
  });

  test("a closed connection sends one request", async () => {
    server.handle((_request, response) => response.destroy());
    await expect(model().invoke("Describe")).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
  });

  test("the timeout is in milliseconds and sends one request", async () => {
    server.handle(() => undefined);
    const startedAt = performance.now();
    await expect(model(500).invoke("Describe")).rejects.toThrow();
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThan(400);
    expect(elapsed).toBeLessThan(1500);
    expect(server.requests).toHaveLength(1);
  });

  test("the timeout also covers an answer that stops halfway", async () => {
    server.handle((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"id":');
    });
    await expect(model(500).invoke("Describe")).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
  }, 5000);

  test("a structured answer is checked against the schema", async () => {
    const structured = model().withStructuredOutput(Answer, { method: "jsonSchema" });
    server.handle((_request, response) => {
      sendCompletion(response, '{"summaries":[{"changeId":"1","summary":"Price dropped."}]}');
    });
    await expect(structured.invoke("Describe")).resolves.toEqual({
      summaries: [{ changeId: "1", summary: "Price dropped." }],
    });
    server.handle((_request, response) => {
      sendCompletion(response, "Not JSON");
    });
    await expect(structured.invoke("Describe")).rejects.toThrow();
    expect(server.requests).toHaveLength(2);
  });
});
