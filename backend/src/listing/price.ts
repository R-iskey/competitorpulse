import { cleanText } from "./clean.js";

export type PriceUnit = "month" | "year" | "seat_month";

export type Price =
  | { kind: "amount"; amount: number; currency: string; unit: PriceUnit | null }
  | { kind: "free" }
  | { kind: "text"; text: string };

const CURRENCY_BY_SYMBOL: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP" };
const SYMBOL_BY_CURRENCY: Record<string, string> = { USD: "$", EUR: "€", GBP: "£" };
const UNIT_SUFFIX: Record<PriceUnit, string> = { month: "/mo", year: "/yr", seat_month: "/seat/mo" };

/** Any short currency sign or code. Words such as "From" are longer texts or do not stand alone. */
const AMOUNT_PATTERN = /^([^\s\d.,]{1,5})\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(.*)$/;
const NOT_A_CURRENCY = /^(?:from|only|about|up|now|just|under|over|ab|dès|~|<|>|≈|\+|-|–)$/i;
const UNIT_PATTERNS: [RegExp, PriceUnit][] = [
  [/^(?:\/|per )\s*seat\s*(?:\/|per )\s*(?:mo|month)$/i, "seat_month"],
  [/^(?:\/|per )\s*(?:mo|month)$/i, "month"],
  [/^(?:\/|per )\s*(?:yr|year)$/i, "year"],
];

/** Reads a price so that different formats of the same price are equal. Unknown forms stay text. */
export function parsePrice(raw: string): Price {
  const text = cleanText(raw);
  if (/^free(?: forever)?$/i.test(text)) return { kind: "free" };

  const match = AMOUNT_PATTERN.exec(text);
  if (!match || NOT_A_CURRENCY.test(match[1] ?? "")) return { kind: "text", text };
  const [, currencyText = "", whole = "", decimals = "", unitText = ""] = match;
  const unit = parseUnit(unitText);
  if (unit === undefined) return { kind: "text", text };

  const amount = Number(whole.replaceAll(",", "") + decimals);
  const isCode = /^[a-z]{3}$/i.test(currencyText);
  const currency = CURRENCY_BY_SYMBOL[currencyText] ?? (isCode ? currencyText.toUpperCase() : currencyText);
  // Something like "Plan 2" is not a price. An unusual currency needs a unit to be recognized.
  if (unit === null && !isCode && !(currencyText in CURRENCY_BY_SYMBOL)) return { kind: "text", text };
  return amount === 0 ? { kind: "free" } : { kind: "amount", amount, currency, unit };
}

/** Null means that no unit was given. Undefined means that the text is not a known unit. */
function parseUnit(text: string): PriceUnit | null | undefined {
  if (text === "") return null;
  return UNIT_PATTERNS.find(([pattern]) => pattern.test(text))?.[1];
}

export function formatPrice(price: Price): string {
  switch (price.kind) {
    case "free":
      return "Free";
    case "text":
      return price.text;
    case "amount": {
      const symbol = SYMBOL_BY_CURRENCY[price.currency] ?? `${price.currency} `;
      return `${symbol}${formatAmount(price.amount)}${price.unit ? UNIT_SUFFIX[price.unit] : ""}`;
    }
  }
}

function formatAmount(amount: number): string {
  return amount.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 6,
  });
}

/** Null when the prices cannot be compared, for example a monthly and a yearly price. */
export function priceChangePercent(oldText: string, newText: string): number | null {
  const before = parsePrice(oldText);
  const after = parsePrice(newText);
  if (before.kind !== "amount" || after.kind !== "amount") return null;
  if (before.currency !== after.currency || before.unit !== after.unit) return null;
  return Math.round(((after.amount - before.amount) / before.amount) * 1000) / 10;
}
