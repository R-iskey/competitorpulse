import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DatabaseConnection {
  db: Database;
  close: () => Promise<void>;
}

export function connectDatabase(url: string, onError: (error: Error) => void): DatabaseConnection {
  const pool = new pg.Pool({ connectionString: url, max: 20, connectionTimeoutMillis: 5000 });
  // Without a listener, a lost idle connection would stop the process.
  pool.on("error", onError);
  return { db: drizzle(pool, { schema, casing: "snake_case" }), close: () => pool.end() };
}
