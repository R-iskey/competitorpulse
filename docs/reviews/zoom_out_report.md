# Stage 5: Initial Zoom Out Review

Target: `docs/designs/competitorpulse.md`. Reviewers: zoom-out, inventive catalyst. This is a condensed record of their findings.

## Zoom out: changes requested (0 Blockers, 6 Majors, 5 Nits)

1. **Major, "Build Order":** stage 1 claims goals that need stage 2. False tagline changes need the repeat rule, "important changes first" needs the priority order, and most tests come too late. Move the repeat rule, price-first order and core tests into stage 1.
2. **Major, "Build Order":** the scope is too large for about 3 hours, and stage 3 cannot be cut cleanly because manual checks already appear in the schema, the priorities and the required journeys.
3. **Major, "Poll Queue", "PostgreSQL as the only queue":** Redis and BullMQ add more coordination than they remove. The stated reason is weak, because PostgreSQL already provides recovery and order. Prefer one PostgreSQL worker loop, or state the real reason and the full cost.
4. **Major, "Summary Queue":** too many policies: three group sizes, spare calls, four priorities with demotion, 48-hour skip, two modes. The summary queue holds one job and can be a plain timer. The shared path cannot run against the mock.
5. **Major, "Plain HTTP instead of LangChain":** the official OpenAI client is not considered. LangChain adds a risk of hidden retries to the hard cap.
6. **Major, "Simulator":** duplicates the control endpoints of the provided services and ties the application to them. Use documented commands instead.
7. **Nit, "Rate":** the adaptive rate may be unnecessary, because the pause after a `429` already works.
8. **Nit, "Change Detection":** say what is stored when a competitor returns with a new price.
9. **Nit, "Configuration":** changing from the mock to a real model needs several linked settings.
10. **Nit, altitude:** tuning values hide the main decisions.
11. **Nit, "Verification Plan":** "each row of the poll outcome rules" refers to a table that the design does not contain.

## Inventive catalyst (2 Majors, 4 Nits)

1. **Major, "Summary Queue":** a timeout keeps the group size and counts no attempt. A group that is too slow, or a text that always causes a `5xx`, blocks everything behind it until the 48-hour skip. Lower the size after a timeout, and let other changes go first after any failure.
2. **Major, "PostgreSQL as the only queue":** same point as zoom-out finding 3. If BullMQ stays, the document should give the real reason.
3. **Nit, "Summary Queue":** the group size could follow the remaining budget, so quiet days use one call per change and the mock runs the same code.
4. **Nit, "Summary Queue":** check for waiting changes every few seconds instead of once a minute. The mock mode has no pacing rule and could use the whole cap in about 100 minutes.
5. **Nit, "Summary Queue":** lengthen the pause during an outage (1, 2, 5, 10 minutes) to save calls for the recovery.
6. **Nit, "Plain HTTP instead of LangChain":** same point as zoom-out finding 5.

## Confirmed

The polling numbers, PostgreSQL as the source of truth, saving polls before LLM work, a baseline per field, visible differences, and the separate API and worker.
