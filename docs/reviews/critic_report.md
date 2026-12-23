# Stage 7: Critic Review

Target: `docs/designs/competitorpulse.md`, before the fixes that followed this stage. Condensed record. No Blockers.

## Architecture (6 Majors, 14 Nits)

Majors: (1) a price change whose call always times out can hold back all lower levels for 48 hours; (2) `queued_until` is never cleared, so early retries and the 30-second demo interval wait 5 minutes; (3) cutting values to 2,000 characters can remove the change itself; (4) `changePercent` for prices that cannot be compared; (5) several `429` answers from one burst can collapse the rate; (6) no estimate or limit for LLM input size.

Nits: status source; mock input order; alternating titles; a return with only a repeated switch; untrusted text in shared calls; the "11 seconds" claim; `Retry-After` maximum; one `404` means delisted; how waiting jobs are counted; null order in the index; snapshot limit; deletion may never be built; row counts; no risks section.

## Structure (5 Majors, 10 Nits)

Majors: (1) no risks section; (2) `llm_unavailable` read from the wrong table; (3) `/api/status` lacks the current rate; (4) the "11 seconds" claim; (5) a return with only a repeated switch.

## Writing (6 Majors, 6 Nits)

Majors: status source; what `LLM_MODE` sets; meaning of a completed poll; goal 1 is proven only by the load test; two row counts; BullMQ limiter called tested before it is.
