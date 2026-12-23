import type { FieldChange } from "../listing/compare.js";
import type { PollReason } from "../db/schema.js";

const PRICE = 1;
const MANUAL_CHECK = 2;
const NUMBER_IN_TEXT = 3;
const OTHER = 4;

/** The order in which changes get a summary. The lowest number goes first. */
export function summaryPriority(fields: readonly FieldChange[], reason: PollReason): number {
  const reported = fields.filter((change) => change.reported);
  if (reported.some((change) => change.field === "price")) return PRICE;
  if (reason === "manual") return MANUAL_CHECK;
  if (reported.some((change) => numbersIn(change.old) !== numbersIn(change.new))) return NUMBER_IN_TEXT;
  return OTHER;
}

function numbersIn(text: string): string {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).join(" ");
}
