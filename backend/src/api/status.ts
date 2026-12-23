import { count, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import { changes, competitors, llmState, llmUsage } from "../db/schema.js";
import type { RateView } from "../polling/rate.js";
import { countedCalls, utcDay } from "../summaries/claim.js";

export interface StatusSettings {
  intervalSeconds: number;
  requestsPerSecond: number;
  dailyCap: number;
  hasDevTools: boolean;
  hasMockLlm: boolean;
  /** Null when Redis does not answer. */
  readRate: () => Promise<RateView | null>;
}

export interface StatusView {
  tracked: number;
  /** The oldest last check among competitors that were found at least once. */
  oldestCheckAt: string | null;
  intervalSeconds: number;
  currentRequestsPerSecond: number | null;
  pausedUntil: string | null;
  estimatedCycleSeconds: number;
  llm: { callsToday: number; dailyCap: number; waitingChanges: number; unavailableUntil: string | null };
  devTools: boolean;
  /** Whether the simulator can control the LLM. */
  mockLlm: boolean;
}

export function statusRoutes(app: FastifyInstance, db: Database, settings: StatusSettings): void {
  app.get("/api/status", async (): Promise<StatusView> => {
    const now = new Date();
    const [[coverage], [state], [usage], [waiting], rate] = await Promise.all([
      db
        .select({
          tracked: count(),
          // A calculated value arrives as text, not as a Date.
          oldestCheckAt: sql<string | null>`min(${competitors.lastPolledAt}) filter (where ${competitors.presence} <> 'unknown')`,
        })
        .from(competitors)
        .where(isNull(competitors.removedAt)),
      db.select().from(llmState),
      db.select().from(llmUsage).where(eq(llmUsage.day, utcDay(now))),
      db.select({ changes: count() }).from(changes).where(eq(changes.summaryStatus, "pending")),
      settings.readRate(),
    ]);
    const tracked = coverage?.tracked ?? 0;
    const requestsPerSecond = rate?.requestsPerSecond ?? settings.requestsPerSecond;
    const blockedUntil = state?.blockedUntil ?? null;
    return {
      tracked,
      oldestCheckAt: coverage?.oldestCheckAt ? new Date(coverage.oldestCheckAt).toISOString() : null,
      intervalSeconds: settings.intervalSeconds,
      currentRequestsPerSecond: rate?.requestsPerSecond ?? null,
      pausedUntil: rate?.pausedUntil?.toISOString() ?? null,
      estimatedCycleSeconds: Math.max(settings.intervalSeconds, Math.ceil(tracked / requestsPerSecond)),
      llm: {
        callsToday: countedCalls(usage),
        dailyCap: settings.dailyCap,
        waitingChanges: waiting?.changes ?? 0,
        unavailableUntil: blockedUntil && blockedUntil > now ? blockedUntil.toISOString() : null,
      },
      devTools: settings.hasDevTools,
      mockLlm: settings.hasMockLlm,
    };
  });
}
