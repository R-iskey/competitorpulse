import { cleanText } from "./clean.js";
import { EMPTY_LISTING, LISTING_FIELDS, type Listing, type ListingField } from "./fields.js";
import { formatPrice, parsePrice } from "./price.js";

export interface FieldChange {
  field: ListingField;
  old: string;
  new: string;
  /** False when the same switch was already reported recently, as in an A/B test. */
  reported: boolean;
}

export type Switch = Pick<FieldChange, "field" | "old" | "new">;

/** A product name rarely alternates, and a price always matters, so only these two can repeat. */
const FIELDS_THAT_MAY_ALTERNATE: ReadonlySet<ListingField> = new Set(["tagline", "description"]);

/** The form in which values are compared, stored in changes, and shown to the user. */
export function normalizeField(field: ListingField, raw: string | null): string | null {
  if (raw === null) return null;
  const text = field === "price" ? formatPrice(parsePrice(raw)) : cleanText(raw);
  return text === "" ? null : text;
}

export function normalizeListing(listing: Listing): Listing {
  const normalized = { ...EMPTY_LISTING };
  for (const field of LISTING_FIELDS) normalized[field] = normalizeField(field, listing[field]);
  return normalized;
}

export function missingFields(listing: Listing): ListingField[] {
  return LISTING_FIELDS.filter((field) => normalizeField(field, listing[field]) === null);
}

/**
 * Compares the received fields with the last known value of each field.
 * A field that was not received, or that has no known value yet, is never a change.
 */
export function compareListing(
  baseline: Listing,
  received: Listing,
  recentlyReported: readonly Switch[],
): FieldChange[] {
  const before = normalizeListing(baseline);
  const after = normalizeListing(received);
  const changes: FieldChange[] = [];
  for (const field of LISTING_FIELDS) {
    const oldValue = before[field];
    const newValue = after[field];
    if (oldValue === null || newValue === null || oldValue === newValue) continue;
    const isRepeat =
      FIELDS_THAT_MAY_ALTERNATE.has(field) &&
      recentlyReported.some(
        (known) => known.field === field && known.old === oldValue && known.new === newValue,
      );
    changes.push({ field, old: oldValue, new: newValue, reported: !isRepeat });
  }
  return changes;
}

/** Received fields replace the known values. Missing fields keep them. */
export function mergeBaseline(baseline: Listing, received: Listing): Listing {
  const merged = { ...baseline };
  for (const field of LISTING_FIELDS) {
    if (normalizeField(field, received[field]) !== null) merged[field] = received[field];
  }
  return merged;
}
