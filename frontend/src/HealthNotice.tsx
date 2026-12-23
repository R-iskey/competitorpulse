import type { Status } from "./api";
import { formatTime } from "./format";

/** Silent while everything works. Otherwise it says what is wrong and what that means for the user. */
export function HealthNotice({ status }: { status: Status }) {
  const { llm } = status;
  const problems: string[] = [];
  if (status.currentRequestsPerSecond === null) {
    problems.push("Checks are paused because the queue is not available. The history below is complete up to now.");
  }
  if (status.pausedUntil) {
    problems.push(`The source asked us to slow down. Checks continue at ${formatTime(status.pausedUntil)}.`);
  }
  if (llm.unavailableUntil) {
    problems.push("Summaries are delayed because the AI service does not answer. You still see exactly what changed.");
  } else if (llm.callsToday >= llm.dailyCap) {
    problems.push("Today's limit for AI summaries is used up. New ones follow tomorrow. You still see exactly what changed.");
  }
  if (problems.length === 0) return null;
  return (
    <div className="notice" role="status">
      {problems.map((problem) => (
        <p key={problem}>{problem}</p>
      ))}
    </div>
  );
}
