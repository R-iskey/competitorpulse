import { useState } from "react";
import { simulate, type Status } from "./api";

interface Action {
  action: string;
  label: string;
  result: string;
}

const GROUPS: { title: string; needsMock?: true; actions: Action[] }[] = [
  {
    title: "Competitor websites",
    actions: [
      {
        action: "next-version",
        label: "Publish the next version",
        result: "Most sample competitors change something. New entries appear after the next check.",
      },
      {
        action: "source-fails",
        label: "Fail the next 5 requests",
        result: "Those checks are stored as failed, with the reason. Nothing is reported as a change.",
      },
      {
        action: "incomplete",
        label: "Leave out a field 5 times",
        result: "The timeline names the missing field. It is not reported as a change.",
      },
    ],
  },
  {
    title: "AI summaries",
    needsMock: true,
    actions: [
      {
        action: "llm-slow",
        label: "Answer very slowly",
        result: "New changes show their exact differences first. The summary waits.",
      },
      {
        action: "llm-fails",
        label: "Fail the next 3 calls",
        result: "Calls pause and are tried again. Checks go on as usual.",
      },
      { action: "llm-normal", label: "Work normally again", result: "Waiting summaries are written after the pause." },
    ],
  },
  {
    title: "Limits",
    actions: [
      {
        action: "cap-reached",
        label: "Use up today's AI calls",
        result: "New changes show why their summary has to wait until tomorrow.",
      },
    ],
  },
];

export function Simulator({ status, onDone }: { status: Status | null; onDone: () => Promise<void> }) {
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [running, setRunning] = useState<string | null>(null);

  const run = async ({ action, label, result }: Action) => {
    setRunning(action);
    try {
      await simulate(action);
      setMessage({ text: `Done: ${label}. ${result}`, isError: false });
    } catch (reason) {
      setMessage({ text: reason instanceof Error ? reason.message : String(reason), isError: true });
    }
    setRunning(null);
    await onDone();
  };
  const restart: Action = {
    action: "restart",
    label: "Start again",
    result: "All samples return to their first version, which the next checks report as changes. The count of AI calls shows the real number again.",
  };

  if (!status) return <p className="muted">Loading...</p>;
  if (!status.devTools) {
    return <p className="empty">The simulator is off. Start the system with DEV_TOOLS=true to use it.</p>;
  }
  return (
    <>
      <div className="page-head with-action">
        <div>
          <h1>Try what can go wrong</h1>
          <p className="lead">
            Trigger situations that are hard to wait for, then look at a competitor to see what a user would see. For
            development only.
          </p>
        </div>
        <button type="button" disabled={running !== null} onClick={() => void run(restart)}>
          {restart.label}
        </button>
      </div>
      <div className="simulator-result" role="status">
        {message && <p className={message.isError ? "error" : "success"}>{message.text}</p>}
      </div>
      {GROUPS.map(({ title, needsMock, actions }) => {
        const isUnavailable = needsMock === true && !status.mockLlm;
        return (
          <section key={title} className="actions">
            <h2>{title}</h2>
            {isUnavailable && <p className="muted">Available only with the mock AI. A real model is in use now.</p>}
            <ul>
              {actions.map((action) => (
                <li key={action.action}>
                  <button
                    type="button"
                    disabled={isUnavailable || running !== null}
                    onClick={() => void run(action)}
                  >
                    {action.label}
                  </button>
                  <span className="muted">{action.result}</span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}
