import type { Logger } from "./log.js";

/** Less than the stop period in docker-compose.yml, which is 60 seconds. */
const DEADLINE_MS = 50_000;

/** Runs the cleanup once when the process is asked to stop. A second signal stops it at once. */
export function onShutdown(log: Logger, cleanup: () => Promise<void>): void {
  let isStopping = false;
  const stop = (signal: string) => {
    if (isStopping) process.exit(1);
    isStopping = true;
    log.info({ signal }, "Stopping");
    // For example, a job cannot finish while Redis is away.
    setTimeout(() => {
      log.error({}, "Stopping took too long");
      process.exit(1);
    }, DEADLINE_MS).unref();
    cleanup().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error({ err: error }, "Stopping failed");
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
