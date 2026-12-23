import { listModels, type ModelStats, type Status } from "./api";
import { useRefreshing } from "./useRefreshing";

/** Fewer ratings than this can easily be chance. */
const ENOUGH_RATINGS = 100;

interface Measure {
  name: string;
  explanation: string;
  value: (stats: ModelStats) => string;
}

const MEASURES: Measure[] = [
  {
    name: "Rated useful",
    explanation: "Your thumbs up, out of all ratings",
    value: ({ good, bad }) => share(good, good + bad),
  },
  {
    name: "Usable summaries",
    explanation: "Right form, right competitor, and the new price is mentioned",
    value: ({ changes, validTexts }) => share(validTexts, changes),
  },
  {
    name: "Median time",
    explanation: "Half of the calls were faster",
    value: ({ medianDurationMs }) => (medianDurationMs === null ? "-" : `${(medianDurationMs / 1000).toFixed(1)} sec`),
  },
  {
    name: "Cost of 1,000 changes",
    explanation: "From the tokens used so far",
    value: ({ costUsd, changes }) =>
      costUsd === null || changes === 0 ? "-" : `$${((costUsd / changes) * 1000).toFixed(3)}`,
  },
  {
    name: "No answer",
    explanation: "Outages, timeouts and server errors",
    value: ({ calls, failedCalls }) => share(failedCalls, calls),
  },
  { name: "Calls", explanation: "One call can describe several changes", value: ({ calls }) => calls.toLocaleString() },
];

export function ModelComparison({ status }: { status: Status | null }) {
  const { data, error } = useRefreshing(listModels);
  return (
    <>
      <div className="page-head">
        <h1>Which AI writes better summaries?</h1>
        <p className="lead">
          Each call goes to one of the models at random. You rate the summaries without seeing who wrote them, so the
          name cannot influence you.
        </p>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {data?.length === 0 && (
        <p className="empty">No summaries were written yet. Numbers appear after the first change.</p>
      )}
      {data && data.length > 0 && (
        <>
          <p className="verdict">{describeVerdict(data)}</p>
          <div className="table">
            <table>
              <thead>
                <tr>
                  <td />
                  {data.map(({ model }) => (
                    <th key={model} scope="col">
                      {model}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {MEASURES.map(({ name, explanation, value }) => (
                  <tr key={name}>
                    <th scope="row">
                      {name}
                      <span className="muted">{explanation}</span>
                    </th>
                    {data.map((stats) => (
                      <td key={stats.model}>{value(stats)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {status && (
        <p className="muted">
          AI calls today: {status.llm.callsToday.toLocaleString()} of {status.llm.dailyCap.toLocaleString()}.{" "}
          {status.llm.waitingChanges > 0 && `Changes waiting for a summary: ${status.llm.waitingChanges.toLocaleString()}.`}
        </p>
      )}
    </>
  );
}

/** Does not name a winner before the ratings can support one. */
function describeVerdict(models: ModelStats[]): string {
  if (models.length === 1) return "Only one model has been used so far, so there is nothing to compare.";
  const ratings = models.map(({ good, bad }) => good + bad);
  if (Math.min(...ratings) < ENOUGH_RATINGS) {
    return `Too early to choose. Each model needs about ${ENOUGH_RATINGS} ratings, and the one with the fewest has ${Math.min(...ratings)}.`;
  }
  return "There are enough ratings to compare. Small differences can still be chance.";
}

function share(part: number, total: number): string {
  return total === 0 ? "-" : `${Math.round((part / total) * 100)}% (${part} of ${total})`;
}
