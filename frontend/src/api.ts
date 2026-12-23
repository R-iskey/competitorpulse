export interface Competitor {
  id: string;
  presence: "unknown" | "listed" | "not_listed";
  checkStatus: "idle" | "queued" | "checking";
  lastOutcome: "ok" | "incomplete" | "not_found" | "failed" | null;
  lastCheckedAt: string | null;
  lastListingAt: string | null;
  lastChangedAt: string | null;
  changedInLast24h: boolean;
  lastChange: { kind: ChangeKind; fields: Pick<FieldChange, "field" | "old" | "new">[] } | null;
}

export type ChangeKind = "updated" | "delisted" | "relisted";

export interface FieldChange {
  field: "price" | "title" | "tagline" | "description";
  old: string;
  new: string;
  reported: boolean;
  changePercent: number | null;
}

export interface Snapshot {
  id: string;
  fetchedAt: string;
  outcome: "ok" | "incomplete" | "not_found" | "failed";
  title: string | null;
  tagline: string | null;
  price: string | null;
  description: string | null;
  missingFields: string[];
  changed: boolean;
  kind: ChangeKind | null;
  note: string | null;
  changes: FieldChange[];
  summary: string | null;
  feedback: Feedback | null;
  summaryReason: string | null;
}

export type Feedback = "good" | "bad";

export interface ModelStats {
  model: string;
  calls: number;
  failedCalls: number;
  changes: number;
  validTexts: number;
  medianDurationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  good: number;
  bad: number;
}

export interface Status {
  tracked: number;
  oldestCheckAt: string | null;
  intervalSeconds: number;
  currentRequestsPerSecond: number | null;
  pausedUntil: string | null;
  estimatedCycleSeconds: number;
  llm: { callsToday: number; dailyCap: number; waitingChanges: number; unavailableUntil: string | null };
  devTools: boolean;
  mockLlm: boolean;
}

export interface SnapshotPage {
  snapshots: Snapshot[];
  hasMore: boolean;
}

const MAX_PAGE = 500;

export async function listCompetitors(): Promise<Competitor[]> {
  return (await request("/api/competitors")).json() as Promise<Competitor[]>;
}

/** Returns the id as it is stored, and whether it is new. */
export async function addCompetitor(id: string): Promise<{ id: string; isNew: boolean }> {
  const response = await request("/api/competitors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  const added = (await response.json()) as Competitor;
  return { id: added.id, isNew: response.status === 201 };
}

export async function removeCompetitor(id: string): Promise<void> {
  await request(`/api/competitors/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function checkNow(ids: string[]): Promise<void> {
  const response = await request("/api/checks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  const { accepted } = (await response.json()) as { accepted: string[] };
  if (accepted.length === 0) throw new Error("This competitor is no longer tracked.");
}

export async function loadStatus(): Promise<Status> {
  return (await request("/api/status")).json() as Promise<Status>;
}

export async function simulate(action: string): Promise<void> {
  await request(`/api/dev/${action}`, { method: "POST" });
}

export async function rateSummary(competitorId: string, snapshotId: string, feedback: Feedback | null): Promise<void> {
  await request(`/api/competitors/${encodeURIComponent(competitorId)}/snapshots/${snapshotId}/feedback`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ feedback }),
  });
}

export async function listModels(): Promise<ModelStats[]> {
  return (await request("/api/models")).json() as Promise<ModelStats[]>;
}

/** Loads the newest snapshots without gaps. The API returns at most 500 at once. */
export async function listSnapshots(id: string, count: number, changesOnly: boolean): Promise<SnapshotPage> {
  const snapshots: Snapshot[] = [];
  let hasMore = true;
  while (hasMore && snapshots.length < count) {
    const query = new URLSearchParams({
      limit: String(Math.min(count - snapshots.length, MAX_PAGE)),
      changesOnly: String(changesOnly),
    });
    const last = snapshots.at(-1);
    if (last) query.set("before", last.id);
    const response = await request(`/api/competitors/${encodeURIComponent(id)}/snapshots?${query.toString()}`);
    snapshots.push(...((await response.json()) as Snapshot[]));
    hasMore = response.headers.get("X-Has-More") === "true";
  }
  return { snapshots, hasMore };
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new Error("The server cannot be reached.");
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(body?.error?.message ?? `The server answered with the error ${response.status}.`);
}
