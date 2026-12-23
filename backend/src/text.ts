/** Removes what PostgreSQL cannot store: the NUL character, and halves of characters such as a cut emoji. */
export function storableText(text: string): string {
  return text.replaceAll("\u0000", "").toWellFormed();
}
