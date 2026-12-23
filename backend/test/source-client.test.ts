import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createSourceClient, parseRetryAfter, type FetchListing } from "../src/listing/source-client.js";
import { sendJson, startStubServer, type StubServer } from "./helpers/stub-server.js";

const listing = { title: "Acme CRM", tagline: "Simple CRM", price: "$39/mo", description: "Track leads." };

describe("source client", () => {
  let server: StubServer;
  let fetchListing: FetchListing;
  const answer = (handler: (response: ServerResponse) => void) => {
    server.handle((_request, response) => {
      handler(response);
    });
  };

  beforeEach(async () => {
    server = await startStubServer((_request, response) => {
      sendJson(response, 200, { ...listing, promoBanner: "Sale", viewerCount: 3 });
    });
    fetchListing = createSourceClient({ baseUrl: server.url, timeoutMs: 300 });
  });
  afterEach(() => server.close());

  test("returns only the listing fields", async () => {
    await expect(fetchListing("acme-crm")).resolves.toEqual({
      kind: "listing",
      listing,
      missing: [],
      httpStatus: 200,
    });
  });

  test("encodes the id", async () => {
    await fetchListing("a/b?c #ü%zz");
    expect(server.requests[0]?.path).toBe("/listings/a%2Fb%3Fc%20%23%C3%BC%25zz");
  });

  test("names the missing fields", async () => {
    answer((response) => {
      sendJson(response, 200, { title: "Acme CRM", price: 39, description: "" });
    });
    await expect(fetchListing("acme-crm")).resolves.toMatchObject({
      kind: "listing",
      missing: ["price", "tagline", "description"],
    });
  });

  test.each([
    ["no usable field", 200, "{}", "no_usable_fields"],
    ["an HTML page", 200, "<html></html>", "invalid_body"],
    ["a JSON list", 200, "[]", "invalid_body"],
    ["a server error", 502, "<html></html>", "http_status"],
    ["a redirect", 302, "", "http_status"],
    ["a client error", 403, "{}", "http_status"],
  ])("%s is a failed poll", async (_name, status, body, errorCode) => {
    answer((response) => {
      response.writeHead(status, { location: "/elsewhere" });
      response.end(body);
    });
    await expect(fetchListing("acme-crm")).resolves.toEqual({ kind: "failed", errorCode, httpStatus: status });
    expect(server.requests).toHaveLength(1);
  });

  test("a 404 is not a failure", async () => {
    answer((response) => {
      sendJson(response, 404, { error: "not_found" });
    });
    await expect(fetchListing("acme-crm")).resolves.toEqual({ kind: "not_found", httpStatus: 404 });
  });

  test("a 429 returns the requested pause", async () => {
    answer((response) => {
      sendJson(response, 429, {}, { "retry-after": "7" });
    });
    await expect(fetchListing("acme-crm")).resolves.toEqual({ kind: "rate_limited", retryAfterMs: 7000 });
  });

  test("the timeout covers a silent source and a body that stops halfway", async () => {
    const timeout = { kind: "failed", errorCode: "timeout", httpStatus: null };
    answer(() => undefined);
    await expect(fetchListing("acme-crm")).resolves.toEqual(timeout);
    answer((response) => {
      response.writeHead(200);
      response.write('{"title":');
    });
    await expect(fetchListing("acme-crm")).resolves.toEqual(timeout);
  });

  test("a closed connection is a failed poll", async () => {
    answer((response) => response.destroy());
    await expect(fetchListing("acme-crm")).resolves.toMatchObject({ kind: "failed", errorCode: "connection" });
  });
});

describe("Retry-After", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  test.each([
    ["3", 3000],
    ["1000", 1_000_000],
    ["Wed, 23 Dec 2026 12:01:00 GMT", 60_000],
    [null, 5000],
    ["", 5000],
    ["soon", 5000],
    ["-5", 5000],
    ["999999", 5000],
  ])("%j gives a pause of %i ms", (header, expected) => {
    expect(parseRetryAfter(header, now)).toBe(expected);
  });
});
