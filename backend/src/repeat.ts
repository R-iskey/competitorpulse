import type { Logger } from "./log.js";

export interface Repeating {
  /** Waits for the current run to finish. */
  stop: () => Promise<void>;
}

/** Runs a task again and again. The next run starts only after the previous one has ended. */
export function repeat(
  name: string,
  everyMs: number,
  task: (isStopped: () => boolean) => Promise<void>,
  log: Logger,
): Repeating {
  let isStopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current = Promise.resolve();
  const run = async () => {
    try {
      await task(() => isStopped);
    } catch (error) {
      log.error({ err: error }, `${name} failed`);
    }
    if (!isStopped) timer = setTimeout(start, everyMs);
  };
  const start = () => {
    current = run();
  };
  start();
  return {
    stop: async () => {
      isStopped = true;
      clearTimeout(timer);
      await current;
    },
  };
}
