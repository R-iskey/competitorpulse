import type { Competitor } from "./api";

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} sec`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

export function formatAge(iso: string): string {
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  return seconds < 5 ? "just now" : `${formatDuration(seconds)} ago`;
}

const FIELD_NAMES = { price: "Price", title: "Name", tagline: "Tagline", description: "Description" } as const;

export function fieldName(field: keyof typeof FIELD_NAMES): string {
  return FIELD_NAMES[field];
}

/** The text fields that changed, for example "New tagline and description". */
export function describeTextChanges(change: NonNullable<Competitor["lastChange"]>): string {
  const names = change.fields.filter(({ field }) => field !== "price").map(({ field }) => fieldName(field).toLowerCase());
  return names.length === 0 ? "" : `New ${new Intl.ListFormat("en").format(names)}`;
}
