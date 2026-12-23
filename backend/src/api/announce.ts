import type { Logger } from "../log.js";
import { enqueuePolls, type PollQueue } from "../polling/queue.js";
import type { AnnouncePolls } from "./competitors.js";

const TIMEOUT_MS = 500;
/** With this many jobs waiting, only the dispatcher adds first polls, so that they do not displace scheduled ones. */
const BUSY_QUEUE = 50;

/** Adds urgent polls to the queue at once. Without Redis, the dispatcher finds them in PostgreSQL later. */
export function createAnnouncer(queue: PollQueue, log: Logger): AnnouncePolls {
  return async (competitorIds, isManual) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Redis did not answer in time"));
      }, TIMEOUT_MS);
    });
    const duePolls = competitorIds.map((competitorId) => ({ competitorId, isManual }));
    const add = async () => {
      const isBusy = !isManual && (await queue.getJobCountByTypes("wait", "prioritized")) >= BUSY_QUEUE;
      if (!isBusy) await enqueuePolls(queue, duePolls);
    };
    const adding = add();
    try {
      await Promise.race([adding, timeout]);
    } catch (error) {
      log.warn({ err: error }, "The poll will be queued by the dispatcher");
      adding.catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
  };
}
