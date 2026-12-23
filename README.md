# CompetitorPulse

Tracks competitor listings, stores every check, and uses an LLM to explain in plain English what changed.

## Run it

You need Docker.

```bash
docker compose up --build
```

Open http://localhost:3000 and add `acme-crm`, `north-analytics`, `ferry-pay`, `lumen-docs` or `orbit-hr`.

The provided source moves to a new version every 2 minutes and stops after about 14 minutes. To see everything without waiting, start with the simulator:

```bash
DEV_TOOLS=true docker compose up --build
```

It adds a panel that moves the source to the next version, makes the source or the LLM fail, uses up the daily cap, and starts the sample again. It works only with the provided services.

### Use another source or LLM

Every setting can come from the shell or from a `.env` file. See `.env.example`.

```bash
LISTING_SOURCE_URL=http://host.docker.internal:5000 docker compose up
```

If your own instance uses port 4002 or 4001, move the bundled ones out of the way:

```bash
LISTING_SOURCE_PORT=14002 LISTING_SOURCE_URL=http://host.docker.internal:4002 docker compose up
MOCK_LLM_PORT=14001 LLM_BASE_URL=http://host.docker.internal:4001/v1 docker compose up
```

`host.docker.internal` reaches a service on your own machine. `localhost` would point into the container.

**LLM:** by default the system uses the provided mock LLM server. It returns one text per request, so each change gets its own call. A real model with an OpenAI-compatible API can describe up to 20 changes in one call. In `.env`:

```dotenv
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=<model name>
LLM_API_KEY=<key>
LLM_GROUP_SIZE=20
LLM_MIN_SECONDS_BETWEEN_CALLS=45
LLM_TIMEOUT_MS=45000
```

### Compare two models

Set a second model, and every call goes to one of the two at random. This needs no extra calls, so the daily cap is not affected. After a failure of one model, the next call goes to the other. In `.env`:

```dotenv
LLM_BASE_URL=https://api.kie.ai/gemini-3-8-flash-openai/v1
LLM_MODEL=gemini-3-8-flash-openai
LLM_API_KEY=<key>
LLM_INPUT_PRICE=0.225
LLM_OUTPUT_PRICE=1.125
LLM_B_BASE_URL=https://api.kie.ai/codex/v1
LLM_B_MODEL=gpt-5-6-luna
LLM_B_API=responses
LLM_B_REASONING_EFFORT=low
LLM_B_INPUT_PRICE=0.10
LLM_B_OUTPUT_PRICE=0.60
LLM_GROUP_SIZE=20
LLM_MIN_SECONDS_BETWEEN_CALLS=45
LLM_TIMEOUT_MS=45000
```

Users rate summaries with a thumb up or down, without seeing which model wrote them. "Compare models" in the UI shows usable summaries, time, tokens, cost and ratings for each model.

To send the same 20 difficult changes to both models once, outside the application (this costs less than a cent):

```bash
npm run compare-models -w backend
```

It reads the same settings from `.env` or the shell. The set has similar names, prices that cannot be compared, a price that returned, and a listing that tries to give instructions to the model.

First results from 2026-12-23, one call each, so they show that both work and not which one is better:

| | Gemini 3.8 Flash | GPT-5.6 Luna |
| --- | --- | --- |
| Usable summaries | 20 of 20 | 20 of 20 |
| Time for 20 changes | 20.4 s | 12.8 s |
| Cost for 20 changes | $0.0034 | $0.0009 |

The Gemini result is from a slightly earlier prompt. Its provider was down for the rest of that day, which also showed that the application continues with the other model.

**Langfuse (optional):** set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` to record every LLM call. Everything works the same without it.

## How it works

```mermaid
flowchart LR
  UI[React UI] --> API
  API --> PG[(PostgreSQL)]
  API -.-> Redis[(Redis)]
  Worker --> PG
  Worker <--> Redis
  Worker --> Source[Listing source]
  Worker --> LLM
```

The API and the worker are one image with two commands. PostgreSQL is the source of truth. Redis holds the BullMQ queue and the shared rate limit, and can be lost without losing data.

## The numbers do not fit together

6,000 competitors every 15 minutes need 6.67 requests per second. The source allows 5.

**The interval gives way.** We send 4.5 requests per second, so a full round takes 22 to 24 minutes. Every competitor is still checked about 60 times a day, no history is dropped, and both external limits hold. Meeting 15 minutes needs a limit of about 8 requests per second, or no more than about 3,800 competitors.

The LLM cap of 2,000 calls allows one call per competitor every 3 days. The cap counts calls, not text, so waiting changes share a call. With one call every 45 seconds and up to 20 changes in each, there is room for more than 6,000 changes a day.

## Main decisions

| Question | Decision | Considered instead |
| --- | --- | --- |
| What is a change? | Any difference in title, tagline, price or description after cleaning. `$29/mo` and `USD 29 per month` are equal | Comparing the raw response, which changes on every request |
| Alternating taglines | The first switch in each direction is reported. The same switch within 7 days is not | Reporting every switch, which would hide real news |
| Incomplete listing | Received fields are compared. Missing ones keep their last known value | Treating a missing field as removed |
| Unknown id | Accepted and shown as "Not found at the source yet", because the source answers the same way for a missing competitor | Rejecting it, which would also block competitors that are away for a while |
| Competitor disappears | One change with a fixed text, without the LLM | An LLM call for a text that never varies |
| Rate limit | One shared limiter releases evenly spaced requests. A `429` pauses all polls and lowers the rate, which then recovers slowly | A limit per process, or relying on `429` |
| LLM problems | The poll is saved first. The exact differences are always visible, with the reason why there is no summary | Waiting for the LLM before saving |
| Daily cap | Each call is counted in PostgreSQL before it is sent. Library retries are off | Counting successful calls only |
| Order of summaries | Prices, manual checks, numbers in the text, then the rest | First come, first served |
| History | One small row per check. Listing text is stored once per version | A full copy per check: about 35 million copies in 90 days |
| Queue | BullMQ, for its limiter and pause | PostgreSQL alone. It would handle this load with one service fewer |

The full design with its alternatives and risks is in `docs/designs/competitorpulse.md`, and the reviews of it are in `docs/reviews/`.

## What real models taught us

* **A schema is not a guarantee.** The provider accepted our JSON schema for Luna and ignored it. The form is now also described in the message, the JSON is read whatever stands around it, and every id and price is checked in code.
* **Errors can look like success.** Kie.ai answers an expired key with the status 200. Such answers get their real status before they are handled. Otherwise they would count as bad summaries.

## Not built

* Login, organizations and notifications. The assignment asks for one internal user.
* Deletion of old history. Everything is kept, so 90 days are covered, but the table grows by about 390,000 rows a day at full size.
* Cloud deployment. It would need a login first, because anyone could otherwise use the paid LLM.
* Other signals, such as news, investments or job openings.

## Development

You need Node.js 22.13 or later and Docker.

```bash
npm ci
npm run test:services
npm test
npm run lint
npm run typecheck
```

The tests use a real PostgreSQL and Redis, on ports 55432 and 56379.

### Load test

It runs 6,000 competitors for 75 minutes in a separate system with its own data. It needs Docker Compose 2.24.4 or later:

```bash
node load-test/generate-fixtures.mjs
docker compose -f docker-compose.yml -f load-test/docker-compose.load.yml up -d --build
node load-test/run.mjs
docker compose -f docker-compose.yml -f load-test/docker-compose.load.yml down -v
```

It measures the longest wait for the first check and between two checks, the detected changes, and the share of `429` answers.

## AI tools

* **Claude Code** wrote the design and the code with the author, using the [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model): the design is discussed first, and reviewers without that context then look for gaps.
* **Codex** reviewed the finished design independently.

**One place where the author changed the AI's proposal:** the AI planned one LLM call per change and showed plain differences once the cap was used up. The author pointed out that the cap counts calls, not text. Changes now share calls, and a day in which all 6,000 competitors change fits the cap.
