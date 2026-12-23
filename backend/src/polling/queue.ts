import { Queue, type ConnectionOptions } from "bullmq";

export const POLL_QUEUE = "polls";

const MANUAL_PRIORITY = 1;
const NORMAL_PRIORITY = 2;

/** Only the id, so that a new application version can read jobs of an old one. */
export interface PollJob {
  competitorId: number;
}

export type PollQueue = Queue<PollJob>;

export interface DuePoll {
  competitorId: number;
  isManual: boolean;
}

export function redisConnection(url: string): ConnectionOptions {
  const { hostname, port, username, password, pathname, protocol } = new URL(url);
  return {
    host: hostname,
    port: Number(port || 6379),
    db: Number(pathname.slice(1) || 0),
    ...(username && { username: decodeURIComponent(username) }),
    ...(password && { password: decodeURIComponent(password) }),
    ...(protocol === "rediss:" && { tls: {} }),
  };
}

export function createPollQueue(connection: ConnectionOptions, name = POLL_QUEUE): PollQueue {
  return new Queue<PollJob>(name, {
    // Fail at once while Redis is away. PostgreSQL still knows what is due.
    connection: { ...connection, enableOfflineQueue: false },
    // A kept job would block the next one with the same id. PostgreSQL decides about retries.
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  });
}

/** Adds polls to the queue. BullMQ ignores those that are already in it. */
export async function enqueuePolls(queue: PollQueue, duePolls: readonly DuePoll[]): Promise<void> {
  if (duePolls.length === 0) return;
  await queue.addBulk(
    duePolls.map(({ competitorId, isManual }) => ({
      name: "poll",
      data: { competitorId },
      opts: { jobId: jobId(competitorId), priority: isManual ? MANUAL_PRIORITY : NORMAL_PRIORITY },
    })),
  );
  await Promise.all(
    duePolls.filter((poll) => poll.isManual).map((poll) => moveAhead(queue, poll.competitorId)),
  );
}

/** A manual check may already be waiting as a scheduled poll. */
async function moveAhead(queue: PollQueue, competitorId: number): Promise<void> {
  const job = await queue.getJob(jobId(competitorId));
  if (!job || job.priority === MANUAL_PRIORITY) return;
  // The job can start or finish at this moment. Then there is nothing left to move.
  await job.changePriority({ priority: MANUAL_PRIORITY }).catch(() => undefined);
}

function jobId(competitorId: number): string {
  return `poll-${competitorId}`;
}
