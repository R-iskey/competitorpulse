import { and, count, eq, isNotNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { LlmModel } from "../config.js";
import type { Database } from "../db/client.js";
import { changes, FEEDBACK, llmCalls } from "../db/schema.js";
import { findTracked } from "./competitors.js";
import { ApiError } from "./errors.js";

export type ModelPrice = Pick<LlmModel, "model" | "inputPrice" | "outputPrice">;

export interface ModelStatsView {
  model: string;
  calls: number;
  /** The model did not answer at all: an outage, a timeout or a server error. */
  failedCalls: number;
  /** Changes in calls that the model answered. */
  changes: number;
  validTexts: number;
  medianDurationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  /** Null when no price is configured. */
  costUsd: number | null;
  good: number;
  bad: number;
}

const FeedbackBody = z.object({ feedback: z.enum(FEEDBACK).nullable() });

export function modelRoutes(app: FastifyInstance, db: Database, prices: readonly ModelPrice[]): void {
  app.get("/api/models", async (): Promise<ModelStatsView[]> => {
    const isAnswer = sql`${llmCalls.result} in ('answered', 'unusable')`;
    const number = (expression: ReturnType<typeof sql>) => sql<number>`${expression}`.mapWith(Number);
    const calls = await db
      .select({
        model: llmCalls.model,
        calls: count(),
        failedCalls: number(sql`count(*) filter (where not ${isAnswer})`),
        changes: number(sql`coalesce(sum(${llmCalls.changes}) filter (where ${isAnswer}), 0)`),
        validTexts: number(sql`coalesce(sum(${llmCalls.validTexts}), 0)`),
        medianDurationMs: sql<number | null>`percentile_cont(0.5) within group (order by ${llmCalls.durationMs}) filter (where ${isAnswer})`,
        inputTokens: number(sql`coalesce(sum(${llmCalls.inputTokens}), 0)`),
        outputTokens: number(sql`coalesce(sum(${llmCalls.outputTokens}), 0)`),
      })
      .from(llmCalls)
      .groupBy(llmCalls.model)
      .orderBy(llmCalls.model);
    const ratings = await db
      .select({ model: changes.model, feedback: changes.feedback, count: count() })
      .from(changes)
      .where(isNotNull(changes.feedback))
      .groupBy(changes.model, changes.feedback);
    const rated = (model: string, feedback: string) =>
      ratings.find((row) => row.model === model && row.feedback === feedback)?.count ?? 0;

    return calls.map((row) => ({
      ...row,
      costUsd: cost(row, prices.find((price) => price.model === row.model)),
      good: rated(row.model, "good"),
      bad: rated(row.model, "bad"),
    }));
  });

  app.put<{ Params: { id: string; snapshotId: string } }>(
    "/api/competitors/:id/snapshots/:snapshotId/feedback",
    async (request, reply) => {
      const body = FeedbackBody.safeParse(request.body);
      const pollId = z.coerce.number().int().positive().safeParse(request.params.snapshotId);
      if (!body.success || !pollId.success) {
        throw new ApiError(400, "invalid_request", 'The feedback must be "good", "bad" or null.');
      }
      const competitor = await findTracked(db, request.params.id);
      const [rated] = await db
        .update(changes)
        .set({ feedback: body.data.feedback })
        // Fixed texts have no model, so there is nothing to rate.
        .where(
          and(
            eq(changes.pollId, pollId.data),
            eq(changes.competitorId, competitor.id),
            isNotNull(changes.model),
          ),
        )
        .returning({ id: changes.id });
      if (!rated) throw new ApiError(404, "invalid_request", "This snapshot has no summary to rate.");
      return reply.code(204).send();
    },
  );
}

function cost(tokens: { inputTokens: number; outputTokens: number }, price: ModelPrice | undefined): number | null {
  if (price?.inputPrice === undefined || price.outputPrice === undefined) return null;
  return (tokens.inputTokens * price.inputPrice + tokens.outputTokens * price.outputPrice) / 1_000_000;
}
