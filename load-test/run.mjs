// Adds all competitors, moves the source to its second version, and measures the result.
// Start the system first, as described in the README.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const COUNT = Number(process.env.COUNT ?? 6000);
const MINUTES = Number(process.env.MINUTES ?? 75);
const CHANGE_AT_MINUTE = Number(process.env.CHANGE_AT_MINUTE ?? 35);
const API = "http://127.0.0.1:3100";
const SOURCE = "http://127.0.0.1:4102";
const COMPOSE = ["compose", "-f", "docker-compose.yml", "-f", "load-test/docker-compose.load.yml"];

const post = async (url, body) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
};
const query = (sql) => {
  const args = [...COMPOSE, "exec", "-T", "postgres", "psql", "-U", "competitorpulse", "-Atc", sql];
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
};
const statusCounts = async () => (await (await fetch(`${SOURCE}/control/stats`)).json()).byStatus;

// The containers may still be starting.
for (let attempt = 0; ; attempt += 1) {
  const isReady = await fetch(`${API}/health`).then((response) => response.ok, () => false);
  if (isReady) break;
  if (attempt === 60) throw new Error("The API did not start within a minute");
  await sleep(1000);
}
await post(`${SOURCE}/control/reset`, {});
await post(`${SOURCE}/control/configure`, { versionIntervalSeconds: 0 });
const startedAt = Date.now();
const minute = () => (Date.now() - startedAt) / 60_000;

for (let index = 0; index < COUNT; index += 50) {
  const ids = Array.from({ length: Math.min(50, COUNT - index) }, (_, offset) => `company-${index + offset}`);
  await Promise.all(ids.map((id) => post(`${API}/api/competitors`, { id })));
}
console.log(`Added ${COUNT} competitors in ${Math.round(minute() * 60)} s`);

let hasChanged = false;
let lastSeen = minute();
while (minute() < MINUTES) {
  // Every step takes about a minute. A longer gap means that nothing ran in the meantime.
  if (minute() - lastSeen > 3) {
    const slept = Math.round(minute() - lastSeen);
    throw new Error(`The computer was asleep for about ${slept} minutes, so this run proves nothing. Start again.`);
  }
  lastSeen = minute();
  if (!hasChanged && minute() >= CHANGE_AT_MINUTE) {
    await post(`${SOURCE}/control/advance`, {});
    hasChanged = true;
    console.log("The source moved to the second version");
  }
  const [polls, covered] = query("select count(*), count(distinct competitor_id) from polls").split("|");
  console.log(`${minute().toFixed(1)} min: ${polls} polls, ${covered} competitors, ${JSON.stringify(await statusCounts())}`);
  const nextStop = hasChanged ? MINUTES : Math.min(CHANGE_AT_MINUTE, MINUTES);
  await sleep(Math.min(60_000, Math.max(100, (nextStop - minute()) * 60_000)));
}

if (minute() > MINUTES + 3) throw new Error("The computer was asleep, so this run proves nothing. Start again.");

// The time after the last poll counts too, so a competitor that is forgotten at the end is found.
const [firstCheck, longestGap] = query(`
  with checks as (
    select c.id, c.created_at, p.fetched_at from competitors c left join polls p on p.competitor_id = c.id
    union all select id, created_at, now() from competitors
  ), gaps as (
    select fetched_at - lag(fetched_at) over (partition by id order by fetched_at) as gap from checks
    where fetched_at is not null
  )
  select
    (select extract(epoch from max(coalesce(first, now()) - created_at)) / 60 from
      (select c.created_at, min(p.fetched_at) as first from competitors c
        left join polls p on p.competitor_id = c.id group by c.id) firsts),
    (select extract(epoch from max(gap)) / 60 from gaps)`)
  .split("|")
  .map(Number);
const wrongChanges = Number(
  query(`select count(*) from (select c.id from competitors c left join changes on changes.competitor_id = c.id
    group by c.id having count(changes.id) <> 1) wrong`),
);
const statuses = await statusCounts();
const requests = Object.values(statuses).reduce((sum, value) => sum + value, 0);
const limited = ((statuses[429] ?? 0) / requests) * 100;

const results = [
  ["Longest wait for the first check", `${firstCheck.toFixed(1)} min`, firstCheck <= 30],
  ["Longest wait between two checks", `${longestGap.toFixed(1)} min`, longestGap <= 25],
  ["Competitors without exactly one change", String(wrongChanges), wrongChanges === 0],
  ["Share of 429 answers", `${limited.toFixed(2)}%`, limited < 1],
];
console.log(`\n${requests} requests in ${minute().toFixed(1)} min: ${JSON.stringify(statuses)}`);
for (const [name, value, isGood] of results) console.log(`${isGood ? "PASS" : "FAIL"}  ${name}: ${value}`);
if (results.some(([, , isGood]) => !isGood)) process.exitCode = 1;
