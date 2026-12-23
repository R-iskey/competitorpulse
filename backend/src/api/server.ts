import { existsSync } from "node:fs";
import fastifyCompress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import { sql } from "drizzle-orm";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import { checkRoutes } from "./checks.js";
import { competitorRoutes, type AnnouncePolls } from "./competitors.js";
import { devRoutes, type DevSettings } from "./dev.js";
import { ApiError } from "./errors.js";
import { modelRoutes, type ModelPrice } from "./models.js";
import { snapshotRoutes } from "./snapshots.js";
import { statusRoutes, type StatusSettings } from "./status.js";

/** An id of 200 characters can take 9 characters each when it is encoded. */
const MAX_ENCODED_ID_LENGTH = 1800;

export interface ServerOptions {
  db: Database;
  announce: AnnouncePolls;
  dailyCap: number;
  status: Omit<StatusSettings, "dailyCap" | "hasDevTools" | "hasMockLlm">;
  /** The configured models, to show their cost. */
  models?: ModelPrice[];
  /** The simulator exists only when this is given. */
  dev?: DevSettings | undefined;
  /** The built frontend. Left out when it does not exist, for example in tests. */
  staticFolder?: string;
  isLogging?: boolean;
}

export async function createServer(options: ServerOptions): Promise<FastifyInstance> {
  const { db, announce, dailyCap, status, models = [], dev, staticFolder, isLogging = false } = options;
  const app = Fastify({
    logger: isLogging,
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: { maxParamLength: MAX_ENCODED_ID_LENGTH },
  });

  // Some clients send this content type with every request, also with an empty DELETE.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body: string, done) => {
    if (body === "") done(null, undefined);
    else void parseJson(request, body, done);
  });
  await app.register(fastifyCompress);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ error: { code: "invalid_request", message: "The request could not be read." } });
    }
    request.log.error({ err: error }, "Request failed");
    return reply
      .code(500)
      .send({ error: { code: "internal_error", message: "Something went wrong. Please try again." } });
  });

  app.get("/health", async () => {
    await db.execute(sql`select 1`);
    return { status: "ok" };
  });
  competitorRoutes(app, db, announce);
  snapshotRoutes(app, db, dailyCap);
  checkRoutes(app, db, announce);
  modelRoutes(app, db, models);
  statusRoutes(app, db, {
    ...status,
    dailyCap,
    hasDevTools: dev !== undefined,
    hasMockLlm: Boolean(dev?.mockLlmUrl),
  });
  if (dev) devRoutes(app, db, dev, dailyCap);
  if (staticFolder && existsSync(staticFolder)) {
    await app.register(fastifyStatic, { root: staticFolder });
  }
  return app;
}
