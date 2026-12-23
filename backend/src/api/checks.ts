import { and, inArray, isNull, lt, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { competitors } from "../db/schema.js";
import { parseExternalId, type AnnouncePolls } from "./competitors.js";
import { ApiError } from "./errors.js";

const MAX_IDS = 50;

const CheckBody = z.object({ ids: z.array(z.string()).min(1) });

export function checkRoutes(app: FastifyInstance, db: Database, announce: AnnouncePolls): void {
  app.post("/api/checks", async (request, reply) => {
    const body = CheckBody.safeParse(request.body);
    if (!body.success) throw new ApiError(400, "invalid_request", "Select at least one competitor.");
    const ids = [...new Set(body.data.ids.map((id) => id.trim()))];
    if (ids.length > MAX_IDS) {
      throw new ApiError(400, "too_many_ids", `Select at most ${MAX_IDS} competitors at once.`);
    }

    const now = new Date();
    const validIds = ids.filter((id) => parseExternalId(id) !== null);
    const isTracked = and(inArray(competitors.externalId, validIds), isNull(competitors.removedAt));
    const tracked = await db.select({ externalId: competitors.externalId }).from(competitors).where(isTracked);
    // A poll that is running now is already the answer to the request.
    const started = await db
      .update(competitors)
      .set({ nextPollAt: now, nextPollReason: "manual" })
      .where(and(isTracked, or(isNull(competitors.attemptExpiresAt), lt(competitors.attemptExpiresAt, now))))
      .returning({ id: competitors.id });
    await announce(started.map((row) => row.id), true);

    const accepted = new Set(tracked.map((row) => row.externalId));
    return reply.code(202).send({
      accepted: ids.filter((id) => accepted.has(id)),
      notTracked: ids.filter((id) => !accepted.has(id)),
    });
  });
}
