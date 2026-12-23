import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DatabaseConnection {
  db: Database;
  close: () => Promise<void>;
}

const QUERY_TIMEOUT_MS = 15_000;

export function connectDatabase(url: string, onError: (error: Error) => void): DatabaseConnection {
  const pool = new pg.Pool({
    connectionString: url,
    max: 20,
    connectionTimeoutMillis: 5000,
    // A connection that is lost without a word must not block a worker forever.
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    keepAlive: true,
  });
  // Without these listeners, a lost connection would stop the process. The pool only reports idle ones.
  pool.on("error", onError);
  pool.on("connect", (client) => client.on("error", onError));
  return { db: drizzle(pool, { schema, casing: "snake_case" }), close: () => pool.end() };
}
