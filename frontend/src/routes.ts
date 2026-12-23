export type Route =
  | { page: "competitors" }
  | { page: "competitor"; id: string }
  | { page: "models" }
  | { page: "simulator" };

export function competitorHash(id: string): string {
  return `#/competitors/${encodeURIComponent(id)}`;
}

/** An unknown address opens the list. */
export function parseRoute(hash: string): Route {
  if (hash === "#/models") return { page: "models" };
  if (hash === "#/simulator") return { page: "simulator" };
  const encoded = /^#\/competitors\/(.+)$/.exec(hash)?.[1];
  if (encoded === undefined) return { page: "competitors" };
  try {
    return { page: "competitor", id: decodeURIComponent(encoded) };
  } catch {
    return { page: "competitors" };
  }
}
