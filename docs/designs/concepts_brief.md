# CompetitorPulse

* **Author:** Robert
* **Date:** 2026-12-23
* **Status:** Revised after two rounds of independent review. The second round found no blockers, and its findings are included. Approved by the author.

## Overview

CompetitorPulse polls competitor listings from an unreliable HTTP source, stores the result of every poll, and asks an LLM to explain the changes that matter to a product manager. A small React UI shows the tracked competitors and the history of each one.

The assignment is in `instructions.md`. The provided source and mock LLM are in `files/`.

## The numbers that do not fit

| Requirement | Consequence |
| --- | --- |
| 6,000 competitors every 15 minutes | Needs 6.67 requests/s, or about 7.1 with retries. The source allows 5. |
| 5 requests/s | A full cycle takes at least 20 minutes. At a safe 4.5 requests/s it takes 22, or about 24 with retries. |
| 2,000 LLM calls per day | One call per competitor every 3 days on average. |
| 90 days of history | Up to 39 million polls at 5 requests/s, about 35 million at 4.5. |

**Answer:** the interval gives way. Every competitor is still polled about 60 times a day, the history is complete, and both limits hold. Meeting 15 minutes needs a source limit of about 8 requests/s, or no more than about 3,800 competitors.

## Goals vs. Non-Goals

* **In-Scope Goals:** stages 1 to 3 below.
* **Out-of-Scope Non-Goals:** authentication, organizations, notifications, visual design, automatic removal of competitors.

### Build order

1. **Working slice:** the API contract, rate-limited polling, history, change detection, one summary per call with the mock under the daily cap, a reason for every missing summary, the two React views, Docker Compose, migrations, and a first README.
2. **Hardening:** shared LLM calls, recovery after a crash, the repeat rule, the adaptive rate, and tests.
3. **The author's additions:** the 6,000-competitor load test, check status, manual checks, Langfuse, and the development simulator.
4. **Only if time allows:** deletion of old history, cloud deployment.

If time runs short, cut from the end of the list.

## Key Decisions & Staging for Next Steps

### Stack

TypeScript on Node.js 22, Fastify, PostgreSQL, Drizzle with drizzle-kit migrations, React with Vite, Redis with BullMQ. LangChain calls the LLM, and Langfuse optionally records those calls.

PostgreSQL is the source of truth. Redis holds only work in progress:

1. Redis runs as its own service, writes to disk, and never evicts keys, so the queue survives an application deployment.
2. On shutdown the application stops taking jobs and finishes the ones it started.
3. Every few seconds a dispatcher reads due polls from PostgreSQL and queues them. The "queued" mark expires, so a poll lost in a crash or with Redis becomes due again.
4. Finished and failed jobs are removed from BullMQ. Otherwise an old job with the same id would block the next poll.

### Poll outcomes

One snapshot is one poll. A field counts as received only if it is text that is not empty after cleaning. A missing, `null` or empty field is not received and is returned as `null`.

Each poll is judged in this order:

1. **Request:** a timeout, `5xx`, invalid body, or `200` without any usable field is `failed`.
2. **Presence:** `404` is `not_found`. Any other valid answer means the competitor is listed.
3. **Fields:** each received field is compared with its own last known value. The first value of a field is never a change.

| Case | `outcome` | `changed` | What the user reads | LLM |
| --- | --- | --- | --- | --- |
| First listing | `ok` | false | First snapshot | No |
| Nothing that matters changed | `ok` | false | No change | No |
| Change that matters | `ok` | true | Summary, or why it is missing: pending, daily cap, LLM unavailable, failed, skipped, tracking stopped | Yes |
| Only a repeated text switch | `ok` | false | Alternates between known texts | No |
| Some fields missing | `incomplete` | By the received fields | Which fields are missing, and a summary if a received field changed | Only on a change |
| Was listed, now `404` | `not_found` | true | No longer listed | No |
| Still `404` | `not_found` | false | Still not listed, or not found at the source yet | No |
| Returned, nothing else changed | `ok` or `incomplete` | true | Listed again, unchanged | No |
| Returned with a change | `ok` or `incomplete` | true | As for a change that matters | Yes |
| Request failed | `failed` | false | Check failed, with the cause | No |

Fixed texts for a real change ("No longer listed", "Listed again, unchanged") are returned in `summary`. In every other case without an LLM text, `summary` is `null` and a separate reason explains why.

If a repeated switch arrives together with a real change, the user sees both, but only the real change is sent to the LLM.

A `429` is not a poll result. It creates no row, and the poll is queued again. A failed poll never changes whether a competitor counts as listed.

### Polling

1. Each competitor's next check time is stored in PostgreSQL. A dispatcher queues small batches, most overdue first, and marks them as queued.
2. Queue order is manual check, first poll, retry, scheduled poll. When scheduled polls are also due, at most half of a dispatched batch is first polls and retries. At most 50 manual checks can wait at once.
3. The rate limiter is shared by all workers and releases one request about every 222 ms. Up to 50 requests can be in flight, so slow responses do not lower the rate.
4. After a `429`, all polling waits for `Retry-After`, then continues at a lower rate that recovers slowly. This covers a source with a lower limit than expected.
5. Requests time out after 10 seconds. A failed or incomplete poll gets one retry after about a minute, with its own row, unless a scheduled poll comes sooner. A `404` is not retried, and neither is a field that was already missing last time.
6. The source URL, interval, rate, timeouts and daily LLM cap are configurable. The production interval is 15 minutes. Docker Compose uses 30 seconds, because the provided source changes every 2 minutes.

### Tracking

1. Adding an id returns `201` without calling the source. Adding a tracked id again returns `200`. The new competitor is polled soon.
2. An id that was never found stays tracked with a clear label. The source gives the same answer for an unknown id and a temporarily missing one.
3. Ids are trimmed, limited in length and always URL-encoded. Empty ids, `.` and `..` are rejected, because they change the request path. Names built into JavaScript objects, such as `constructor`, are rejected because they crash the provided source.
4. Removal hides the competitor, stops polling and cancels waiting summaries. A poll in progress is discarded. Adding the id again restores its history and returns `201`. The first poll after that starts a new baseline, so old differences are not reported as news.

### What counts as a change

1. Text is compared after decoding HTML entities, collapsing whitespace and trimming. Unknown fields are ignored, including the promotional banner.
2. Prices are compared as amount, currency and unit. A per-seat price differs from a flat price.

| Part | Accepted forms |
| --- | --- |
| Currency | `$`, `€`, `£`, or any three-letter code, before the amount |
| Amount | With or without decimals: `29`, `29.00` |
| Period | Month (`/mo`, `/ month`, `per month`), year (`/yr`, `/ year`, `per year`), or per seat per month (`/seat/mo`, `/ seat / month`, `per seat per month`) |
| Free | `Free`, `Free forever`, or an amount of 0. Currency and period are ignored. |
| Anything else | The cleaned text is compared |

3. Any difference in title or price matters. A percentage is shown only when currency and unit match and the old price is above zero.
4. A tagline or description change matters, including the first return to the old text. The same switch (from the same old text to the same new text) within 7 days of the last reported one is not reported again. The rule applies to each field separately, and the baseline always advances.
5. For an incomplete listing, received fields are compared, and missing ones keep their last known value.
6. The baseline is cleaned again with the current rules before each comparison, so a fix to the rules does not look like a change.

Expected result for the sample `north-analytics`: two reported tagline changes, then three repeats, then one reported description change.

### History

1. `competitors`: tracking state, next check time, last check, last success, last change, and the current baseline.
2. `listing_versions`: the listing as received, unique per competitor by its cleaned content. Repeated content is stored once. The API returns cleaned text and one standard price format, not the exact formatting of each poll.
3. `polls`: one small row per poll, pointing to a version.
4. `changes`: field differences, summary and summary state. At most one per poll.
5. `llm_usage`: reserved calls per UTC day.
6. Saving a poll locks the competitor row and reads the baseline again, so a job that runs twice cannot create two changes.
7. The snapshots endpoint returns a plain array, newest first, 100 by default, with `limit` and `before` for older ones. A "changes only" filter keeps old changes easy to find.

### Summaries

Code does everything that has an exact answer: cleaning, comparison, differences and fixed texts. The LLM only words the changes that matter.

1. The poll and the pending change are saved before any LLM call. The exact field differences are always visible.
2. Every attempt reserves one unit of the daily cap in the database first. Automatic retries in the LLM client are off, so no call escapes the count.
3. A timer starts one LLM call per minute, and only one call runs at a time in the whole system. It reads waiting changes from PostgreSQL in the order below. A quiet minute makes no call. This needs at most 1,440 calls a day. When a full group is still waiting, spare calls are used at once, as long as more calls are left than minutes in the day. The count in PostgreSQL is the actual guarantee.
4. One call describes up to 20 changes, which leaves room for 28,800 a day. Each field is limited in length, and a limit on estimated tokens protects against unusually long listings. All limits are configurable. Models can read up to about 1 million tokens but write far fewer, and every change needs its own text. At an estimated 300 input and 60 output tokens per change, a full call uses about 6,000 and 1,200. If all 6,000 competitors change at once, the summaries take about 5 hours at one call a minute, or under 2 hours with spare calls, with price changes first. A smaller group was chosen over a faster one because long lists make mix-ups more likely. A real model must confirm the estimates.
5. Each entry in the answer returns the change id, the competitor id and a text. Code checks both ids, and for a price change it checks that the new amount appears in the text. This makes mix-ups less likely but cannot exclude them, so the exact differences are always shown.
6. Problems are handled by type:
   * **LLM unavailable** (no connection, timeout, `5xx`, `429`): the changes wait at least 60 seconds and no attempt is counted against them. The group size stays the same. The user sees "LLM unavailable".
   * **Unusable answer** (refusal, cut-off, invalid format, other `4xx`): one attempt is counted for each change, and these changes are sent in groups of 5, because nothing shows which one caused the problem.
   * **One bad entry:** the valid texts are saved, and the bad one joins the next call of normal size. A third and last attempt is always sent alone.
   * A change is marked as failed after 3 counted attempts. Repeats use the normal timer and never add extra calls.
   * If the cap is reached, changes wait for the next UTC day. Without a summary after 48 hours, a change is marked as skipped.
   Waiting changes are described in this order, oldest first within each level:
   1. The price changed, including a change to or from Free, currency or billing period.
   2. The change was found by a manual check, because a user is waiting for it.
   3. A number changed in the title, tagline or description, such as a discount or a team size.
   4. Any other change that matters.

   Code finds changed numbers by comparing the numbers in the old and new text. A number that changed in the same field within the last 24 hours drops to level 4, so a counter such as "Trusted by 10,342 teams" cannot stay ahead of real news. This order affects only the summaries. Exact differences are always visible at once, and the poll order does not depend on it.
7. While the LLM is slow, the user sees "pending" and the exact differences. A call has a configurable timeout, and a timed-out call still counts toward the cap. Listing text is sent as data, and the answer is displayed as plain text.
8. For a price that returns to an earlier value, the prompt includes the last 5 prices. The LLM may call it a possible promotion but must not state a reason as fact.
9. LangChain provides the model client and checks the answer against a Zod schema with one entry per change id. Its automatic retries (6 by default) are set to 0. Its `batch()` method is not used, because it is documented as parallel calls, which would use up the daily cap. No agents or chains are needed.
10. The base URL, model and key are configurable for any provider with an OpenAI-compatible API. Docker Compose uses the provided mock by default.
11. One setting selects the mode. It is never guessed from the URL. The single mode sends one change per call, expects plain text and has a short interval. It is the Docker Compose default, because the provided mock returns one text per request. The shared mode is for real models. The README must say that the default demo does not show shared calls.
12. Langfuse records each call: prompt, answer, duration, tokens, cost where available, number of changes and failures. It is on only when its keys are set. Polling and summaries must work the same without it or when it is unreachable. The daily cap is counted in PostgreSQL, never in Langfuse.
13. Langfuse is used through its cloud service or an existing installation. It is not part of our Docker Compose, because its own Compose setup has seven services and needs at least 4 cores and 16 GB of memory.

### UI

1. **List:** add, remove, select and check now. Rows with recent changes come first. Each row shows the last check, the last check that received a listing, the current status, and a mark for a change detected in the last 24 hours.
2. **Timeline:** the fetched time, fields, differences, and summary or reason for each poll.
3. **Overall status:** the age of the oldest check, excluding ids that were never found, and the LLM calls used today.

### Development simulator

A small panel in the UI triggers situations that are hard to wait for: next listing version, source failure, incomplete listing, slow or failing LLM, an exhausted daily cap, and a restart of the sample data. It uses the control endpoints of the provided services, and its own route for the daily cap. The panel and its backend routes exist only when a development setting is on, and it is off by default.

### Proof

1. Tests cover every price format, incomplete and failed polls, `429`, disappearance and return, the repeat rule, the cap under parallel calls, grouping by token limits, shared LLM calls with missing or mixed-up answers, LLM calls with Langfuse missing or unreachable, and loss of Redis.
2. The load test runs 6,000 generated competitors with one version change and takes about 50 minutes. It covers polling only. It passes when every competitor is polled twice within 50 minutes and fewer than 1% of answers are `429`. The README reports the measured result.
3. The README also covers how to run and configure the system, the LLM used, the main decisions, what was left out, the AI tools used, and one place where the author changed the AI's proposal: one LLM call per change became one shared call per minute.

## Analysis

The first round of independent review raised 1 blocker, 26 major findings and 12 minor ones. The second raised no blockers, 16 major findings and 17 minor ones. Reviewers accepted the main approach: stretch the interval, save polls before any LLM call, detect changes in code, and reserve LLM calls before making them.

The largest gaps, now addressed above:

1. The result of a failed, incomplete or missing poll was undefined.
2. "Changed in the last 24 hours" and the configurable source URL were missing.
3. A crash between the database and Redis could leave a summary pending forever.
4. Without parallel workers, a cycle would take about 90 minutes instead of 22.
5. A 15-minute interval would miss almost every change in the provided source.
6. About 31 competitors with a constantly flipping price could use the whole LLM cap. Shared calls remove this problem.

## Alternatives Weighed

* **PostgreSQL as the only queue:** two reviewers recommended it, because about 5 jobs per second fit and there is one service fewer to run. The author chose BullMQ for its shared rate limit, priorities and retries, and because running work survives a deployment. PostgreSQL still decides what is due, so the cost is a second service and the dispatcher described under Stack.
* **Poll faster than the limit and rely on `429`:** rejected. It wastes requests and breaks the source's rule.
* **Poll some competitors more often:** deferred. The assignment gives no signal of importance, and everyone else would wait longer.
* **Detect promotions by keywords:** rejected. Price is its own field, and the source's banner rotates on every request regardless of the competitor.
* **One LLM call per change:** rejected. The cap counts calls, not text, so 6,000 changes in a day would not fit. The cost of sharing a call is a wait of up to a minute, and a risk that a text describes the wrong competitor.
* **Put everything into one very large call:** rejected. The output limit is reached long before 1 million input tokens, a long list makes missed or mixed-up entries more likely, and one failure repeats the whole request.
* **Call the LLM with plain HTTP instead of LangChain:** possible, and one dependency fewer. The author chose LangChain for schema checks and its ready connection to Langfuse.
* **Store a full listing with every poll, or store only changes:** rejected. The first repeats the same text millions of times. The second hides unchanged and failed polls.
* **Check that an id exists before adding it:** rejected. A slow source would block the user.

## Ideas for the README, Not Built

* **More signals:** investments, news, job openings and reviews.
* **Organizations and access control:** a competitor tracked by several teams would still be polled once.
* **Notifications:** a manager could react to a promotion without opening the UI.

## Remaining Risks

1. A deliberate return to an old tagline is not reported if the same switch was reported within 7 days. The timeline still shows the text.
2. A change that appears and disappears between two polls is never seen.
3. The scope is larger than the suggested 3 hours. The build order limits the damage.
4. A field that the source removes for good is shown as missing, not as a change.
5. The provided mock cannot test shared calls or schema checks. These need a test stub and one run with a real model.
