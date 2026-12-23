# Stage 8: Intermediate Zoom Out

Target: `docs/designs/competitorpulse.md`. Condensed record. 0 Blockers, 7 Majors, 3 Nits.

| Finding | Decision |
| --- | --- |
| 1. Replace the reserve formula with a minimum time between calls | Accepted |
| 2. Replace group sizes 20, 5 and 1 with "send alone" | Accepted |
| 3. One claim for the running call instead of a claim on every change | Accepted |
| 4. Remove the API's connection to Redis | Not accepted: the author asked for it, with PostgreSQL as the fallback |
| 5. Remove `queued_until`, because BullMQ already ignores duplicates | Accepted |
| 6. Remove the adaptive rate | Not accepted: the assignment is evaluated with different source settings, so a lower limit is likely. It stays in stage 2 |
| 7. Remove `LLM_MODE`. The number of changes decides the format | Accepted |
| 8. Remove the 24-hour demotion, the price history and the input token limit | Accepted except the price history, which the author asked for |
| 9. Simplify manual check limits and results | Accepted |
| 10. Remove simulator actions that change the LLM count | Not accepted: the author approved showing the cap in the simulator |
