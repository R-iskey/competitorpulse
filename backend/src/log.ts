import type { FastifyBaseLogger } from "fastify";

/** The part of the logger that the application uses. */
export type Logger = Pick<FastifyBaseLogger, "info" | "warn" | "error">;
