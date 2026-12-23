import { useCallback, useState } from "react";
import { listSnapshots, rateSummary, type FieldChange, type Feedback, type Snapshot } from "./api";
import { formatTime } from "./format";
import { useRefreshing } from "./useRefreshing";

const SNAPSHOTS_PER_STEP = 100;

export function Timeline({ id }: { id: string }) {
  const [count, setCount] = useState(SNAPSHOTS_PER_STEP);
  const [changesOnly, setChangesOnly] = useState(false);
  const load = useCallback(() => listSnapshots(id, count, changesOnly), [id, count, changesOnly]);
  const { data, error, refresh } = useRefreshing(load);
  const [ratingError, setRatingError] = useState<string | null>(null);
  const rate = async (snapshotId: string, feedback: Feedback | null) => {
    try {
      await rateSummary(id, snapshotId, feedback);
      setRatingError(null);
    } catch (reason) {
      setRatingError(reason instanceof Error ? reason.message : String(reason));
    }
    await refresh();
  };

  return (
    <main>
      <a className="button" href="#/">
        ← Back to competitors
      </a>
      <h2>{id}</h2>
      <label>
        <input
          type="checkbox"
          checked={changesOnly}
          onChange={(event) => {
            setChangesOnly(event.target.checked);
          }}
        />{" "}
        Changes only
      </label>
      {(ratingError ?? error) && <p role="alert">{ratingError ?? error}</p>}
      {!data && !error && <p className="muted">Loading...</p>}
      {data?.snapshots.length === 0 && (
        <p className="muted">{changesOnly ? "No changes yet." : "Waiting for the first check."}</p>
      )}
      {data?.snapshots.map((snapshot) => (
        <SnapshotCard key={snapshot.id} snapshot={snapshot} onRate={(feedback) => void rate(snapshot.id, feedback)} />
      ))}
      {data?.hasMore && (
        <button
          type="button"
          onClick={() => {
            setCount(count + SNAPSHOTS_PER_STEP);
          }}
        >
          Load older
        </button>
      )}
    </main>
  );
}

interface SnapshotCardProps {
  snapshot: Snapshot;
  onRate: (feedback: Feedback | null) => void;
}

function SnapshotCard({ snapshot, onRate }: SnapshotCardProps) {
  const hasListing = snapshot.outcome === "ok" || snapshot.outcome === "incomplete";
  return (
    <article className={snapshot.changed ? "snapshot changed" : "snapshot"}>
      <time className="muted" dateTime={snapshot.fetchedAt}>
        {formatTime(snapshot.fetchedAt)}
      </time>
      {hasListing && (
        <>
          <div>
            <strong>{snapshot.title ?? "(no title)"}</strong> - {snapshot.tagline ?? "(no tagline)"}
          </div>
          <div>{snapshot.price ?? "(no price)"}</div>
          <div>{snapshot.description ?? "(no description)"}</div>
        </>
      )}
      {snapshot.missingFields.length > 0 && (
        <p className="warning">Incomplete listing. Not received: {snapshot.missingFields.join(", ")}.</p>
      )}
      {snapshot.changes.length > 0 && (
        <ul className="changes">
          {snapshot.changes.map((change) => (
            <ChangeRow key={change.field} change={change} />
          ))}
        </ul>
      )}
      {snapshot.summary === null ? (
        <p className={snapshot.outcome === "failed" ? "warning" : "muted"}>{snapshot.summaryReason}</p>
      ) : (
        <p>
          <em>{snapshot.summary}</em>
          {snapshot.kind && hasModelText(snapshot) && <Rating value={snapshot.feedback} onRate={onRate} />}
        </p>
      )}
    </article>
  );
}

/** Fixed texts, such as "No longer listed.", are not written by a model. */
function hasModelText(snapshot: Snapshot): boolean {
  return snapshot.changes.some((change) => change.reported);
}

function Rating({ value, onRate }: { value: Feedback | null; onRate: (feedback: Feedback | null) => void }) {
  const options = [
    ["good", "👍", "Useful summary"],
    ["bad", "👎", "Bad summary"],
  ] as const;
  return (
    <span className="rating">
      {options.map(([feedback, icon, label]) => (
        <button
          key={feedback}
          type="button"
          aria-label={label}
          title={label}
          aria-pressed={value === feedback}
          onClick={() => {
            onRate(value === feedback ? null : feedback);
          }}
        >
          {icon}
        </button>
      ))}
    </span>
  );
}

function ChangeRow({ change }: { change: FieldChange }) {
  const percent = change.changePercent;
  return (
    <li>
      {change.field}: <del>{change.old}</del> → <ins>{change.new}</ins>
      {percent !== null && ` (${percent > 0 ? "+" : ""}${percent}%)`}
      {!change.reported && " (already reported)"}
    </li>
  );
}
