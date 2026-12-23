import { useState, type SyntheticEvent } from "react";
import { addCompetitor, checkNow, listCompetitors, removeCompetitor, type Competitor } from "./api";
import { formatTime, timelineHash } from "./format";
import { useRefreshing } from "./useRefreshing";

const ROWS_PER_STEP = 200;
/** The limit of the API for one request. */
const MAX_CHECKS = 50;

export function CompetitorList() {
  const { data, error, refresh } = useRefreshing(listCompetitors);
  const [newId, setNewId] = useState("");
  const [search, setSearch] = useState("");
  const [visibleRows, setVisibleRows] = useState(ROWS_PER_STEP);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    try {
      await action();
      setActionError(null);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    }
    await refresh();
  };
  const add = (event: SyntheticEvent) => {
    event.preventDefault();
    void run(async () => {
      await addCompetitor(newId);
      setNewId("");
    });
  };
  const remove = (id: string) => {
    if (window.confirm(`Stop tracking ${id}? Its history returns if you add it again.`)) {
      void run(() => removeCompetitor(id));
    }
  };

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    setSelected(next);
  };
  // A selected competitor can be removed in another tab.
  const toCheck = (data ?? []).filter(({ id }) => selected.has(id)).map(({ id }) => id);
  const checkSelected = () => {
    void run(async () => {
      await checkNow(toCheck);
      setSelected(new Set());
    });
  };

  const matching = (data ?? []).filter(({ id }) => id.toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <main>
      <form className="row" onSubmit={add}>
        <input
          aria-label="Competitor id"
          placeholder="competitor id, e.g. acme-crm"
          value={newId}
          onChange={(event) => {
            setNewId(event.target.value);
          }}
        />
        <button type="submit" disabled={newId.trim() === ""}>
          Track
        </button>
      </form>
      {(actionError ?? error) && <p role="alert">{actionError ?? error}</p>}

      {data && data.length > 0 && (
        <input
          type="search"
          aria-label="Search competitors"
          placeholder="Search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
          }}
        />
      )}
      {data && data.length > 0 && (
        <p>
          <button
            type="button"
            disabled={toCheck.length === 0 || toCheck.length > MAX_CHECKS}
            onClick={checkSelected}
          >
            Check now ({toCheck.length})
          </button>
          {toCheck.length > MAX_CHECKS && <span className="muted"> Select at most {MAX_CHECKS}.</span>}
        </p>
      )}
      {!data && !error && <p className="muted">Loading...</p>}
      {data?.length === 0 && <p className="muted">No competitors yet. Add the first one above.</p>}
      {data && data.length > 0 && matching.length === 0 && <p className="muted">Nothing found.</p>}

      <ul className="competitors">
        {matching.slice(0, visibleRows).map((competitor) => (
          <li key={competitor.id}>
            <input
              type="checkbox"
              aria-label={`Select ${competitor.id}`}
              checked={selected.has(competitor.id)}
              onChange={() => {
                toggle(competitor.id);
              }}
            />
            <div className="competitor">
              <a href={timelineHash(competitor.id)}>{competitor.id}</a>
              {competitor.changedInLast24h && <strong className="badge">Changed in 24h</strong>}
              <div className="muted">{describeState(competitor)}</div>
            </div>
            <button
              type="button"
              aria-label={`Remove ${competitor.id}`}
              onClick={() => {
                remove(competitor.id);
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {matching.length > visibleRows && (
        <button
          type="button"
          onClick={() => {
            setVisibleRows(visibleRows + ROWS_PER_STEP);
          }}
        >
          Show more ({matching.length - visibleRows} left)
        </button>
      )}
    </main>
  );
}

function describeState(competitor: Competitor): string {
  if (!competitor.lastCheckedAt) {
    return competitor.checkStatus === "checking" ? "First check is running" : "Waiting for the first check";
  }
  const parts = [`Checked ${formatTime(competitor.lastCheckedAt)}`];
  if (competitor.lastOutcome === "failed") {
    const lastListing = competitor.lastListingAt;
    parts.push(`the check failed${lastListing ? `, last listing ${formatTime(lastListing)}` : ""}`);
  } else if (competitor.lastOutcome === "incomplete") {
    parts.push("incomplete listing");
  }
  if (competitor.presence === "not_listed") parts.push("no longer listed");
  if (competitor.presence === "unknown") parts.push("not found at the source yet");
  if (competitor.checkStatus === "checking") parts.push("checking now");
  if (competitor.checkStatus === "queued") parts.push("next check is due");
  return parts.join(" - ");
}
