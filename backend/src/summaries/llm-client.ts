import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { CallbackHandlerMethods } from "@langchain/core/callbacks/base";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { parsePrice } from "../listing/price.js";
import { storableText } from "../text.js";
import type { LlmModel } from "../config.js";
import type { ChangeToDescribe, LlmResult, TokenUsage } from "./claim.js";
import { GROUP_SYSTEM_MESSAGE, groupMessage, singleChangeMessage, SYSTEM_MESSAGE } from "./prompt.js";

const MAX_SUMMARY_LENGTH = 400;

export interface LlmSettings extends Omit<LlmModel, "api"> {
  api?: LlmModel["api"];
  timeoutMs: number;
  /** Records calls, for example in Langfuse. */
  callbacks?: CallbackHandlerMethods[];
}

export type DescribeChanges = (changes: readonly ChangeToDescribe[]) => Promise<LlmResult>;

const GroupAnswer = z.strictObject({
  summaries: z.array(z.strictObject({ changeId: z.string(), competitorId: z.string(), summary: z.string() })),
});

/**
 * Asks for an exact form, for providers that support it. The form is also described in the message.
 * It is added to the finished request, because LangChain would otherwise fail on any other answer
 * before we can read its text or its tokens.
 */
function groupFormat(api: LlmSettings["api"]): Record<string, unknown> {
  const schema = z.toJSONSchema(GroupAnswer);
  const format = { name: "summaries", strict: true, schema };
  return api === "responses"
    ? { text: { format: { type: "json_schema", ...format } } }
    : { response_format: { type: "json_schema", json_schema: format } };
}

/** Some models put JSON into a code block or a tag. Whatever stands around it is ignored. */
function readGroupAnswer(text: string): z.output<typeof GroupAnswer>["summaries"] | null {
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const answer = GroupAnswer.safeParse(parseJson(json));
  return answer.success ? answer.data.summaries : null;
}

export function createChatModel(settings: LlmSettings, extraBody: Record<string, unknown> = {}): ChatOpenAI {
  return new ChatOpenAI({
    model: settings.model,
    apiKey: settings.apiKey,
    timeout: settings.timeoutMs,
    // Every request counts toward the daily cap, so the library must never repeat one on its own.
    maxRetries: 0,
    configuration: { baseURL: settings.baseUrl, fetch: createFetch(extraBody) },
    useResponsesApi: settings.api === "responses",
    // Sent as it is, because LangChain drops the setting for models that it does not know.
    ...(settings.reasoningEffort && { modelKwargs: reasoningOption(settings) }),
    ...(settings.callbacks && { callbacks: settings.callbacks }),
  });
}

function reasoningOption({ api, reasoningEffort }: LlmSettings): Record<string, unknown> {
  return api === "responses" ? { reasoning: { effort: reasoningEffort } } : { reasoning_effort: reasoningEffort };
}

/** Sends exactly one request for any number of changes. */
export function createLlmClient(settings: LlmSettings): DescribeChanges {
  const model = createChatModel(settings);
  const groupModel = createChatModel(settings, groupFormat(settings.api));

  const describeOne = async (change: ChangeToDescribe): Promise<LlmResult> => {
    const answer = await model.invoke([
      new SystemMessage(SYSTEM_MESSAGE),
      new HumanMessage(singleChangeMessage(change)),
    ]);
    const problem = answerProblem(answer);
    const usage = tokenUsage(answer);
    if (problem) return { kind: "unusable", error: problem, usage };
    const texts = new Map([[change.changeId, validSummary(change, answer.text)]]);
    return { kind: "answered", texts, model: settings.model, usage };
  };

  const describeGroup = async (changes: readonly ChangeToDescribe[]): Promise<LlmResult> => {
    const answer = await groupModel.invoke([
      new SystemMessage(GROUP_SYSTEM_MESSAGE),
      new HumanMessage(groupMessage(changes)),
    ]);
    const usage = tokenUsage(answer);
    const problem = answerProblem(answer);
    if (problem) return { kind: "unusable", error: problem, usage };
    const summaries = readGroupAnswer(answer.text);
    if (!summaries) {
      const start = answer.text.slice(0, 200);
      return { kind: "unusable", error: `The answer does not have the requested form: ${start}`, usage };
    }
    const texts = new Map(
      changes.map((change) => {
        const entries = summaries.filter((entry) => entry.changeId === change.changeId);
        const [entry] = entries;
        const belongsToChange = entries.length === 1 && entry?.competitorId === change.competitorId;
        return [change.changeId, belongsToChange ? validSummary(change, entry.summary) : null];
      }),
    );
    return { kind: "answered", texts, model: settings.model, usage };
  };

  return async (changes) => {
    const [first] = changes;
    if (!first) throw new Error("There is nothing to describe");
    try {
      return changes.length === 1 ? await describeOne(first) : await describeGroup(changes);
    } catch (error) {
      return classifyError(error);
    }
  };
}

function answerProblem(answer: Pick<BaseMessage, "response_metadata" | "additional_kwargs">): string | null {
  const reason: unknown = answer.response_metadata["finish_reason"];
  // "incomplete" is the word of the Responses format.
  if (reason === "length" || reason === "incomplete") return "The answer was cut off";
  if (reason === "content_filter" || answer.additional_kwargs["refusal"]) return "The LLM refused to answer";
  return null;
}

function tokenUsage(answer: BaseMessage): TokenUsage | null {
  const usage = "usage_metadata" in answer ? Usage.safeParse(answer.usage_metadata) : null;
  if (!usage?.success) return null;
  return { inputTokens: usage.data.input_tokens, outputTokens: usage.data.output_tokens };
}

const Usage = z.object({ input_tokens: z.number(), output_tokens: z.number() });

/** Returns null when the text cannot be shown, or when it does not mention the new price. */
export function validSummary(change: ChangeToDescribe, text: string): string | null {
  const summary = storableText(text).trim();
  if (summary === "" || summary.length > MAX_SUMMARY_LENGTH) return null;
  const newPrice = change.fields.find((field) => field.field === "price")?.new;
  return newPrice === undefined || mentionsPrice(summary, newPrice) ? summary : null;
}

function mentionsPrice(summary: string, priceText: string): boolean {
  const price = parsePrice(priceText);
  switch (price.kind) {
    case "text":
      return true;
    case "free":
      return /\bfree\b/i.test(summary);
    case "amount": {
      const numbers = summary.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
      return numbers.some((number) => Number(number.replaceAll(",", "")) === price.amount);
    }
  }
}

/** Wrong key, no money left, wrong address, maintenance, or too many requests. No change is at fault. */
const UNAVAILABLE_STATUSES = new Set([401, 402, 403, 404, 429, 455]);

/**
 * Some providers, such as Kie.ai, answer errors with the status 200 and {"code": 401, "msg": "..."}.
 * This gives such answers their real status, so that they are not mistaken for a bad text.
 */
async function withRealStatus(response: Response): Promise<Response> {
  if (response.status !== 200) return response;
  const body = await response.text();
  const problem = HiddenError.safeParse(parseJson(body));
  if (!problem.success) return new Response(body, response);
  const { code, msg } = problem.data;
  return Response.json({ error: { message: msg } }, { status: code < 600 ? code : 500 });
}

function createFetch(extraBody: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const body = typeof init?.body === "string" ? parseJson(init.body) : null;
    const request = body === null ? init : { ...init, body: JSON.stringify({ ...body, ...extraBody }) };
    return withRealStatus(await fetch(input, request));
  };
}

const HiddenError = z.object({ code: z.number().int().min(400), msg: z.string(), choices: z.undefined().optional() });

function parseJson(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function classifyError(error: unknown): LlmResult {
  const message = error instanceof Error ? error.message : String(error);
  const status = httpStatus(error);
  if (status !== null) {
    if (UNAVAILABLE_STATUSES.has(status)) return { kind: "unavailable", error: `${status}: ${message}` };
    if (status >= 500 || status === 408) return { kind: "unclear", error: `${status}: ${message}` };
    return { kind: "unusable", error: `${status}: ${message}` };
  }
  const name = error instanceof Error ? error.name : "";
  if (/timeout|abort/i.test(`${name} ${message}`)) return { kind: "unclear", error: message };
  if (/connection|fetch failed|ECONN|ENOTFOUND/i.test(`${name} ${message}`)) {
    return { kind: "unavailable", error: message };
  }
  // An answer arrived, but it could not be read. LangChain throws when it does not have the requested form.
  return { kind: "unusable", error: message };
}

function httpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("status" in error)) return null;
  return typeof error.status === "number" ? error.status : null;
}
