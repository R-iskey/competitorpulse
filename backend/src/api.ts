import { fileURLToPath } from "node:url";
import { createAnnouncer } from "./api/announce.js";
import { createServer } from "./api/server.js";
import { llmModels, loadConfig } from "./config.js";
import { connectDatabase } from "./db/client.js";
import { createPollQueue, redisConnection } from "./polling/queue.js";
import { createAdaptiveRate, readRate } from "./polling/rate.js";
import { onShutdown } from "./shutdown.js";

/** The name of the provided mock in docker-compose.yml. */
const MOCK_MODEL = "mock-llm";

const config = loadConfig();
const { db, close } = connectDatabase(config.DATABASE_URL, (error) => {
  app.log.error({ err: error }, "Database connection lost");
});
const connection = redisConnection(config.REDIS_URL);
const queue = createPollQueue(connection);
const rate = createAdaptiveRate(queue, connection, config.SOURCE_REQUESTS_PER_SECOND);
queue.on("error", (error) => {
  app.log.warn({ err: error }, "Redis is not available");
});

const app = await createServer({
  db,
  announce: (ids, isManual) => createAnnouncer(queue, app.log)(ids, isManual),
  dailyCap: config.LLM_DAILY_CAP,
  status: {
    intervalSeconds: config.POLL_INTERVAL_SECONDS,
    requestsPerSecond: config.SOURCE_REQUESTS_PER_SECOND,
    readRate: () => readRate(queue, rate),
  },
  models: llmModels(config),
  dev: config.DEV_TOOLS
    ? { sourceUrl: config.LISTING_SOURCE_URL, mockLlmUrl: config.LLM_MODEL === MOCK_MODEL ? config.LLM_BASE_URL.replace(/\/v1$/, "") : null }
    : undefined,
  staticFolder: fileURLToPath(new URL("../../frontend/dist", import.meta.url)),
  isLogging: true,
});

onShutdown(app.log, async () => {
  await app.close();
  await Promise.all([rate.close(), queue.close()]);
  await close();
});
await app.listen({ host: "0.0.0.0", port: config.PORT });
