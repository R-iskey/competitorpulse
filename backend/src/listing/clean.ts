import { decodeHTML } from "entities";

const MAX_DECODE_PASSES = 3;

/** Removes differences in formatting that carry no meaning: HTML entities, Unicode forms and whitespace. */
export function cleanText(text: string): string {
  let decoded = text;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next = decodeHTML(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.normalize("NFC").replace(/\s+/g, " ").trim();
}
