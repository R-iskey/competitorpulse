import { gte } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import { llmCalls, llmState, llmUsage } from "../db/schema.js";
import { utcDay } from "../summaries/claim.js";
import { ApiError } from "./errors.js";

export interface DevSettings {
  sourceUrl: string;
  /** The mock LLM without /v1. Null with a real model, which has no control endpoints. */
  mockLlmUrl: string | null;
}

const REQUEST_TIMEOUT_MS = 3000;

/** Triggers situations that are hard to wait for. Works only with the provided source and mock LLM. */
export function devRoutes(app: FastifyInstance, db: Database, settings: DevSettings, dailyCap: number): void {
  const source = (path: string, body = {}) => control(`${settings.sourceUrl}/control/${path}`, body);
  const llm = (path: string, body = {}) => {
    if (settings.mockLlmUrl === null) {
      throw new ApiError(409, "simulator_failed", "This works only with the mock LLM. A real model is in use.");
    }
    return control(`${settings.mockLlmUrl}/control/${path}`, body);
  };
  const setCallsToday = (calls: number) =>
    db
      .insert(llmUsage)
      .values({ day: utcDay(new Date()), calls })
      .onConflictDoUpdate({ target: llmUsage.day, set: { calls } });

  const actions = new Map<string, () => Promise<unknown>>([
    ["next-version", () => source("advance")],
    ["source-fails", () => source("configure", { failNext: 5 })],
    ["incomplete", () => source("configure", { partialNext: 5 })],
    ["llm-slow", () => llm("configure", { latencyMs: 20_000 })],
    ["llm-fails", () => llm("configure", { failNext: 3 })],
    ["llm-normal", () => llm("configure", { latencyMs: 0, failNext: 0 })],
    ["cap-reached", () => setCallsToday(dailyCap)],
    [
      "restart",
      async () => {
        await source("reset");
        if (settings.mockLlmUrl !== null) await llm("reset");
        // Back to the calls that were really made, so that the daily cap stays true.
        const today = new Date(`${utcDay(new Date())}T00:00:00Z`);
        await setCallsToday(await db.$count(llmCalls, gte(llmCalls.finishedAt, today)));
        await db.update(llmState).set({ blockedUntil: null, failuresInARow: 0, lastError: null });
      },
    ],
  ]);

  app.post<{ Params: { action: string } }>("/api/dev/:action", async (request, reply) => {
    const action = actions.get(request.params.action);
    if (!action) throw new ApiError(404, "invalid_request", "The simulator does not know this action.");
    await action();
    return reply.code(204).send();
  });
}

async function control(url: string, body: object): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (!response?.ok) {
    throw new ApiError(502, "simulator_failed", "This works only with the provided source and mock LLM.");
  }
}
