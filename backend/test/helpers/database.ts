import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pg from "pg";
import { connectDatabase, type Database } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { competitors } from "../../src/db/schema.js";

const adminUrl = process.env["TEST_DATABASE_URL"] ?? "postgres://test:test@127.0.0.1:55432/test";

export interface TestDatabase {
  db: Database;
  url: string;
  drop: () => Promise<void>;
}

/** Every test file gets its own migrated database, so files cannot disturb each other. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  await runAsAdmin(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  await migrateDatabase(url.href);
  const { db, close } = connectDatabase(url.href, () => undefined);
  return {
    db,
    url: url.href,
    drop: async () => {
      await close();
      await runAsAdmin(`drop database ${name} with (force)`);
    },
  };
}

async function runAsAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query(statement);
  await client.end();
}

export type Competitor = typeof competitors.$inferSelect;

export async function addCompetitor(
  db: Database,
  externalId: string,
  values: Partial<typeof competitors.$inferInsert> = {},
): Promise<Competitor> {
  const past = new Date(Date.now() - 1000);
  const [row] = await db
    .insert(competitors)
    .values({ externalId, createdAt: past, nextPollAt: past, nextPollReason: "first", ...values })
    .returning();
  if (!row) throw new Error("The competitor was not inserted");
  return row;
}

export async function getCompetitor(db: Database, id: number): Promise<Competitor> {
  const [row] = await db.select().from(competitors).where(eq(competitors.id, id));
  if (!row) throw new Error("The competitor was not found");
  return row;
}
