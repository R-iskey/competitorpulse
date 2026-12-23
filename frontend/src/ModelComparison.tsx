import { listModels, type ModelStats } from "./api";
import { useRefreshing } from "./useRefreshing";

/** Fewer ratings than this can easily be chance. */
const ENOUGH_RATINGS = 100;

const ROWS: [string, (stats: ModelStats) => string][] = [
  ["Calls", ({ calls }) => String(calls)],
  ["Calls without an answer", ({ calls, failedCalls }) => share(failedCalls, calls)],
  ["Usable summaries", ({ changes, validTexts }) => share(validTexts, changes)],
  ["Median time", ({ medianDurationMs }) => (medianDurationMs === null ? "-" : `${(medianDurationMs / 1000).toFixed(1)} s`)],
  ["Tokens per change", (stats) => perChange(stats, stats.inputTokens + stats.outputTokens)],
  ["Cost per 1,000 changes", ({ costUsd, changes }) => (costUsd === null || changes === 0 ? "-" : `$${((costUsd / changes) * 1000).toFixed(3)}`)],
  ["Rated useful", ({ good, bad }) => share(good, good + bad)],
];

export function ModelComparison() {
  const { data, error } = useRefreshing(listModels);
  const isEnough = data?.every(({ good, bad }) => good + bad >= ENOUGH_RATINGS) ?? false;
  return (
    <main>
      <a className="button" href="#/">
        ← Back to competitors
      </a>
      <h2>Compare models</h2>
      <p className="muted">
        Every call goes to one of the configured models at random. Timelines do not show which one wrote a summary, so
        that the name cannot influence a rating.
      </p>
      {error && <p role="alert">{error}</p>}
      {data?.length === 0 && <p className="muted">No LLM calls yet.</p>}
      {data && data.length > 0 && (
        <>
          <div className="table">
            <table>
              <thead>
                <tr>
                  <th scope="col">Measure</th>
                  {data.map(({ model }) => (
                    <th key={model} scope="col">
                      {model}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map(([name, value]) => (
                  <tr key={name}>
                    <th scope="row">{name}</th>
                    {data.map((stats) => (
                      <td key={stats.model}>{value(stats)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!isEnough && (
            <p className="muted">
              There are fewer than {ENOUGH_RATINGS} ratings per model, so differences in ratings can be chance.
            </p>
          )}
        </>
      )}
    </main>
  );
}

function share(part: number, total: number): string {
  return total === 0 ? "-" : `${Math.round((part / total) * 100)}% (${part} of ${total})`;
}

function perChange({ changes }: ModelStats, value: number): string {
  return changes === 0 || value === 0 ? "-" : String(Math.round(value / changes));
}
