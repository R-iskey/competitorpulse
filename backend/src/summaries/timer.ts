import type { Database } from "../db/client.js";
import type { Logger } from "../log.js";
import { finishCall, startCall, type CallRules, type LlmResult } from "./claim.js";
import type { DescribeChanges } from "./llm-client.js";

export interface Variant {
  model: string;
  describe: DescribeChanges;
}

export type ChooseVariant = () => { variant: Variant; report: (result: LlmResult["kind"]) => void };

export interface SummaryOptions {
  db: Database;
  rules: CallRules;
  choose: ChooseVariant;
  log: Logger;
}

/**
 * Sends every call to a random model, so the A/B test needs no extra calls.
 * After a failure of one model, the next call goes to another one.
 */
export function createRandomChoice(variants: readonly Variant[], random = Math.random): ChooseVariant {
  let failedModel: string | null = null;
  return () => {
    const working = variants.filter((variant) => variant.model !== failedModel);
    const candidates = working.length > 0 ? working : variants;
    const variant = candidates[Math.floor(random() * candidates.length)];
    if (!variant) throw new Error("No LLM is configured");
    return {
      variant,
      report: (result) => {
        const hasFailed = result === "unavailable" || result === "unclear";
        failedModel = hasFailed ? variant.model : null;
      },
    };
  };
}

/** Makes calls one after another until nothing waits or the rules do not allow another call. */
export async function describeWaitingChanges(options: SummaryOptions, isStopped = () => false): Promise<void> {
  const { db, rules, choose, log } = options;
  while (!isStopped()) {
    const call = await startCall(db, rules, new Date());
    if (!call) return;
    const startedAt = performance.now();
    const { variant, report } = choose();
    const result = await variant.describe(call.changes);
    const durationMs = Math.round(performance.now() - startedAt);
    report(result.kind);
    const isSaved = await finishCall(db, call, result, new Date(), { model: variant.model, durationMs });
    const details = {
      model: variant.model,
      changes: call.changes.length,
      result: result.kind,
      durationMs,
      isSaved,
    };
    if (result.kind === "answered") log.info(details, "LLM call finished");
    else log.warn({ ...details, error: result.error }, "LLM call failed");
  }
}
