#!/usr/bin/env node
// Data Lens joins at scale (design 4.5 section 8): customers, invoices and payments generated from a fixed seed
// (nothing committed), opened by the real `jdogo-mcp-proxy lens` server over stdio, asked reconciliation questions,
// and checked against answers computed in cents while the data was written. Also 30 JSONL log files grouped by hour.
//
//   npm run build
//   node scripts/benchmark-lens-join.js [--invoices 10000,100000,1000000] [--max-memory-mb 4096] [--logs 3000000]
//                                       [--duckdb-python <python with duckdb>] [--dir <dir>] [--keep] [--json <out>]
//                                       [--cap-heap]
//
// --cap-heap starts the server with Node's heap capped at --max-memory-mb (--max-old-space-size): a check that the
// limit holds, where each question must answer or refuse with a message, never run the process out of memory.
//
// An answer counts only when it is correct, complete and "passed". Peak memory is the server process's peak resident
// set (VmHWM in /proc/<pid>/status, Linux only), Node.js itself included (about 40 MiB idle). Each cell runs in a
// fresh process. DuckDB, when given, answers the same questions over the same files as a yardstick only.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

function parseArgs(argv) {
  const o = { capHeap: false, invoices: [10000, 100000, 1000000], maxMemoryMb: 4096, logs: 3000000, logMemoryMb: 200, duckPy: null, dir: null, keep: false, json: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--invoices") { o.invoices = v ? v.split(",").filter(Boolean).map(Number) : []; i++; }
    else if (a === "--max-memory-mb") { o.maxMemoryMb = Number(v); i++; }
    else if (a === "--logs") { o.logs = Number(v); i++; }
    else if (a === "--log-memory-mb") { o.logMemoryMb = Number(v); i++; }
    else if (a === "--duckdb-python") { o.duckPy = v; i++; }
    else if (a === "--dir") { o.dir = path.resolve(v); i++; }
    else if (a === "--json") { o.json = path.resolve(v); i++; }
    else if (a === "--keep") o.keep = true;
    else if (a === "--cap-heap") o.capHeap = true;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REGIONS = ["US-EAST", "US-WEST", "EU-WEST", "EU-NORTH", "APAC-SG", "APAC-JP", "LATAM-BR", "MEA-AE"];
const cents = (c) => (c / 100).toFixed(2);

/** A buffered line writer. */
function writer(file) {
  const fd = fs.openSync(file, "w");
  let buf = [];
  let size = 0;
  return {
    line(s) { buf.push(s); size += s.length; if (size > 1 << 20) this.flush(); },
    flush() { if (buf.length) fs.writeSync(fd, buf.join("\n") + "\n"); buf = []; size = 0; },
    close() { this.flush(); fs.closeSync(fd); },
  };
}

/** customers, invoices and payments for n invoices, and the exact answers (in cents). */
function generateJoin(dir, n) {
  fs.mkdirSync(dir, { recursive: true });
  const r = rng(4600 + n);
  const nc = Math.max(10, Math.floor(n / 10));
  const region = new Array(nc + 1);
  const cw = writer(path.join(dir, "customers.csv"));
  cw.line("id,name,region");
  for (let c = 1; c <= nc; c++) { region[c] = REGIONS[Math.floor(r() * REGIONS.length)]; cw.line(`${c},customer ${c},${region[c]}`); }
  cw.close();
  const iw = writer(path.join(dir, "invoices.csv"));
  const pw = writer(path.join(dir, "payments.csv"));
  iw.line("id,customer_id,amount,status");
  pw.line("id,invoice_id,amount,method");
  const want = { byRegion: {}, outstanding: 0, orphans: 0, orphanCents: 0, dupKeys: 0, dupRows: 0, openPaid: 0, payments: 0 };
  let pid = 0;
  const pids = [];
  const pay = (inv, amt) => {
    let id;
    if (pids.length && r() < 0.002) { id = pids[Math.floor(r() * pids.length)]; } else { id = `P${++pid}`; if (pids.length < 100000) pids.push(id); }
    pw.line(`${id},${inv},${cents(amt)},${r() < 0.6 ? "card" : "wire"}`);
    want.payments++;
    return id;
  };
  const idCount = new Map();
  const count = (id) => idCount.set(id, (idCount.get(id) ?? 0) + 1);
  for (let i = 1; i <= n; i++) {
    const inv = `INV-${String(i).padStart(8, "0")}`;
    const cust = 1 + Math.floor(r() * nc);
    const amt = 100 + Math.floor(r() * 500000);
    const open = r() < 0.4;
    iw.line(`${inv},${cust},${cents(amt)},${open ? "open" : "closed"}`);
    let paid = 0;
    const k = Math.floor(r() * 4); // 0 to 3 payments, 1.5 on average
    for (let q = 0; q < k; q++) {
      const a = 100 + Math.floor(r() * Math.max(1, amt / 2));
      count(pay(inv, a));
      paid += a;
    }
    if (open) want.openPaid += paid;
    want.outstanding += amt - paid;
    want.byRegion[region[cust]] = (want.byRegion[region[cust]] ?? 0) + amt - paid;
  }
  // orphans: payments for invoices that do not exist, and payments without an invoice
  const orphans = Math.max(5, Math.floor(n / 100));
  for (let q = 0; q < orphans; q++) {
    const a = 100 + Math.floor(r() * 10000);
    const inv = q % 5 === 0 ? "" : `INV-${String(n + 1 + q).padStart(8, "0")}`;
    count(pay(inv, a));
    want.orphans++;
    want.orphanCents += a;
  }
  iw.close();
  pw.close();
  for (const c of idCount.values()) if (c > 1) { want.dupKeys++; want.dupRows += c; }
  const bytes = ["customers.csv", "invoices.csv", "payments.csv"].reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0);
  return { want, bytes, customers: nc };
}

/** 30 JSONL files of requests over a week and the exact error counts per hour bucket (hour(ts): date and hour). */
function generateLogs(dir, lines) {
  fs.mkdirSync(dir, { recursive: true });
  const r = rng(4601);
  const per = Math.ceil(lines / 30);
  const hours = new Map();
  let errors = 0;
  const base = Date.UTC(2026, 11, 18);
  for (let f = 0; f < 30; f++) {
    const w = writer(path.join(dir, `app-${String(f + 1).padStart(2, "0")}.jsonl`));
    for (let i = 0; i < per; i++) {
      const t = base + Math.floor(r() * 7 * 86400000);
      const status = r() < 0.03 ? 500 + Math.floor(r() * 4) : 200;
      w.line(`{"ts":"${new Date(t).toISOString()}","service":"svc-${Math.floor(r() * 12)}","status":${status},"ms":${Math.floor(r() * 900)}}`);
      if (status >= 500) { errors++; const h = `${new Date(t).toISOString().slice(0, 13)}:00Z`; hours.set(h, (hours.get(h) ?? 0) + 1); }
    }
    w.close();
  }
  return { errors, hours, lines: per * 30, bytes: fs.readdirSync(dir).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0) };
}

// ------------------------------------------------------------------ the server

function peakRssMb(pid) {
  try { const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8")); return m ? Number(m[1]) / 1024 : null; } catch { return null; }
}

function rpcClient(child) {
  let buf = "", next = 1;
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  // a server that dies (out of memory) answers every pending call with an error instead of leaving it waiting
  child.on("exit", (code, signal) => {
    for (const [id, w] of waiting) { waiting.delete(id); w({ id, error: { message: `server exited (code ${code}, signal ${signal})` } }); }
    child.dead = true;
  });
  return (method, params) => new Promise((resolve) => {
    if (child.dead) { resolve({ error: { message: "server exited" } }); return; }
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function server(root, maxMemoryMb, fn, capHeap = false) {
  const cli = path.join(__dirname, "..", "dist", "cli.js");
  const child = spawn(process.execPath, [...(capHeap ? [`--max-old-space-size=${maxMemoryMb}`] : []), cli, "lens", "--root", root, "--max-memory-mb", String(maxMemoryMb), "--query-timeout-seconds", "300"], { stdio: ["pipe", "pipe", "inherit"] });
  const call = rpcClient(child);
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
  const baseMb = peakRssMb(child.pid);
  const tool = async (name, args) => {
    const t0 = process.hrtime.bigint();
    const r = await call("tools/call", { name, arguments: args });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const text = r.result ? r.result.content[0].text : JSON.stringify(r.error);
    return { ms, text, isError: !r.result || !!r.result.isError };
  };
  const out = await fn(tool);
  out.baseMb = baseMb;
  out.peakMb = peakRssMb(child.pid);
  out.crashed = !!child.dead;
  if (!child.dead) { child.stdin.end(); await new Promise((res) => child.on("exit", res)); }
  return out;
}

const payload = (text) => { try { return JSON.parse(text.slice(text.indexOf("{"))); } catch { return null; } };
const eqMoney = (got, wantCents) => typeof got === "number" && Math.round(got * 100) === wantCents;

const JOIN_QUERIES = [
  { id: "outstanding by region (3 tables)", expr: "top 10 group by customers.region with sum(invoices.amount - payments.amount) from invoices join customers on customers.id = invoices.customer_id left join totals(payments) on payments.invoice_id = invoices.id",
    check: (p, w) => Array.isArray(p.groups) && p.groups.length === Object.keys(w.byRegion).length && p.groups.every((g) => eqMoney(g.value, w.byRegion[g.group])) },
  { id: "outstanding total", expr: "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id", check: (p, w) => eqMoney(p.value, w.outstanding) },
  { id: "paid on open invoices (1:n join)", expr: 'sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id where invoices.status = "open"', check: (p, w) => eqMoney(p.value, w.openPaid) },
  { id: "unmatched payments", expr: "unmatched payments vs invoices on payments.invoice_id = invoices.id", check: (p, w) => p.value === w.orphans && eqMoney(p.totals["payments.amount"], w.orphanCents) },
  { id: "duplicate payment ids", expr: "duplicates payments on id", check: (p, w) => p.value === w.dupKeys && p.rows_in_duplicates === w.dupRows },
];

async function runJoinCell(dir, gen, opts) {
  return server(dir, opts.maxMemoryMb, async (tool) => {
    const opened = await tool("lens_open", { paths: { customers: "customers.csv", invoices: "invoices.csv", payments: "payments.csv" } });
    const res = { openMs: opened.ms, queries: [] };
    if (opened.isError) { res.error = opened.text.slice(0, 300); return res; }
    const handle = /ctx_[a-f0-9]{16}/.exec(opened.text)[0];
    for (const q of JOIN_QUERIES) {
      const r = await tool("jdogo_ctx", { op: "query", handle, expr: q.expr });
      const p = r.isError ? null : payload(r.text);
      const ok = !!p && q.check(p, gen.want);
      res.queries.push({ id: q.id, ms: r.ms, correct: ok, complete: p?.complete, verified: p?.verified, error: r.isError ? r.text.slice(0, 300) : undefined });
    }
    return res;
  }, opts.capHeap);
}

async function runLogCell(dir, gen, opts) {
  return server(dir, opts.logMemoryMb, async (tool) => {
    const q = "top 24 group by hour(ts) with count where status >= 500";
    const opened = await tool("lens_open", { path: "*.jsonl", query: q });
    const p = payload(opened.text.slice(opened.text.indexOf("\n{") + 1)) ?? payload(opened.text);
    const groups = p?.groups ?? [];
    const want = [...gen.hours.values()].sort((a, b) => b - a);
    // every bucket shown has its exact count, the 24 shown are the largest, and there are as many buckets as hours with errors
    const ok = groups.length === Math.min(24, gen.hours.size) && p.total_groups === gen.hours.size &&
      groups.every((g, k) => gen.hours.get(g.group) === g.value && g.value === want[k]);
    return { openMs: opened.ms, queries: [{ id: "errors per hour, 30 files", ms: opened.ms, correct: ok, complete: p?.complete, verified: p?.verified, streamed: /streamed|from disk/i.test(opened.text), error: opened.isError ? opened.text.slice(0, 300) : undefined, sample: groups.slice(0, 2) }] };
  });
}

// ------------------------------------------------------------------ DuckDB (yardstick only)

const DUCK = String.raw`
import duckdb, json, resource, sys, time
d = sys.argv[1]
con = duckdb.connect()
t0 = time.time()
for t, cols in [("customers", "id INTEGER, name VARCHAR, region VARCHAR"), ("invoices", "id VARCHAR, customer_id INTEGER, amount DECIMAL(18,2), status VARCHAR"), ("payments", "id VARCHAR, invoice_id VARCHAR, amount DECIMAL(18,2), method VARCHAR")]:
    con.execute(f"create table {t} ({cols})")
    con.execute(f"insert into {t} select * from read_csv('{d}/{t}.csv', header=true, all_varchar=true, nullstr='')")
load = time.time() - t0
tot = "(select invoice_id, sum(amount) s from payments where invoice_id is not null group by 1)"
qs = [
  f"select c.region, sum(i.amount - coalesce(t.s,0)) from invoices i join customers c on c.id=i.customer_id left join {tot} t on t.invoice_id=i.id group by 1",
  f"select sum(i.amount - coalesce(t.s,0)) from invoices i left join {tot} t on t.invoice_id=i.id",
  "select sum(p.amount) from invoices i join payments p on p.invoice_id=i.id where i.status='open'",
  "select count(*), sum(amount) from payments p where invoice_id is null or not exists (select 1 from invoices i where i.id=p.invoice_id)",
  "select count(*), sum(n) from (select id, count(*) n from payments group by 1 having count(*) > 1)",
]
ms = []
for q in qs:
    t1 = time.time(); con.execute(q).fetchall(); ms.append((time.time() - t1) * 1000)
print(json.dumps({"loadMs": load * 1000, "ms": ms, "peakMb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024}))
`;

function runDuck(py, dir) {
  const r = spawnSync(py, ["-c", DUCK, dir], { encoding: "utf8" });
  if (r.status !== 0) return { error: (r.stderr || "").slice(-300) };
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

// ------------------------------------------------------------------ report

const TARGET_S = { 10000: 1, 100000: 5, 1000000: 30 };
const s = (ms) => (ms / 1000).toFixed(2);

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "lens-join-bench-"));
  const runs = [];
  try {
    if (opts.capHeap) console.log(`server heap capped at --max-memory-mb ${opts.maxMemoryMb} (--max-old-space-size)`);
  console.log(`Node ${process.version}, ${os.cpus().length} × ${os.cpus()[0].model}, load ${os.loadavg().map((x) => x.toFixed(1)).join(" ")}`);
    for (const n of opts.invoices) {
      const dir = path.join(root, `join-${n}`);
      const t0 = Date.now();
      const gen = generateJoin(dir, n);
      const genS = (Date.now() - t0) / 1000;
      const lens = await runJoinCell(dir, gen, opts);
      const duck = opts.duckPy ? runDuck(opts.duckPy, dir) : null;
      runs.push({ kind: "join", invoices: n, customers: gen.customers, payments: gen.want.payments, inputBytes: gen.bytes, genS, lens, duck });
      const qms = lens.queries.reduce((t, q) => t + q.ms, 0);
      const okN = lens.queries.filter((q) => q.correct && q.complete && String(q.verified).startsWith("passed")).length;
      const target = TARGET_S[n];
      const input = gen.bytes / 1048576;
      console.log(`\n${n} invoices, ${gen.customers} customers, ${gen.want.payments} payments, ${input.toFixed(1)} MiB of CSV`);
      if (lens.crashed) console.log("  SERVER CRASHED (out of memory)");
      console.log(`  open ${s(lens.openMs)} s, peak RSS ${lens.peakMb?.toFixed(0)} MiB (${(lens.peakMb / input).toFixed(1)} × input; Node idle ${lens.baseMb?.toFixed(0)} MiB)${lens.error ? `  ERROR ${lens.error}` : ""}`);
      for (const q of lens.queries) {
        console.log(`  ${q.id.padEnd(36)} ${s(q.ms).padStart(7)} s  ${q.correct ? "correct" : "WRONG"}  ${q.verified}${q.error ? `  ${q.error}` : ""}`);
      }
      console.log(`  ${okN}/${lens.queries.length} correct, complete and passed; open + all queries ${s(lens.openMs + qms)} s${target ? ` (target per question ≤ ${target} s)` : ""}`);
      if (duck) console.log(`  DuckDB: load ${duck.error ? duck.error : `${s(duck.loadMs)} s, queries ${duck.ms.map(s).join(" / ")} s, peak ${duck.peakMb.toFixed(0)} MiB`}`);
    }
    if (opts.logs > 0) {
      const dir = path.join(root, "logs");
      const gen = generateLogs(dir, opts.logs);
      const lens = await runLogCell(dir, gen, opts);
      runs.push({ kind: "logs", lines: gen.lines, inputBytes: gen.bytes, lens });
      const q = lens.queries[0];
      console.log(`\n${gen.lines} log lines in 30 JSONL files, ${(gen.bytes / 1048576).toFixed(0)} MiB, --max-memory-mb ${opts.logMemoryMb}`);
      console.log(`  open + hourly error counts ${s(q.ms)} s (target ≤ 20 s), peak RSS ${lens.peakMb?.toFixed(0)} MiB, ${q.correct ? "correct" : "WRONG"}, ${q.verified}, ${q.streamed ? "read from disk" : "in memory"}${q.error ? `  ${q.error}` : ""}`);
    }
    if (opts.json) fs.writeFileSync(opts.json, JSON.stringify({ node: process.version, cpu: os.cpus()[0].model, runs }, null, 2));
  } finally {
    if (!opts.keep && !opts.dir) fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
