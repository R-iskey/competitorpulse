/** In the order in which changes are stored and shown to the LLM. The price is always first. */
export const LISTING_FIELDS = ["price", "title", "tagline", "description"] as const;

export type ListingField = (typeof LISTING_FIELDS)[number];

/** Values as received from the source. A field that was not received is null. */
export type Listing = Record<ListingField, string | null>;

export const EMPTY_LISTING: Listing = { price: null, title: null, tagline: null, description: null };
