export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

export function timelineHash(id: string): string {
  return `#/competitors/${encodeURIComponent(id)}`;
}

/** Returns the id of the open timeline, or null for the list. */
export function idFromHash(hash: string): string | null {
  const encoded = /^#\/competitors\/(.+)$/.exec(hash)?.[1];
  if (encoded === undefined) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
