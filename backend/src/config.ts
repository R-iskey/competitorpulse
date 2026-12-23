import { z } from "zod";

const url = (protocols: string[]) =>
  z
    .url()
    .refine((value) => URL.canParse(value) && protocols.includes(new URL(value).protocol), {
      error: `must start with ${protocols.map((protocol) => `${protocol}//`).join(" or ")}`,
    });
const httpUrl = url(["http:", "https:"]).transform((value) => value.replace(/\/+$/, ""));
const integer = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const price = z.coerce.number().min(0).optional();
const llmApi = z.enum(["chat", "responses"]).default("chat");
const reasoningEffort = z.enum(["low", "medium", "high"]).optional();
const flag = z.enum(["true", "false"]).default("false").transform((value) => value === "true");

const Settings = z.object({
  DATABASE_URL: url(["postgres:", "postgresql:"]),
  REDIS_URL: url(["redis:", "rediss:"]),
  PORT: integer(3000, 1, 65_535),

  LISTING_SOURCE_URL: httpUrl,
  POLL_INTERVAL_SECONDS: integer(900, 1, 86_400),
  SOURCE_REQUESTS_PER_SECOND: z.coerce.number().min(0.05).max(1000).default(4.5),
  SOURCE_TIMEOUT_MS: integer(10_000, 100, 120_000),
  POLL_CONCURRENCY: integer(50, 1, 1000),

  LLM_BASE_URL: httpUrl,
  LLM_MODEL: z.string().min(1),
  LLM_API_KEY: z.string().min(1),
  LLM_API: llmApi,
  LLM_REASONING_EFFORT: reasoningEffort,
  LLM_INPUT_PRICE: price,
  LLM_OUTPUT_PRICE: price,

  /** A second model for an A/B test. It takes part when its name is set. */
  LLM_B_BASE_URL: httpUrl.optional(),
  LLM_B_MODEL: z.string().min(1).optional(),
  LLM_B_API_KEY: z.string().min(1).optional(),
  LLM_B_API: llmApi,
  LLM_B_REASONING_EFFORT: reasoningEffort,
  LLM_B_INPUT_PRICE: price,
  LLM_B_OUTPUT_PRICE: price,

  LLM_MIN_SECONDS_BETWEEN_CALLS: integer(45, 0, 86_400),
  LLM_GROUP_SIZE: integer(20, 1, 100),
  LLM_TIMEOUT_MS: integer(45_000, 100, 600_000),
  LLM_DAILY_CAP: integer(2000, 0, 1_000_000),

  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_BASE_URL: httpUrl.optional(),

  DEV_TOOLS: flag,
});

export type Config = z.output<typeof Settings>;

/** The settings of the LLM alone, for tools that need no database. */
const LlmSettings = Settings.pick({
  LLM_BASE_URL: true,
  LLM_MODEL: true,
  LLM_API_KEY: true,
  LLM_API: true,
  LLM_REASONING_EFFORT: true,
  LLM_INPUT_PRICE: true,
  LLM_OUTPUT_PRICE: true,
  LLM_B_BASE_URL: true,
  LLM_B_MODEL: true,
  LLM_B_API_KEY: true,
  LLM_B_API: true,
  LLM_B_REASONING_EFFORT: true,
  LLM_B_INPUT_PRICE: true,
  LLM_B_OUTPUT_PRICE: true,
  LLM_TIMEOUT_MS: true,
});
export type LlmConfig = z.output<typeof LlmSettings>;

export interface LlmModel {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Chat Completions or Responses, the two formats of OpenAI. */
  api: "chat" | "responses";
  reasoningEffort?: "low" | "medium" | "high" | undefined;
  /** USD per million tokens. */
  inputPrice?: number | undefined;
  outputPrice?: number | undefined;
}

/** One model, or two when an A/B test is configured. The address and key of the first are the default. */
export function llmModels(config: LlmConfig): LlmModel[] {
  const first: LlmModel = {
    baseUrl: config.LLM_BASE_URL,
    model: config.LLM_MODEL,
    apiKey: config.LLM_API_KEY,
    api: config.LLM_API,
    reasoningEffort: config.LLM_REASONING_EFFORT,
    inputPrice: config.LLM_INPUT_PRICE,
    outputPrice: config.LLM_OUTPUT_PRICE,
  };
  if (!config.LLM_B_MODEL) return [first];
  const second: LlmModel = {
    baseUrl: config.LLM_B_BASE_URL ?? first.baseUrl,
    model: config.LLM_B_MODEL,
    apiKey: config.LLM_B_API_KEY ?? first.apiKey,
    api: config.LLM_B_API,
    reasoningEffort: config.LLM_B_REASONING_EFFORT,
    inputPrice: config.LLM_B_INPUT_PRICE,
    outputPrice: config.LLM_B_OUTPUT_PRICE,
  };
  if (second.model === first.model) throw new Error("Invalid settings:\n- LLM_B_MODEL: must differ from LLM_MODEL");
  return [first, second];
}

/** Reads the settings and names every missing or invalid one. Values are not printed, because some are secret. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parseSettings(Settings, env);
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  return parseSettings(LlmSettings, env);
}

function parseSettings<T>(settings: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  // Docker Compose passes unset values as empty strings.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const result = settings.safeParse(present);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `- ${issue.path.join(".")}: ${issue.message}`);
  throw new Error(`Invalid settings:\n${problems.join("\n")}`);
}
