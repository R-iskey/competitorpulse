import { useState } from "react";
import { simulate } from "./api";

const ACTIONS = [
  ["next-version", "Next listing version"],
  ["source-fails", "Source fails 5 times"],
  ["incomplete", "5 incomplete listings"],
  ["llm-slow", "LLM is slow"],
  ["llm-fails", "LLM fails 3 times"],
  ["llm-normal", "LLM works again"],
  ["cap-reached", "Daily cap reached"],
  ["restart", "Start again"],
] as const;

export function DevPanel({ onDone }: { onDone: () => Promise<void> }) {
  const [message, setMessage] = useState("");
  const run = async (action: string, label: string) => {
    try {
      await simulate(action);
      setMessage(`Done: ${label}. It shows after the next checks.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : String(reason));
    }
    await onDone();
  };
  return (
    <section className="simulator" aria-label="Simulator">
      <div>
        {ACTIONS.map(([action, label]) => (
          <button key={action} type="button" onClick={() => void run(action, label)}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted" role="status">
        {message || "Development simulator for the provided source and mock LLM."}
      </p>
    </section>
  );
}
