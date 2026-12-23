import type { CallbackHandlerMethods } from "@langchain/core/callbacks/base";
import { CallbackHandler } from "@langfuse/langchain";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { NodeSDK } from "@opentelemetry/sdk-node";
import type { Config } from "../config.js";

const STOP_TIMEOUT_MS = 5000;

export interface Tracing {
  callbacks: CallbackHandlerMethods[];
  /** Sends the last records. */
  stop: () => Promise<void>;
}

type TracingSettings = Pick<Config, "LANGFUSE_PUBLIC_KEY" | "LANGFUSE_SECRET_KEY" | "LANGFUSE_BASE_URL">;

/** Records LLM calls in Langfuse when its keys are set. Without them, this does nothing. */
export function startTracing(settings: TracingSettings): Tracing {
  const { LANGFUSE_PUBLIC_KEY: publicKey, LANGFUSE_SECRET_KEY: secretKey, LANGFUSE_BASE_URL: baseUrl } = settings;
  if (!publicKey || !secretKey) return { callbacks: [], stop: () => Promise.resolve() };

  const sdk = new NodeSDK({
    serviceName: "competitorpulse-worker",
    spanProcessors: [new LangfuseSpanProcessor({ publicKey, secretKey, ...(baseUrl && { baseUrl }) })],
  });
  sdk.start();
  return {
    callbacks: [new CallbackHandler({ tags: ["summaries"] })],
    stop: async () => {
      // An unreachable Langfuse must not keep the worker from stopping.
      const timeout = new Promise<void>((resolve) => {
        setTimeout(resolve, STOP_TIMEOUT_MS).unref();
      });
      await Promise.race([sdk.shutdown().catch(() => undefined), timeout]);
    },
  };
}
