import type { Status } from "./api";
import { formatTime } from "./format";

/** Shows whether the whole list is really being covered, and how much of the LLM budget is used. */
export function StatusLine({ status }: { status: Status }) {
  const { llm } = status;
  const parts = [
    status.oldestCheckAt
      ? `Oldest check: ${formatAge(status.oldestCheckAt)} ago, a full round takes about ${formatDuration(status.estimatedCycleSeconds)}`
      : "No checks yet",
    `LLM calls today: ${llm.callsToday} of ${llm.dailyCap}`,
  ];
  if (llm.waitingChanges > 0) parts.push(`${llm.waitingChanges} waiting for a summary`);

  const problems = [];
  if (status.currentRequestsPerSecond === null) problems.push("The queue is not available. Checks are paused.");
  if (status.pausedUntil) {
    problems.push(`The source asked us to wait. Checks continue at ${formatTime(status.pausedUntil)}.`);
  }
  if (llm.unavailableUntil) {
    problems.push(`The summary service is not available. Next try at ${formatTime(llm.unavailableUntil)}.`);
  }
  return (
    <div className="muted">
      <div>
        {parts.join(" - ")} - <a href="#/models">Compare models</a>
      </div>
      {problems.map((problem) => (
        <div key={problem} className="warning">
          {problem}
        </div>
      ))}
    </div>
  );
}

function formatAge(iso: string): string {
  return formatDuration(Math.max(0, (Date.now() - Date.parse(iso)) / 1000));
}

function formatDuration(seconds: number): string {
  return seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}
