# Independent Review by Codex

Target: `docs/designs/competitorpulse.md`, after the EGM stages. Codex saw only the design, the assignment and the provided services.

## Decisions

| Finding | Decision |
| --- | --- |
| 1. Rate limit after a loss of Redis | Fixed: every worker carries the configured rate |
| 2. A call counted on one day and sent on the next | Not changed, decided by the author: a call counts for the day it was started. At most one call can cross midnight, because only one runs at a time |
| 3. A crash can lose an answer that was not saved | Goal reworded: a poll is complete when it is saved |
| 4. A suspended worker can send late | Not changed: the source allows bursts of 5 and a `429` loses nothing. Recorded as a risk |
| 5. `Retry-After` cut to 5 minutes | Fixed: respected up to 1 hour, and the rate can go lower |
| 6. First checks after adding 6,000 at once | Goal reworded: up to 30 minutes |
| 7. Load test does not prove coverage | Fixed: it measures the longest wait and the detected changes |
| 8. Life of the running call | Fixed: start and end are described as two transactions |
| 9. Token estimate is not a limit | Fixed: the model must accept 200,000 tokens |
| 10. Gaps in the timeline after a break | Fixed: everything that is open is reloaded |
| 11. Only 200 competitors can be browsed | Fixed: "Show more" |
| 12. Indexes for deletion | Fixed: added together with the deletion step |

## Original Report

Reviewed `design.md`, `instructions.md`, and the supplied services in full. No files were changed. Framework-version behaviour remains unverified: the directory contains no installed dependencies, lockfile, or framework documentation, and the review was restricted to these files.

1. **Blocker — API jobs can bypass rate-limit initialization**  
   **Section:** Poll Queue: “Before adding jobs, the dispatcher makes sure that the queue has a rate.”  
   **Failure:** Redis loses its data. Before the next dispatcher tick, the API accepts manual checks and directly enqueues jobs. Listening workers can activate those jobs before the dispatcher installs the limiter. With concurrency 50, this can immediately exceed the source’s five-request limit. The same race exists during startup.  
   **Fix:** Require limiter initialization before workers consume jobs, including after Redis recovery. Every enqueue path must share this initialization rule. Test API enqueueing immediately after Redis data loss.

2. **Blocker — Reservations do not enforce a cap on actual UTC-day starts**  
   **Section:** Summaries, steps 3–4: increment today’s count, commit, then call the LLM.  
   **Failure:** Configure the cap to one. A worker reserves that day’s call at `23:59:59`, then pauses before sending. It sends after midnight. Later, another call uses the new day’s available allowance. Two calls started on the new UTC day despite its cap of one. The result token does not prevent this.  
   **Fix:** Define admission against the actual send day. Reject or re-admit reservations that cross midnight, and conservatively charge uncertain cross-boundary sends against the following day. Define how a paused worker is prevented from sending an expired reservation.

3. **Major — A worker crash can permanently lose a completed poll**  
   **Section:** Goals 3; Poll worker steps 2–3; failure table: “Claims expire and the work is repeated.”  
   **Failure:** The source returns a changed listing. The worker dies before committing the poll. Before recovery, the listing reverts or advances. Repeating the request cannot recover the original response, so both the poll and potentially a real change disappear. PostgreSQL need not have been down.  
   **Fix:** Persist a poll-attempt record before fetching and expose interrupted attempts as an explicit unknown outcome. Narrow the no-loss guarantee to committed responses, or introduce durable response capture if retaining every received response is mandatory. The crash test must distinguish repeating a request from recovering its original result.

4. **Major — A job-start limiter does not fully specify HTTP-start pacing**  
   **Section:** Rate: “one job is released every 222 ms across all workers.”  
   **Failure:** Worker A activates a job and pauses before its HTTP request. Other workers continue activating and sending requests. A resumes just as another worker sends; the two source requests start together despite correctly spaced job activations. A longer pause can also outlive A’s PostgreSQL claim, allowing a replacement attempt before A sends.  
   **Fix:** Put rate admission immediately before the HTTP request, revalidate the attempt lease there, and define handling for delayed permits and expired claims. Test process suspension between activation, claiming, and sending. BullMQ’s exact limiter guarantees are unverified here.

5. **Major — Retry-After handling deliberately retries too early**  
   **Section:** Rate: “The longest wait is 5 minutes, even if the source asks for more”; minimum adaptive rate `0.5/s`.  
   **Failure:** The provided service accepts a rate setting of `0.001/s`. After consuming its token, it can return a valid Retry-After near 1,000 seconds. The design wakes after 300 seconds and requests again before the token exists. Its minimum configured rate also cannot converge to this source rate. This fails evaluation with supported settings.  
   **Fix:** Honour valid Retry-After values. Expose long pauses in status instead of overriding them. Allow the adaptive rate to fall below `0.5/s`, or require an appropriately configurable lower bound.

6. **Major — The 25-minute coverage promise fails during initial population**  
   **Section:** Goal 1; dispatcher’s half-share rule; configured interval of 900 seconds.  
   **Failure:** Add 6,000 competitors together at `4.5/s`. Around 900 seconds later, roughly 4,050 have received their first poll, and scheduled second polls start becoming due. If first polls receive half the remaining capacity, the other 1,950 first polls need roughly another 867 seconds. Some tracked competitors wait about 29 minutes for their first check, even without failures or manual traffic.  
   **Fix:** Define bootstrap coverage separately or schedule using a capacity-aware effective interval and oldest-check fairness. Do not start early competitors’ second polls at the expense of the promised first-check deadline.

7. **Major — The load test cannot prove the coverage goal**  
   **Section:** Verification Plan: “at least two polls for every competitor within 50 minutes.”  
   **Failure:** A competitor polled at minute one and minute 49 passes, despite a 48-minute gap. The test also accepts the bootstrap failure above. Counting poll rows does not establish coverage, successful listing coverage, or detection of the second fixture version.  
   **Fix:** Assert maximum per-competitor gaps, including add-to-first-poll time. Separately assert that every competitor observes the advanced version and produces the expected change. Include failure and retry cases.

8. **Major — The summary lease lifecycle is incomplete**  
   **Section:** Summaries, “Each run”; `llm_state`.  
   **Failure:** The algorithm creates a token and expiry but never explicitly updates `last_call_at` or clears the running token after completion. Implementing the stated steps literally either permits calls faster than 45 seconds when clearing the token, or keeps successful calls “running” until lease expiry. Result processing also has no explicit transaction covering summaries, attempts, cooldowns, and lease release.  
   **Fix:** Specify one admission transaction that updates `last_call_at`, count, and lease; then one token-conditional completion transaction that applies all results and releases the lease. Define expired-lease reclamation and stale completion behaviour explicitly.

9. **Major — Character limits do not establish a model token limit**  
   **Section:** Summary Size: “largest possible group has about 40,000 input tokens.”  
   **Failure:** This is an estimate using four characters per token, not an upper bound. Different fixtures containing non-English text, symbols, or token-dense identifiers can greatly exceed it. A valid group can overflow the selected model’s context and be split into single calls, consuming far more of the daily allowance and potentially expiring before completion.  
   **Fix:** Pack groups against the selected model’s token budget, reserving output and protocol overhead. Define deterministic truncation or splitting when one change alone exceeds that budget. Verify the selected provider’s structured-output method and context limits.

10. **Major — Timeline refreshing can leave permanent holes and stale summaries**  
    **Section:** UI: refresh only the newest page and merge by snapshot id.  
    **Failure:** With the Compose interval of 30 seconds, hide the page for an hour: around 120 polls arrive. Refresh retrieves only the newest 100. Merging leaves roughly 20 missing between the new page and the retained history. Loading older than the oldest retained row will not fetch that gap. Similarly, summaries completed for older retained pages never refresh.  
    **Fix:** Fetch incrementally after the newest known id until caught up, or invalidate and rebuild a contiguous range. Refresh retained pending summaries by id or through a change cursor.

11. **Major — The list UI cannot enumerate 6,000 competitors**  
    **Section:** UI: “up to 200 rows”; competitor-list API has `limit` but no pagination cursor.  
    **Failure:** Once more than 200 competitors are tracked, users cannot browse the remaining rows. Searching requires knowing enough of an omitted id; it does not provide the required competitor list or a way to discover every recent change.  
    **Fix:** Add stable cursor pagination and a UI control to browse all results, or render all returned competitors using virtualization.

12. **Major — Retention lacks indexes required by its deletion strategy**  
    **Section:** Tables; Step 4 retention.  
    **Failure:** At 35 million polls, deleting unreferenced listing versions requires finding references through `polls.version_id`, which has no index. PostgreSQL does not automatically create an index on the referencing side of a foreign key. Deleting many obsolete versions can therefore cause repeated scans of the poll table. Age-based poll deletion also lacks a supporting time index.  
    **Fix:** Add `polls(version_id)` and an index supporting bounded retention batches, such as `(fetched_at, id)`. Verify the actual deletion and orphan-detection queries with representative data and execution plans.

**Coding should wait until the rate-admission and UTC-cap blockers are resolved, and the crash-recovery and summary-lease rules are made explicit.**