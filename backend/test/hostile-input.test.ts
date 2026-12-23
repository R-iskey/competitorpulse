import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createServer } from "../src/api/server.js";
import { formatPrice, parsePrice } from "../src/listing/price.js";
import { validSummary } from "../src/summaries/llm-client.js";
import { createTestDatabase, type TestDatabase } from "./helpers/database.js";

describe("input that a database or a parser cannot take", () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  beforeAll(async () => {
    database = await createTestDatabase();
    app = await createServer({
      db: database.db,
      announce: () => Promise.resolve(),
      dailyCap: 10,
      status: { intervalSeconds: 900, requestsPerSecond: 4.5, readRate: () => Promise.resolve(null) },
    });
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });

  test("the NUL character in an id or search is the fault of the client", async () => {
    expect((await app.inject("/api/competitors/%00/snapshots")).statusCode).toBe(404);
    expect((await app.inject("/api/competitors?q=%00")).statusCode).toBe(400);
    const check = await app.inject({ method: "POST", url: "/api/checks", payload: { ids: ["\u0000"] } });
    expect(check.json()).toEqual({ accepted: [], notTracked: ["\u0000"] });
  });

  test("DELETE works for clients that always send a JSON content type", async () => {
    await app.inject({ method: "POST", url: "/api/competitors", payload: { id: "typed" } });
    const headers = { "content-type": "application/json" };
    const removed = await app.inject({ method: "DELETE", url: "/api/competitors/typed", headers });
    expect(removed.statusCode).toBe(204);
    const empty = await app.inject({ method: "POST", url: "/api/competitors", headers });
    expect(empty.statusCode).toBe(400);
  });

  test("a summary is stored without characters that PostgreSQL rejects", () => {
    const change = { changeId: "1", competitorId: "a", kind: "updated" as const, fields: [], earlierPrices: [] };
    expect(validSummary(change, "Now\u0000 cheaper \ud83d")).toBe("Now cheaper \ufffd");
  });

  test.each(["USDT", "¥", "₹", "R$", "kr"])("every form of a price in %s is the same price", (currency) => {
    const forms = [`${currency} 29/mo`, `${currency} 29 / month`, `${currency} 29 per month`, `${currency} 29.00/mo`];
    expect(new Set(forms.map((form) => formatPrice(parsePrice(form)))).size).toBe(1);
  });
});
