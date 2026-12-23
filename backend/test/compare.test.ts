import { describe, expect, test } from "vitest";
import { cleanText } from "../src/listing/clean.js";
import { compareListing, mergeBaseline, type FieldChange } from "../src/listing/compare.js";
import { EMPTY_LISTING, type Listing } from "../src/listing/fields.js";

const acme: Listing = {
  title: "Acme CRM",
  tagline: "Simple CRM for small teams",
  price: "$39/mo",
  description: "Track leads & deals in one place.",
};

/** Polls a sequence of listings the way the worker does. */
function pollAll(versions: Listing[]): FieldChange[][] {
  let baseline = EMPTY_LISTING;
  const reported: FieldChange[] = [];
  return versions.map((version) => {
    const changes = compareListing(baseline, version, reported);
    reported.push(...changes.filter((change) => change.reported));
    baseline = mergeBaseline(baseline, version);
    return changes;
  });
}

describe("clean text", () => {
  test("removes every format variant of the source", () => {
    const text = "Track leads & deals in one place.";
    const variants = [
      `  ${text} `,
      text.replaceAll(" ", "  "),
      text.replace("&", "&amp;"),
      text.replace(" ", "&nbsp;"),
      `${text}\n`,
      text.replace("&", "&amp;amp;"),
    ];
    expect(variants.map(cleanText)).toEqual(variants.map(() => text));
  });
});

describe("compare listings", () => {
  test("the first listing is not a change", () => {
    expect(compareListing(EMPTY_LISTING, acme, [])).toEqual([]);
  });

  test("formatting is not a change", () => {
    const sameListing: Listing = {
      title: " Acme&nbsp;CRM",
      tagline: "Simple  CRM for small teams\n",
      price: "USD 39 per month",
      description: "Track leads &amp; deals in one place.",
    };
    expect(compareListing(acme, sameListing, [])).toEqual([]);
  });

  test("reports cleaned values, with the price first", () => {
    const changes = compareListing(
      acme,
      { ...acme, tagline: "The CRM  small teams love", price: "$29.00/mo" },
      [],
    );
    expect(changes).toEqual([
      { field: "price", old: "$39/mo", new: "$29/mo", reported: true },
      { field: "tagline", old: "Simple CRM for small teams", new: "The CRM small teams love", reported: true },
    ]);
  });

  test.each([null, "", "  ", "&nbsp;"])("a field received as %j is not a change", (value) => {
    const incomplete = { ...acme, description: value };
    expect(compareListing(acme, incomplete, [])).toEqual([]);
    expect(mergeBaseline(acme, incomplete)).toEqual(acme);
  });

  test("an incomplete listing still reports the fields that arrived", () => {
    const changes = compareListing(acme, { ...acme, description: null, price: "$29/mo" }, []);
    expect(changes.map((change) => change.field)).toEqual(["price"]);
  });

  test("an alternating tagline is reported once in each direction", () => {
    const base = { ...acme, title: "North Analytics" };
    const a = { ...base, tagline: "Product analytics without the setup tax" };
    const b = { ...base, tagline: "Analytics for product teams that ship weekly" };
    const last = { ...b, description: "Now with session replay." };
    const result = pollAll([a, b, a, b, a, b, last]).map((changes) =>
      changes.map((change) => `${change.field}:${change.reported ? "reported" : "repeat"}`),
    );
    expect(result).toEqual([
      [],
      ["tagline:reported"],
      ["tagline:reported"],
      ["tagline:repeat"],
      ["tagline:repeat"],
      ["tagline:repeat"],
      ["description:reported"],
    ]);
  });

  test("a price that goes back and forth is always reported", () => {
    const high = acme;
    const low = { ...acme, price: "$29/mo" };
    const result = pollAll([high, low, high, low]).flat();
    expect(result.map((change) => change.reported)).toEqual([true, true, true]);
  });
});
