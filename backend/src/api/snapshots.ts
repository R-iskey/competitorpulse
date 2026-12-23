import { and, desc, eq, lt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { changes, listingVersions, llmState, llmUsage, polls } from "../db/schema.js";
import { countedCalls, utcDay } from "../summaries/claim.js";
import { findTracked } from "./competitors.js";
import { ApiError } from "./errors.js";
import { availability, presentSnapshot, type LlmAvailability } from "./present.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

const SnapshotQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  before: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  changesOnly: z.enum(["true", "false"]).default("false"),
});

export function snapshotRoutes(app: FastifyInstance, db: Database, dailyCap: number): void {
  app.get<{ Params: { id: string } }>("/api/competitors/:id/snapshots", async (request, reply) => {
    const query = SnapshotQuery.safeParse(request.query);
    if (!query.success) {
      const rule = `Use a limit from 1 to ${MAX_LIMIT}, a snapshot id in "before", and true or false in "changesOnly".`;
      throw new ApiError(400, "invalid_query", rule);
    }
    const { limit, before, changesOnly } = query.data;
    const competitor = await findTracked(db, request.params.id);
    const rows = await db
      .select({ poll: polls, version: listingVersions, change: changes })
      .from(polls)
      .leftJoin(listingVersions, eq(listingVersions.id, polls.versionId))
      .leftJoin(changes, eq(changes.pollId, polls.id))
      .where(
        and(
          eq(polls.competitorId, competitor.id),
          before === undefined ? undefined : lt(polls.id, before),
          // The partial index is used only when the condition has exactly this form.
          changesOnly === "true" ? polls.changed.getSQL() : undefined,
        ),
      )
      .orderBy(desc(polls.id))
      .limit(limit + 1);

    const llm = await readAvailability(db, dailyCap);
    return reply
      .header("X-Has-More", String(rows.length > limit))
      .send(rows.slice(0, limit).map((row) => presentSnapshot(row.poll, row.version, row.change, llm)));
  });
}

async function readAvailability(db: Database, dailyCap: number): Promise<LlmAvailability> {
  const now = new Date();
  const [state] = await db.select().from(llmState);
  const [usage] = await db.select().from(llmUsage).where(eq(llmUsage.day, utcDay(now)));
  return availability(state, countedCalls(usage), dailyCap, now);
}
