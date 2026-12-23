import { z } from "zod";
import { storableText } from "../text.js";
import { missingFields } from "./compare.js";
import { LISTING_FIELDS, type Listing, type ListingField } from "./fields.js";

export type PollErrorCode = "timeout" | "connection" | "http_status" | "invalid_body" | "no_usable_fields" | "not_saved";

export type SourceResult =
  | { kind: "listing"; listing: Listing; missing: ListingField[]; httpStatus: number }
  | { kind: "not_found"; httpStatus: number }
  | { kind: "rate_limited"; retryAfterMs: number }
  | { kind: "failed"; errorCode: PollErrorCode; httpStatus: number | null };

const DEFAULT_RETRY_AFTER_MS = 5000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

/** A field that is not text counts as not received. All other fields of the source are ignored. */
const textOrNull = z.string().nullable().catch(null);
const ListingBody = z.object({
  title: textOrNull,
  tagline: textOrNull,
  price: textOrNull,
  description: textOrNull,
});

export type FetchListing = (externalId: string) => Promise<SourceResult>;

export function createSourceClient(settings: { baseUrl: string; timeoutMs: number }): FetchListing {
  return async (externalId) => {
    let response: Response;
    let body: string;
    try {
      response = await fetch(`${settings.baseUrl}/listings/${encodeURIComponent(externalId)}`, {
        headers: { accept: "application/json" },
        redirect: "manual",
        // The signal also covers reading the body.
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
      body = await response.text();
    } catch (error) {
      const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
      return { kind: "failed", errorCode: isTimeout ? "timeout" : "connection", httpStatus: null };
    }

    const httpStatus = response.status;
    if (httpStatus === 429) {
      return { kind: "rate_limited", retryAfterMs: parseRetryAfter(response.headers.get("retry-after")) };
    }
    if (httpStatus === 404) return { kind: "not_found", httpStatus };
    if (httpStatus !== 200) return { kind: "failed", errorCode: "http_status", httpStatus };

    const listing = parseListing(body);
    if (!listing) return { kind: "failed", errorCode: "invalid_body", httpStatus };
    const missing = missingFields(listing);
    if (missing.length === LISTING_FIELDS.length) {
      return { kind: "failed", errorCode: "no_usable_fields", httpStatus };
    }
    return { kind: "listing", listing, missing, httpStatus };
  };
}

function parseListing(body: string): Listing | null {
  try {
    const result = ListingBody.safeParse(JSON.parse(body));
    if (!result.success) return null;
    const strip = (value: string | null) => (value === null ? null : storableText(value));
    const { title, tagline, price, description } = result.data;
    return {
      title: strip(title),
      tagline: strip(tagline),
      price: strip(price),
      description: strip(description),
    };
  } catch {
    return null;
  }
}

/** Accepts seconds or an HTTP date. An unusable or very long value falls back to a short pause. */
export function parseRetryAfter(header: string | null, now = Date.now()): number {
  if (header === null || header.trim() === "") return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(delay) || delay < 0 || delay > MAX_RETRY_AFTER_MS) return DEFAULT_RETRY_AFTER_MS;
  return Math.max(delay, 1);
}
