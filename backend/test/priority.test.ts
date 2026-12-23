import { expect, test } from "vitest";
import type { FieldChange } from "../src/listing/compare.js";
import { summaryPriority } from "../src/summaries/priority.js";

const change = (field: FieldChange["field"], from: string, to: string, reported = true): FieldChange => ({
  field,
  old: from,
  new: to,
  reported,
});

test("price, manual check, number in the text, then everything else", () => {
  const text = change("tagline", "For small teams", "For all teams");
  const number = change("tagline", "For teams of 10", "For teams of 50");
  const price = change("price", "$39/mo", "$29/mo");
  expect(summaryPriority([text, price], "scheduled")).toBe(1);
  expect(summaryPriority([price], "manual")).toBe(1);
  expect(summaryPriority([text], "manual")).toBe(2);
  expect(summaryPriority([number], "scheduled")).toBe(3);
  expect(summaryPriority([change("description", "20% off", "40% off")], "retry")).toBe(3);
  expect(summaryPriority([text], "scheduled")).toBe(4);
  expect(summaryPriority([text, { ...number, reported: false }], "scheduled")).toBe(4);
});
