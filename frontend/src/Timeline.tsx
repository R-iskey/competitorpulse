import { useCallback, useState } from "react";
import { checkNow, listSnapshots, rateSummary, type FieldChange, type Feedback, type Snapshot } from "./api";
import { fieldName, formatAge, formatTime } from "./format";
import { PriceChange } from "./PriceChange";
import { useRefreshing } from "./useRefreshing";

const SNAPSHOTS_PER_STEP = 100;
/** Shorter runs of quiet checks are shown one by one. */
const MIN_QUIET_RUN = 3;

export function Timeline({ id }: { id: string }) {
  const [count, setCount] = useState(SNAPSHOTS_PER_STEP);
  const [changesOnly, setChangesOnly] = useState(false);
  const load = useCallback(() => listSnapshots(id, count, changesOnly), [id, count, changesOnly]);
  const { data, error, refresh } = useRefreshing(load);
  const [actionError, setActionError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>, onError?: () => void) => {
    try {
      await action();
      setActionError(null);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
      onError?.();
    }
    await refresh();
  };
  const latest = data?.snapshots[0];
  // The id of the newest snapshot at the time of the request. A different one means that the check is done.
  const [checkedAfter, setCheckedAfter] = useState<string | null>(null);
  const isWaitingForCheck = checkedAfter !== null && !changesOnly && (latest?.id ?? "") === checkedAfter;

  return (
    <>
      <a className="back" href="#/">
        ← All competitors
      </a>
      <div className="page-head with-action">
        <div>
          <h1 className="identifier">{id}</h1>
          {latest && !changesOnly && <p className="lead">Last checked {formatAge(latest.fetchedAt)}</p>}
        </div>
        <button
          type="button"
          disabled={isWaitingForCheck}
          onClick={() => {
            setChangesOnly(false);
            setCheckedAfter(latest?.id ?? "");
            void run(
              () => checkNow([id]),
              () => {
                setCheckedAfter(null);
              },
            );
          }}
        >
          {isWaitingForCheck ? "Checking..." : "Check now"}
        </button>
      </div>
      {(actionError ?? error) && (
        <p className="error" role="alert">
          {actionError ?? error}
        </p>
      )}

      <div className="toolbar">
        <div className="segments" role="group" aria-label="Filter">
          {[false, true].map((value) => (
            <button
              key={String(value)}
              type="button"
              aria-pressed={changesOnly === value}
              onClick={() => {
                setChangesOnly(value);
              }}
            >
              {value ? "Changes only" : "All checks"}
            </button>
          ))}
        </div>
      </div>

      {!data && !error && <p className="muted">Loading...</p>}
      {data?.snapshots.length === 0 && (
        <p className="empty">{changesOnly ? "No changes so far." : "The first check is coming."}</p>
      )}
      <ol className="timeline">
        {groupQuietChecks(data?.snapshots ?? []).map((group) =>
          group.length === 1 && group[0] ? (
            <li key={group[0].id}>
              <SnapshotCard
                snapshot={group[0]}
                onRate={(feedback) => void run(() => rateSummary(id, group[0]?.id ?? "", feedback))}
              />
            </li>
          ) : (
            // The oldest check of a run stays the same when new ones arrive, so an open group stays open.
            <li key={`quiet-${group.at(-1)?.id ?? ""}`}>
              <QuietChecks snapshots={group} />
            </li>
          ),
        )}
      </ol>
      {data?.hasMore && (
        <button
          type="button"
          onClick={() => {
            setCount(count + SNAPSHOTS_PER_STEP);
          }}
        >
          Load older checks
        </button>
      )}
    </>
  );
}

/** Puts neighbouring checks without news into one group. The newest check always stands alone. */
function groupQuietChecks(snapshots: Snapshot[]): Snapshot[][] {
  const groups: Snapshot[][] = [];
  let quiet: Snapshot[] = [];
  const flush = () => {
    if (quiet.length >= MIN_QUIET_RUN) groups.push(quiet);
    else groups.push(...quiet.map((snapshot) => [snapshot]));
    quiet = [];
  };
  snapshots.forEach((snapshot, index) => {
    if (index > 0 && snapshot.outcome === "ok" && !snapshot.changed && snapshot.note === "no_change") {
      quiet.push(snapshot);
      return;
    }
    flush();
    groups.push([snapshot]);
  });
  flush();
  return groups;
}

function QuietChecks({ snapshots }: { snapshots: Snapshot[] }) {
  const newest = snapshots[0];
  const oldest = snapshots.at(-1);
  if (!newest || !oldest) return null;
  return (
    <details className="quiet-checks">
      <summary>
        {snapshots.length} checks without changes
        <span className="muted">
          {" "}
          {formatTime(oldest.fetchedAt)} to {formatTime(newest.fetchedAt)}
        </span>
      </summary>
      {snapshots.map((snapshot) => (
        <SnapshotCard key={snapshot.id} snapshot={snapshot} onRate={() => undefined} />
      ))}
    </details>
  );
}

interface SnapshotCardProps {
  snapshot: Snapshot;
  onRate: (feedback: Feedback | null) => void;
}

function SnapshotCard({ snapshot, onRate }: SnapshotCardProps) {
  const hasListing = snapshot.outcome === "ok" || snapshot.outcome === "incomplete";
  return (
    <article className={`snapshot ${snapshot.changed ? "changed" : ""} ${snapshot.outcome}`}>
      <time dateTime={snapshot.fetchedAt}>{formatTime(snapshot.fetchedAt)}</time>

      {snapshot.summary === null ? (
        <p className={snapshot.changed ? "waiting" : "state"}>{snapshot.summaryReason}</p>
      ) : (
        <p className="summary">{snapshot.summary}</p>
      )}
      {snapshot.summary !== null && hasModelText(snapshot) && <Rating value={snapshot.feedback} onRate={onRate} />}

      {snapshot.changes.length > 0 && (
        <dl className="changes">
          {snapshot.changes.map((change) => (
            <ChangeRow key={change.field} change={change} />
          ))}
        </dl>
      )}
      {snapshot.missingFields.length > 0 && (
        <p className="problem">
          The source did not send: {snapshot.missingFields.join(", ")}. The next check is compared with the last known
          value.
        </p>
      )}
      {hasListing && (
        <div className="listing">
          <div>
            <strong>{snapshot.title ?? "Name not received"}</strong> {snapshot.tagline ?? "Tagline not received"}
          </div>
          <div>{snapshot.price ?? "Price not received"}</div>
          <div>{snapshot.description ?? "Description not received"}</div>
        </div>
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
    <div className="rating">
      <span className="muted">Is this summary useful?</span>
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
    </div>
  );
}

function ChangeRow({ change }: { change: FieldChange }) {
  return (
    <div className={change.field === "price" ? "is-price" : undefined}>
      <dt>{fieldName(change.field)}</dt>
      <dd>
        {change.field === "price" ? (
          <PriceChange from={change.old} to={change.new} percent={change.changePercent} />
        ) : (
          <>
            <del>{change.old}</del> <ins>{change.new}</ins>
          </>
        )}
        {!change.reported && <span className="muted"> Switches back and forth, already reported</span>}
      </dd>
    </div>
  );
}
