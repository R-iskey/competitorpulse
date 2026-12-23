import { useState, type SyntheticEvent } from "react";
import { addCompetitor, checkNow, listCompetitors, removeCompetitor, type Competitor, type Status } from "./api";
import { describeTextChanges, formatAge, formatDuration, formatTime } from "./format";
import { PriceChange } from "./PriceChange";
import { competitorHash } from "./routes";
import { useRefreshing } from "./useRefreshing";

const ROWS_PER_STEP = 200;
/** The limit of the API for one request. */
const MAX_CHECKS = 50;

const FILTERS = [
  { key: "all", label: "All", matches: () => true },
  { key: "changed", label: "Changed in 24 h", matches: (competitor: Competitor) => competitor.changedInLast24h },
  { key: "attention", label: "Needs attention", matches: (competitor: Competitor) => problemOf(competitor) !== null },
] as const;

export function CompetitorList({ status }: { status: Status | null }) {
  const { data, error, refresh } = useRefreshing(listCompetitors);
  const [newId, setNewId] = useState("");
  const [search, setSearch] = useState("");
  const [filterKey, setFilterKey] = useState<(typeof FILTERS)[number]["key"]>("all");
  const [visibleRows, setVisibleRows] = useState(ROWS_PER_STEP);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [added, setAdded] = useState<{ id: string; isNew: boolean } | null>(null);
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
    setAdded(null);
    void run(async () => {
      setAdded(await addCompetitor(newId));
      setNewId("");
    });
  };
  const remove = (id: string) => {
    if (window.confirm(`Stop tracking ${id}? Its history returns if you add it again.`)) {
      setAdded(null);
      void run(() => removeCompetitor(id));
    }
  };
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    setSelected(next);
  };

  const all = data ?? [];
  // A selected competitor can be removed in another tab.
  const toCheck = all.filter(({ id }) => selected.has(id)).map(({ id }) => id);
  const filter = FILTERS.find(({ key }) => key === filterKey) ?? FILTERS[0];
  const needle = search.trim().toLowerCase();
  const matching = all.filter((competitor) => filter.matches(competitor) && competitor.id.toLowerCase().includes(needle));

  return (
    <>
      <div className="page-head">
        <h1>What competitors changed</h1>
        {status && status.tracked > 0 && <p className="lead">{describeCoverage(status)}</p>}
      </div>

      <form className="add" onSubmit={add}>
        <label htmlFor="new-id">Track a competitor</label>
        <div className="add-row">
          <input
            id="new-id"
            placeholder="Its id at the source, for example acme-crm"
            value={newId}
            onChange={(event) => {
              setNewId(event.target.value);
            }}
          />
          <button type="submit" className="primary" disabled={newId.trim() === ""}>
            Track
          </button>
        </div>
      </form>
      {(actionError ?? error) && (
        <p className="error" role="alert">
          {actionError ?? error}
        </p>
      )}

      <div role="status">
        {added && (
          <p className="success">
            {added.isNew ? "Now tracking" : "Already tracked:"} <a href={competitorHash(added.id)}>{added.id}</a>
            {added.isNew && ". The first check comes in a few seconds."}
          </p>
        )}
      </div>

      {!data && !error && <p className="muted">Loading...</p>}
      {data?.length === 0 && (
        <div className="empty">
          <h2>Nothing is tracked yet</h2>
          <p>
            Add a competitor above. We check its listing regularly and explain every change that matters: price, name,
            tagline and description.
          </p>
        </div>
      )}

      {all.length > 0 && (
        <div className="toolbar">
          <div className="segments" role="group" aria-label="Filter">
            {FILTERS.map(({ key, label, matches }) => (
              <button
                key={key}
                type="button"
                aria-pressed={key === filterKey}
                onClick={() => {
                  setFilterKey(key);
                }}
              >
                {label} <span className="count">{all.filter(matches).length}</span>
              </button>
            ))}
          </div>
          <input
            type="search"
            aria-label="Search competitors"
            placeholder="Search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
        </div>
      )}

      {all.length > 0 && matching.length === 0 && (
        <p className="empty">
          {needle ? "No competitor matches your search." : filterKey === "changed" ? "No changes in the last 24 hours." : "Everything is fine here."}
        </p>
      )}

      <ul className="competitors">
        {matching.slice(0, visibleRows).map((competitor) => (
          <CompetitorRow
            key={competitor.id}
            competitor={competitor}
            isSelected={selected.has(competitor.id)}
            onToggle={() => {
              toggle(competitor.id);
            }}
            onRemove={() => {
              remove(competitor.id);
            }}
          />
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

      {toCheck.length > 0 && (
        <div className="selection" role="region" aria-label="Selected competitors">
          <span>
            {toCheck.length} selected{toCheck.length > MAX_CHECKS && `, at most ${MAX_CHECKS} can be checked at once`}
          </span>
          <button
            type="button"
            onClick={() => {
              setSelected(new Set());
            }}
          >
            Clear
          </button>
          <button
            type="button"
            className="primary"
            disabled={toCheck.length > MAX_CHECKS}
            onClick={() => {
              void run(async () => {
                await checkNow(toCheck);
                setSelected(new Set());
              });
            }}
          >
            Check now
          </button>
        </div>
      )}
    </>
  );
}

interface CompetitorRowProps {
  competitor: Competitor;
  isSelected: boolean;
  onToggle: () => void;
  onRemove: () => void;
}

function CompetitorRow({ competitor, isSelected, onToggle, onRemove }: CompetitorRowProps) {
  const { id, lastCheckedAt } = competitor;
  const problem = problemOf(competitor);
  return (
    <li className={competitor.changedInLast24h ? "is-new" : undefined}>
      <input type="checkbox" aria-label={`Select ${id}`} checked={isSelected} onChange={onToggle} />
      <div className="competitor">
        <a href={competitorHash(id)}>{id}</a>
        <LastChange competitor={competitor} />
        {problem && <div className="problem">{problem}</div>}
      </div>
      <div className="row-side">
        <span className="muted" title={lastCheckedAt ? formatTime(lastCheckedAt) : undefined}>
          {describeCheck(competitor)}
        </span>
        <button type="button" className="quiet" aria-label={`Remove ${id}`} onClick={onRemove}>
          Remove
        </button>
      </div>
    </li>
  );
}

function describeCheck({ checkStatus, lastCheckedAt }: Competitor): string {
  if (checkStatus === "checking") return "Checking now";
  if (!lastCheckedAt) return "First check is coming";
  return `Checked ${formatAge(lastCheckedAt)}${checkStatus === "queued" ? ", next check is due" : ""}`;
}

function LastChange({ competitor }: { competitor: Competitor }) {
  const { lastChange, lastChangedAt, changedInLast24h } = competitor;
  if (!lastChange || !lastChangedAt) {
    return competitor.lastListingAt ? <div className="muted">No changes so far</div> : null;
  }
  const price = lastChange.fields.find(({ field }) => field === "price");
  const text = describeTextChanges(lastChange);
  return (
    <div className="last-change">
      {changedInLast24h && <span className="badge">Changed in 24 h</span>}
      {lastChange.kind === "delisted" && <span>Left the source</span>}
      {lastChange.kind === "relisted" && <span>Is listed again</span>}
      {price && <PriceChange from={price.old} to={price.new} />}
      {text && <span>{text}</span>}
      <span className="muted" title={formatTime(lastChangedAt)}>
        {formatAge(lastChangedAt)}
      </span>
    </div>
  );
}

function problemOf({ presence, lastOutcome, lastCheckedAt, lastListingAt }: Competitor): string | null {
  if (!lastCheckedAt) return null;
  if (presence === "unknown" && lastOutcome === "not_found") {
    return "The source does not know this id yet. Check the spelling, or keep it if the competitor may appear later.";
  }
  if (presence === "not_listed") return "Not listed at the moment. We keep checking.";
  if (lastOutcome === "failed") {
    return `The last check failed. ${lastListingAt ? `Last listing: ${formatAge(lastListingAt)}.` : "We try again."}`;
  }
  return null;
}

function describeCoverage({ tracked, oldestCheckAt, estimatedCycleSeconds }: Status): string {
  const every = `${tracked === 1 ? "1 competitor" : `${tracked.toLocaleString()} competitors`}, checked about every ${formatDuration(estimatedCycleSeconds)}.`;
  return oldestCheckAt ? `${every} The longest anyone has waited is ${formatAge(oldestCheckAt).replace(" ago", "")}.` : every;
}
