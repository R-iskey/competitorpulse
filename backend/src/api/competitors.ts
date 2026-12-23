import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { changes, competitors } from "../db/schema.js";
import { ApiError } from "./errors.js";
import { presentCompetitor } from "./present.js";

const MAX_ID_LENGTH = 200;

/** Tells the worker about an urgent poll. PostgreSQL already has it, so a failure here loses nothing. */
export type AnnouncePolls = (competitorIds: number[], isManual: boolean) => Promise<void>;

const ListQuery = z.object({
  q: z
    .string()
    .trim()
    .regex(/^\P{Cc}*$/u)
    .optional(),
  limit: z.coerce.number().int().min(1).optional(),
});

const AddBody = z.object({ id: z.string() });

/** Returns the id as it is stored, or null when it cannot be used. */
export function parseExternalId(value: string): string | null {
  const id = value.trim();
  if (id.length === 0 || id.length > MAX_ID_LENGTH) return null;
  // These two would change the path of the request to the source.
  if (id === "." || id === "..") return null;
  if (/\p{Cc}/u.test(id) || !id.isWellFormed()) return null;
  // Names such as "constructor" crash the provided source.
  if (id in {}) return null;
  return id;
}

export async function findTracked(db: Database, externalId: string): Promise<typeof competitors.$inferSelect> {
  const id = parseExternalId(externalId);
  const [row] = id
    ? await db
        .select()
        .from(competitors)
        .where(and(eq(competitors.externalId, id), isNull(competitors.removedAt)))
    : [];
  if (!row) throw new ApiError(404, "not_tracked", "This competitor is not tracked.");
  return row;
}

export function competitorRoutes(app: FastifyInstance, db: Database, announce: AnnouncePolls): void {
  app.get("/api/competitors", async (request) => {
    const query = ListQuery.safeParse(request.query);
    if (!query.success) {
      throw new ApiError(400, "invalid_query", "Use a positive whole number as the limit and plain text as the search.");
    }
    const { q, limit } = query.data;
    const rows = db
      .select({ competitor: competitors, lastChange: { kind: changes.kind, fields: changes.fields } })
      .from(competitors)
      // Both times are written together, so this finds the last change without sorting.
      .leftJoin(
        changes,
        and(eq(changes.competitorId, competitors.id), eq(changes.detectedAt, competitors.lastChangedAt)),
      )
      .where(
        and(
          isNull(competitors.removedAt),
          q ? sql`position(lower(${q}) in lower(${competitors.externalId})) > 0` : undefined,
        ),
      )
      .orderBy(sql`${competitors.lastChangedAt} desc nulls last`, asc(competitors.externalId))
      .$dynamic();
    const now = new Date();
    return (await (limit ? rows.limit(limit) : rows)).map((row) =>
      presentCompetitor(row.competitor, now, row.lastChange),
    );
  });

  app.post("/api/competitors", async (request, reply) => {
    const body = AddBody.safeParse(request.body);
    const externalId = body.success ? parseExternalId(body.data.id) : null;
    if (externalId === null) {
      const rule = `This id cannot be used. Enter 1 to ${MAX_ID_LENGTH} characters, for example acme-crm.`;
      throw new ApiError(400, "invalid_id", rule);
    }
    const { row, isNew } = await track(db, externalId);
    if (isNew) await announce([row.id], false);
    return reply.code(isNew ? 201 : 200).send(presentCompetitor(row, new Date()));
  });

  app.delete<{ Params: { id: string } }>("/api/competitors/:id", async (request, reply) => {
    await untrack(db, request.params.id);
    return reply.code(204).send();
  });
}

async function track(db: Database, externalId: string) {
  const now = new Date();
  const fresh = {
    createdAt: now,
    removedAt: null,
    nextPollAt: now,
    nextPollReason: "first",
    attemptToken: null,
    attemptExpiresAt: null,
    presence: "unknown",
    baselinePrice: null,
    baselineTitle: null,
    baselineTagline: null,
    baselineDescription: null,
    lastPolledAt: null,
    lastListingAt: null,
    lastChangedAt: null,
    lastOutcome: null,
    lastMissingFields: null,
  } as const;
  // Adding a removed competitor starts fresh, but keeps its history.
  const [added] = await db
    .insert(competitors)
    .values({ externalId, ...fresh })
    .onConflictDoUpdate({
      target: competitors.externalId,
      set: fresh,
      setWhere: sql`${competitors.removedAt} is not null`,
    })
    .returning();
  if (added) return { row: added, isNew: true };
  return { row: await findTracked(db, externalId), isNew: false };
}

async function untrack(db: Database, externalId: string): Promise<void> {
  const { id } = await findTracked(db, externalId);
  await db.transaction(async (tx) => {
    // Without its token, a poll that is running now cannot save its result.
    await tx
      .update(competitors)
      .set({ removedAt: new Date(), attemptToken: null, attemptExpiresAt: null })
      .where(eq(competitors.id, id));
    const isWaiting = and(eq(changes.competitorId, id), eq(changes.summaryStatus, "pending"));
    await tx.select({ id: changes.id }).from(changes).where(isWaiting).orderBy(changes.id).for("update");
    await tx.update(changes).set({ summaryStatus: "cancelled" }).where(isWaiting);
  });
}
