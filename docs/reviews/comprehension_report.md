# Stage 6: Comprehension Test

Target: `docs/designs/competitorpulse.md`, before the fixes that followed this stage. This is a condensed record. The reviewer could paraphrase every section, so there are no Blockers.

## What this proposes

A locally run service that repeatedly fetches competitor listings from one unreliable HTTP source, stores every poll in PostgreSQL, and compares four fields with a last known value per field. Differences that matter become `changes` rows, and an LLM turns them into short summaries. A Fastify API serves the React list and timeline. A separate worker does all source and LLM traffic. The source limit stretches the 15-minute interval to 22-24 minutes, and the LLM cap is met by sharing calls. If the LLM or Redis fails, history and exact differences stay visible.

## How the existing system works, per this document

There is no existing application. The assignment text and a `files/` folder must not change. The folder has a listing source and a mock LLM, and both run in Docker Compose. The mock can describe only one change per call.

## Findings: 13 Majors, 9 Nits

Majors: (1) source and mock contracts and the poll outcome table are missing; (2) a first listing can be read as "relisted"; (3) a return with changed fields has no defined form; (4) "Check now" for a competitor that is already queued; (5) build order contradicts the goals; (6) "no false changes" conflicts with the reported first tagline switches; (7) storage of polls with only a repeated switch; (8) price forms and the amount check; (9) budget reserve in single mode; (10) state per UTC day at midnight; (11) the simulator is not described; (12) loose API contracts; (13) conditions of the 25-minute goal.

Nits: removal must clear the attempt token; status mapping; "returning price"; who applies the 48-hour skip; raw text in snapshots; row estimate; group sizes against the setting; role of LangChain and Langfuse; stages against steps.
