import { describe, expect, test } from "vitest";
import { formatPrice, parsePrice, priceChangePercent } from "../src/listing/price.js";

const standard = (text: string) => formatPrice(parsePrice(text));

describe("prices", () => {
  test.each([
    ["$29/mo", ["$29/mo", "$29 / month", "USD 29 per month", "$29.00/mo", " $29&nbsp;/ month\n", "usd 29/mo"]],
    ["$29.50/mo", ["$29.50/mo", "$29.5 / month", "USD 29.50 per month"]],
    ["€96/yr", ["€96/yr", "€96 / year", "EUR 96 per year", "€96.00/yr"]],
    ["€8/seat/mo", ["€8/seat/mo", "€8 / seat / month", "EUR 8 per seat per month", "€8.00/seat/mo"]],
    ["CHF 29/mo", ["CHF 29/mo", "CHF 29 / month", "CHF 29 per month", "CHF 29.00/mo"]],
    ["$1,200/mo", ["$1200/mo", "$1,200/mo", "USD 1200.00 per month"]],
    ["Free", ["Free", "$0/mo", "Free forever", "€0.00 / year", "FREE"]],
    ["$29", ["$29", "USD 29", "$29.00"]],
  ])("reads every form of %s as the same price", (expected, forms) => {
    expect(forms.map(standard)).toEqual(forms.map(() => expected));
  });

  test("the standard format reads back as the same price", () => {
    for (const text of ["$29/mo", "$29.50/mo", "€8/seat/mo", "CHF 1,234.56/yr", "Free", "Contact us"]) {
      expect(standard(standard(text))).toBe(standard(text));
    }
  });

  test("different prices stay different", () => {
    const prices = ["$29", "$29/mo", "$29/yr", "$29/seat/mo", "€29/mo", "$290/mo", "$2.90/mo", "Free"];
    expect(new Set(prices.map(standard)).size).toBe(prices.length);
  });

  test("unknown forms are kept as text", () => {
    for (const text of ["Contact us", "From $29/mo", "$29 per week", "29/mo", "1.299,00 €"]) {
      expect(parsePrice(text)).toEqual({ kind: "text", text });
    }
  });

  test("a percentage needs comparable prices", () => {
    expect(priceChangePercent("$39/mo", "$29/mo")).toBe(-25.6);
    expect(priceChangePercent("€8/seat/mo", "€10/seat/mo")).toBe(25);
    expect(priceChangePercent("€10/seat/mo", "€96/yr")).toBeNull();
    expect(priceChangePercent("$29/mo", "€29/mo")).toBeNull();
    expect(priceChangePercent("Free", "$29/mo")).toBeNull();
    expect(priceChangePercent("Contact us", "$29/mo")).toBeNull();
  });
});
