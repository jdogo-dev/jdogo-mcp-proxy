#!/usr/bin/env node
// Replays the eight round 19 questions (a week of logs; hub scripts/bench/jdogo_4_0_live, TASKSET=logs) offline
// against one lens handle over every daily file, with the queries an agent would write. No model is involved: this
// checks that the answers are reachable in few calls before any paid agent run.
//
//   node scripts/replay-round19.js <folder holding app/*.jsonl> <logs_tasks.json> [--stream]
//
// --stream reads the files from disk (as when they do not fit in --max-memory-mb) with an 8 MB budget.
//
// The folder is written by make_lens_logs.py (seed 4401) in the hub; it is not committed.
"use strict";
const fs = require("fs");
const { Lens } = require("../dist/lens");

const [folder, tasksPath] = process.argv.slice(2).filter((a) => a !== "--stream");
const stream = process.argv.includes("--stream");
if (!folder || !tasksPath) { console.error("usage: replay-round19.js <lens_logs folder> <logs_tasks.json>"); process.exit(2); }
const tasks = Object.fromEntries(JSON.parse(fs.readFileSync(tasksPath, "utf8")).map((t) => [t.id, t]));
const lens = new Lens({ roots: [fs.realpathSync(folder)], maxFileBytes: 256 << 20, maxMemoryBytes: (stream ? 8 : 512) << 20, streamUnions: stream });
const FIVE = "status >= 500 and status <= 599";

let calls = 0;
const open = (query) => { calls++; return lens.call("lens_open", { path: "app/*.jsonl", ...(query ? { query } : {}) }); };
const first = open().text;
const handle = /ctx_[0-9a-f]{16}/.exec(first)[0];
console.log(stream ? (lens.isStreamed(handle) ? "read from disk (8 MB budget)\n" : "NOT STREAMED\n") : "in memory\n");
const ask = (expr) => {
  calls++;
  const r = lens.call("jdogo_ctx", { op: "query", handle, expr });
  if (r.isError) throw new Error(r.text);
  return JSON.parse(r.text);
};
/** The answer from lens_open with `query`: one call that opens and answers. */
const oneCall = (expr) => {
  const r = open(expr);
  if (r.isError) throw new Error(r.text);
  return JSON.parse(r.text.slice(r.text.indexOf("\n{", r.text.indexOf("Query: ")) + 1));
};

const plans = {
  logs_checkout_5xx_week: () => { const a = oneCall(`count where service = "checkout" and ${FIVE}`); return [a.value, a.verified]; },
  logs_top_5xx_service_day: () => { const a = oneCall(`top 1 group by service with count where ${FIVE} and _file = "app/2026-12-22.jsonl"`); return [a.value, a.verified]; },
  logs_rising_service: () => {
    // one checked query: 5xx per service per day from 2026-12-20; the agent picks the service that rises every day
    const a = oneCall(`top 50 group by service, _file with count where ${FIVE} and ts >= "2026-12-20"`);
    const days = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"];
    const by = new Map();
    for (const g of a.groups) by.set(`${g.group.service}|${g.group._file}`, g.value);
    const services = [...new Set(a.groups.map((g) => g.group.service))];
    const rising = services.filter((s) => {
      const counts = days.map((d) => by.get(`${s}|app/${d}.jsonl`) ?? 0);
      return counts.every((c, i) => i === 0 || c > counts[i - 1]);
    });
    if (a.groups.length < a.total_groups) return [null, `only ${a.groups.length} of ${a.total_groups} groups listed`];
    return [rising.length === 1 ? rising[0] : rising.join(","), a.verified];
  },
  logs_peak_hour: () => {
    const a = oneCall('top 1 group by hour(ts) with count where service = "payments" and ts >= "2026-12-23" and ts < "2026-12-24"');
    return [typeof a.value === "string" ? a.value.slice(11, 13) : null, a.verified];
  },
  logs_avg_latency_route: () => { const a = oneCall('avg(latency_ms) where route = "/api/pay"'); return [Math.round(a.value * 10) / 10, a.verified]; },
  logs_users_503_week: () => { const a = oneCall("count_distinct(user_id) where status = 503"); return [a.value, a.verified]; },
  logs_busiest_day: () => { const a = oneCall("top 1 group by _file with count"); return [String(a.value).replace(/^app\/|\.jsonl$/g, ""), a.verified]; },
  logs_payments_5xx_hour: () => { const a = oneCall(`count where service = "payments" and ${FIVE} and ts >= "2026-12-24T14:00:00" and ts < "2026-12-24T15:00:00"`); return [a.value, a.verified]; },
};

let right = 0, falsePass = 0, skipped = 0;
console.log("question                    expected   got        verified     calls");
for (const [id, plan] of Object.entries(plans)) {
  const before = calls;
  const [got, verified] = plan();
  const used = calls - before;
  const expect = tasks[id].expect;
  const ok = got !== null && String(got) === String(expect);
  if (got === null) skipped++;
  else if (ok) right++;
  else if (verified === "passed") falsePass++;
  console.log(`${id.padEnd(27)} ${String(expect).padEnd(10)} ${String(got ?? "-").padEnd(10)} ${String(verified).slice(0, 22).padEnd(12)} ${used}${ok ? "" : got === null ? "  (not yet)" : "  WRONG"}`);
}
console.log(`\n${right}/${Object.keys(plans).length} right, ${skipped} not yet answerable, ${falsePass} wrong answers marked passed; ${calls} calls in all (one open shared by the multi-query question)`);
process.exit(falsePass || right + skipped !== Object.keys(plans).length ? 1 : 0);
