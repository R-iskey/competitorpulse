import { randomUUID } from "node:crypto";
import type { ConnectionOptions } from "bullmq";

const url = new URL(process.env["TEST_REDIS_URL"] ?? "redis://127.0.0.1:56379");

export function testRedis(db = 0): ConnectionOptions {
  return { host: url.hostname, port: Number(url.port), db, maxRetriesPerRequest: null };
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
