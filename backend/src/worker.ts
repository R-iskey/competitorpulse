import { pino } from "pino";
import { llmModels, loadConfig } from "./config.js";
import { connectDatabase } from "./db/client.js";
import { createSourceClient } from "./listing/source-client.js";
import { batchSize, selectDuePolls } from "./polling/dispatcher.js";
import { startPollWorker } from "./polling/poll-worker.js";
import { createPollQueue, enqueuePolls, redisConnection } from "./polling/queue.js";
import { createAdaptiveRate } from "./polling/rate.js";
import { repeat } from "./repeat.js";
import { onShutdown } from "./shutdown.js";
import { createLlmClient } from "./summaries/llm-client.js";
import { createRandomChoice, describeWaitingChanges } from "./summaries/timer.js";
import { startTracing } from "./summaries/tracing.js";

const DISPATCH_EVERY_MS = 2000;
const SUMMARIES_EVERY_MS = 5000;
const RATE_RECOVERY_EVERY_MS = 60_000;

const config = loadConfig();
const log = pino();
const { db, close } = connectDatabase(config.DATABASE_URL, (error) => {
  log.error({ err: error }, "Database connection lost");
});
const connection = redisConnection(config.REDIS_URL);
const queue = createPollQueue(connection);
queue.on("error", (error) => {
  log.warn({ err: error }, "Redis is not available");
});

const rate = createAdaptiveRate(queue, connection, config.SOURCE_REQUESTS_PER_SECOND);

// Polling needs Redis, and must not use a rate that was stored with other settings.
// Summaries do not wait for either.
const pollWorker = rate.start().then(() => startPollWorker({
  db,
  queue,
  connection,
  log,
  fetchListing: createSourceClient({
    baseUrl: config.LISTING_SOURCE_URL,
    timeoutMs: config.SOURCE_TIMEOUT_MS,
  }),
  intervalMs: config.POLL_INTERVAL_SECONDS * 1000,
  sourceTimeoutMs: config.SOURCE_TIMEOUT_MS,
  requestsPerSecond: config.SOURCE_REQUESTS_PER_SECOND,
  concurrency: config.POLL_CONCURRENCY,
  rate,
}));
const rateRecovery = repeat("Rate recovery", RATE_RECOVERY_EVERY_MS, () => rate.recover(), log);

const dispatcher = repeat(
  "Dispatcher",
  DISPATCH_EVERY_MS,
  async () => {
    const size = batchSize(config.SOURCE_REQUESTS_PER_SECOND, DISPATCH_EVERY_MS);
    await enqueuePolls(queue, await selectDuePolls(db, new Date(), size));
  },
  log,
);

const tracing = startTracing(config);
const variants = llmModels(config).map((model) => ({
  model: model.model,
  describe: createLlmClient({ ...model, timeoutMs: config.LLM_TIMEOUT_MS, callbacks: tracing.callbacks }),
}));
const choose = createRandomChoice(variants);
const rules = {
  dailyCap: config.LLM_DAILY_CAP,
  minSecondsBetweenCalls: config.LLM_MIN_SECONDS_BETWEEN_CALLS,
  groupSize: config.LLM_GROUP_SIZE,
  timeoutMs: config.LLM_TIMEOUT_MS,
};
const summaries = repeat(
  "Summaries",
  SUMMARIES_EVERY_MS,
  (isStopped) => describeWaitingChanges({ db, rules, choose, log }, isStopped),
  log,
);

onShutdown(log, async () => {
  await Promise.all([dispatcher.stop(), rateRecovery.stop()]);
  // Both wait for the work that is running now.
  await Promise.all([pollWorker.then((worker) => worker.close()), summaries.stop()]);
  // One part that cannot close must not keep the others open.
  await Promise.allSettled([tracing.stop(), rate.close(), queue.close(), close()]);
});
log.info({ models: variants.map((variant) => variant.model) }, "Worker started");
