#!/usr/bin/env node
// Data Lens on large files: generated CSV and JSONL tables (fixed seed, nothing committed), opened by the real
// `jdogo-mcp-proxy lens` server over stdio with a memory limit, asked the same queries a person would ask, and checked
// against answers computed exactly while the data was written. Optionally the same files and questions in DuckDB.
//
//   npm run build
//   node scripts/benchmark-lens-large.js [--rows 500000,1000000] [--max-memory-mb 200] [--duckdb <dir>] [--dir <dir>]
//                                        [--formats csv,jsonl] [--keep] [--json <out.json>]
//
// --duckdb <dir>: a folder where `npm install @duckdb/node-api` was run (DuckDB is only a comparison here, never a
// dependency of the proxy). Peak memory is the process's peak resident set (VmHWM in /proc/<pid>/status), so the
// script needs Linux. Each file gets a fresh process for the proxy and another for DuckDB.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

// ------------------------------------------------------------------ arguments

function parseArgs(argv) {
  const o = { rows: [500000, 1000000], maxMemoryMb: 200, duckdb: null, dir: null, formats: ["csv", "jsonl"], keep: false, json: null, threads: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--rows") { o.rows = v.split(",").map(Number); i++; }
    else if (a === "--max-memory-mb") { o.maxMemoryMb = Number(v); i++; }
    else if (a === "--duckdb") { o.duckdb = path.resolve(v); i++; }
    else if (a === "--dir") { o.dir = path.resolve(v); i++; }
    else if (a === "--formats") { o.formats = v.split(","); i++; }
    else if (a === "--json") { o.json = path.resolve(v); i++; }
    else if (a === "--keep") o.keep = true;
    else if (a === "--duckdb-worker") { o.worker = true; break; }
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

// ------------------------------------------------------------------ data

/** mulberry32: a small seeded generator, so every run writes the same bytes. */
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
const STATUSES = ["paid", "pending", "refunded", "shipped"];
const CATEGORIES = Array.from({ length: 24 }, (_, k) => `cat-${String(k + 1).padStart(2, "0")}`);
const BASE_TS = Date.UTC(2026, 0, 1);

/**
 * Writes `rows` rows as CSV and JSONL (the same rows in both) and returns the exact answers to QUERIES.
 * Columns: id, ts, region, category, status, qty, price, discount (null in about 1 row in 10), active, customer.
 * Money is kept in cents while counting, so sums are exact.
 */
function generate(dir, rows, formats) {
  const rand = rng(20261224);
  const files = {};
  const out = {};
  for (const f of formats) {
    files[f] = path.join(dir, `orders_${rows}.${f}`);
    out[f] = fs.openSync(files[f], "w");
  }
  const cols = ["id", "ts", "region", "category", "status", "qty", "price", "discount", "active", "customer"];
  if (out.csv !== undefined) fs.writeSync(out.csv, cols.join(",") + "\n");
  const t = {
    count: 0, sumQty: 0, sumPriceCents: 0, maxPriceCents: 0, countEuBig: 0, paidCents: 0,
    countDiscount: 0, sumDiscountBp: 0, customers: new Set(), byRegionQty: new Map(), byCategoryCount: new Map(),
    byStatusPrice: new Map(), firstSeen: new Map(),
  };
  const seen = (kind, key) => { const k = `${kind}:${key}`; if (!t.firstSeen.has(k)) t.firstSeen.set(k, t.count); };
  let csv = [], jsonl = [];
  const flush = () => {
    if (out.csv !== undefined && csv.length) fs.writeSync(out.csv, csv.join(""));
    if (out.jsonl !== undefined && jsonl.length) fs.writeSync(out.jsonl, jsonl.join(""));
    csv = []; jsonl = [];
  };
  for (let i = 1; i <= rows; i++) {
    const region = REGIONS[Math.floor(rand() * REGIONS.length)];
    const category = CATEGORIES[Math.floor(Math.pow(rand(), 1.6) * CATEGORIES.length)]; // skewed: no ties in counts
    const status = STATUSES[Math.floor(rand() * STATUSES.length)];
    const qty = 1 + Math.floor(rand() * 50);
    const priceCents = 50 + Math.floor(rand() * 99950);
    const discountBp = rand() < 0.1 ? null : Math.floor(rand() * 6) * 500; // 0, 5%, ..., 25%, in basis points
    const active = rand() < 0.7;
    const customer = `cust-${String(1 + Math.floor(rand() * 120000)).padStart(6, "0")}`;
    const ts = new Date(BASE_TS + i * 37000).toISOString();
    const price = (priceCents / 100).toFixed(2);
    const discount = discountBp === null ? null : (discountBp / 10000).toString();

    seen("region", region); seen("category", category); seen("status", status);
    t.count++;
    t.sumQty += qty;
    t.sumPriceCents += priceCents;
    if (priceCents > t.maxPriceCents) t.maxPriceCents = priceCents;
    if (region === "EU-WEST" && qty >= 10) t.countEuBig++;
    if (status === "paid") t.paidCents += priceCents;
    if (discountBp !== null) { t.countDiscount++; t.sumDiscountBp += discountBp; }
    t.customers.add(customer);
    t.byRegionQty.set(region, (t.byRegionQty.get(region) || 0) + qty);
    t.byCategoryCount.set(category, (t.byCategoryCount.get(category) || 0) + 1);
    const sp = t.byStatusPrice.get(status) || { cents: 0, n: 0 };
    sp.cents += priceCents; sp.n++;
    t.byStatusPrice.set(status, sp);

    if (out.csv !== undefined) csv.push(`${i},${ts},${region},${category},${status},${qty},${price},${discount ?? ""},${active},${customer}\n`);
    if (out.jsonl !== undefined) {
      jsonl.push(`{"id":${i},"ts":"${ts}","region":"${region}","category":"${category}","status":"${status}","qty":${qty},"price":${price},"discount":${discount ?? "null"},"active":${active},"customer":"${customer}"}\n`);
    }
    if (csv.length + jsonl.length >= 20000) flush();
  }
  flush();
  for (const f of formats) fs.closeSync(out[f]);
  // rankings: best first, a tie broken by first appearance (as jdogo compute and the DuckDB SQL below do)
  const rank = (m, kind, score) => [...m.keys()].sort((a, b) => (score(m.get(b)) - score(m.get(a))) || (t.firstSeen.get(`${kind}:${a}`) - t.firstSeen.get(`${kind}:${b}`)));
  const expected = {
    count: t.count,
    sum_qty: t.sumQty,
    avg_price: t.sumPriceCents / 100 / t.count,
    max_price: t.maxPriceCents / 100,
    count_where: t.countEuBig,
    sum_where: Math.round(t.paidCents) / 100,
    avg_nullable: t.sumDiscountBp / 10000 / t.countDiscount,
    count_distinct: t.customers.size,
    group_sum: rank(t.byRegionQty, "region", (v) => v),
    group_count_top3: rank(t.byCategoryCount, "category", (v) => v).slice(0, 3),
    group_avg: rank(t.byStatusPrice, "status", (v) => v.cents / v.n),
  };
  return { files, expected };
}

// ------------------------------------------------------------------ the questions

/** Each question as a Data Lens expression and as DuckDB SQL over the table `t`. */
const QUERIES = [
  { id: "count", expr: "count", sql: "select count(*) from t" },
  { id: "sum_qty", expr: "sum(qty)", sql: "select sum(qty) from t" },
  { id: "avg_price", expr: "avg(price)", sql: "select avg(price) from t" },
  { id: "max_price", expr: "max(price)", sql: "select max(price) from t" },
  { id: "count_where", expr: 'count where region = "EU-WEST" and qty >= 10', sql: "select count(*) from t where region = 'EU-WEST' and qty >= 10" },
  { id: "sum_where", expr: 'sum(price) where status = "paid"', sql: "select sum(price) from t where status = 'paid'" },
  { id: "avg_nullable", expr: "avg(discount)", sql: "select avg(discount) from t" },
  { id: "count_distinct", expr: "count distinct(customer)", sql: "select count(distinct customer) from t" },
  { id: "group_sum", expr: "rank group by region with sum(qty)", sql: "select region from t group by region order by sum(qty) desc, min(id)", list: true },
  { id: "group_count_top3", expr: "top 3 group by category with count", sql: "select category from t group by category order by count(*) desc, min(id) limit 3", list: true },
  { id: "group_avg", expr: "rank group by status with avg(price)", sql: "select status from t group by status order by avg(price) desc, min(id)", list: true },
];

function same(got, want) {
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && got.every((g, k) => g === want[k]);
  if (typeof got === "string" && /^-?\d+(\.\d+)?$/.test(got)) got = Number(got);
  if (typeof got === "bigint") got = Number(got);
  if (typeof got !== "number") return false;
  if (Number.isInteger(want)) return got === want;
  return Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want));
}

// ------------------------------------------------------------------ measuring a process

function peakRssMb(pid) {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) / 1024 : null;
  } catch {
    return null;
  }
}

/** A line-delimited JSON-RPC client over a child's stdio. */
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
  return (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

// ------------------------------------------------------------------ the proxy

async function runLens(file, expected, maxMemoryMb) {
  const cli = path.join(__dirname, "..", "dist", "cli.js");
  const child = spawn(process.execPath, [cli, "lens", "--root", path.dirname(file), "--max-memory-mb", String(maxMemoryMb)], { stdio: ["pipe", "pipe", "inherit"] });
  const call = rpcClient(child);
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
  const baseMb = peakRssMb(child.pid);
  const tool = async (name, args) => {
    const t0 = process.hrtime.bigint();
    const r = await call("tools/call", { name, arguments: args });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { ms, text: r.result.content[0].text, isError: !!r.result.isError };
  };
  const opened = await tool("lens_open", { path: path.basename(file) });
  const result = { openMs: opened.ms, streamed: /\bstreamed\b/.test(opened.text), baseMb, queries: [] };
  if (opened.isError) {
    result.error = opened.text;
  } else {
    const handle = /ctx_[a-f0-9]{16}/.exec(opened.text)[0];
    for (const q of QUERIES) {
      const r = await tool("jdogo_ctx", { op: "query", handle, expr: q.expr });
      let payload = null;
      try { payload = JSON.parse(r.text); } catch { /* an error message */ }
      const value = payload ? payload.value : undefined;
      const ok = !r.isError && payload && same(value, expected[q.id]);
      result.queries.push({
        id: q.id, ms: r.ms, value, correct: !!ok,
        complete: payload ? payload.complete : undefined, verified: payload ? payload.verified : undefined,
        streamed: payload ? payload.streamed : undefined, error: r.isError ? r.text : undefined,
      });
    }
  }
  result.peakMb = peakRssMb(child.pid);
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  return result;
}

// ------------------------------------------------------------------ DuckDB (comparison only)

async function duckdbWorker() {
  // argv: --duckdb-worker <module dir> <file> <memory limit MB, 0 for DuckDB's default>
  const [modDir, file, memMb] = process.argv.slice(3);
  const duck = require(require.resolve("@duckdb/node-api", { paths: [modDir] }));
  const send = (m) => process.stdout.write(JSON.stringify(m, (_, v) => (typeof v === "bigint" ? Number(v) : v)) + "\n");
  const t0 = process.hrtime.bigint();
  const inst = await duck.DuckDBInstance.create(":memory:", Number(memMb) > 0 ? { memory_limit: `${memMb}MB` } : {});
  const con = await inst.connect();
  const version = (await con.runAndReadAll("select version()")).getRows()[0][0];
  const threads = (await con.runAndReadAll("select current_setting('threads')")).getRows()[0][0];
  const limit = (await con.runAndReadAll("select current_setting('memory_limit')")).getRows()[0][0];
  const src = file.endsWith(".csv") ? `read_csv('${file}', header = true)` : `read_json('${file}', format = 'newline_delimited')`;
  // the file queried where it lies, as the lens does: every question reads the file again
  await con.run(`create view t as select * from ${src}`);
  const openMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const out = { version, threads: Number(threads), memoryLimit: limit, openMs, queries: [] };
  for (const q of QUERIES) {
    const s = process.hrtime.bigint();
    try {
      const rows = (await con.runAndReadAll(q.sql)).getRows();
      const ms = Number(process.hrtime.bigint() - s) / 1e6;
      let value = q.list ? rows.map((r) => r[0]) : rows[0][0];
      if (value && typeof value === "object" && !Array.isArray(value) && "toDouble" in value) value = value.toDouble(); // DECIMAL
      out.queries.push({ id: q.id, ms, value });
    } catch (e) {
      out.queries.push({ id: q.id, ms: Number(process.hrtime.bigint() - s) / 1e6, error: String(e.message || e).split("\n")[0] });
    }
  }
  send(out);
}

async function runDuck(modDir, file, expected, memMb) {
  const child = spawn(process.execPath, [__filename, "--duckdb-worker", modDir, file, String(memMb)], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "", err = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (err += d));
  // VmHWM is gone once the process exits: sample it while it runs
  let peak = 0;
  const timer = setInterval(() => { const p = peakRssMb(child.pid); if (p) peak = p; }, 20);
  await new Promise((r) => child.on("exit", r));
  clearInterval(timer);
  const last = text.trim().split("\n").pop();
  if (!last) return { error: err.trim().split("\n")[0] || "no output", queries: [], peakMb: peak };
  const out = JSON.parse(last);
  for (const q of out.queries) q.correct = !q.error && same(q.value, expected[q.id]);
  out.peakMb = peak;
  return out;
}

// ------------------------------------------------------------------ report

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
const lensOk = (q) => q.correct && q.complete === true && q.verified === "passed";

function report(runs, opts) {
  const lines = [];
  lines.push(`Node ${process.version}, ${os.cpus().length} × ${os.cpus()[0].model.trim()}, lens --max-memory-mb ${opts.maxMemoryMb}`);
  lines.push("");
  lines.push("| file | rows | MB | engine | open | 11 queries (total) | peak RSS | correct |");
  lines.push("|---|---:|---:|---|---:|---:|---:|---|");
  for (const r of runs) {
    const head = `| ${r.format} | ${r.rows.toLocaleString("en-US")} | ${(r.bytes / 1048576).toFixed(0)}`;
    const L = r.lens;
    const lt = L.queries.reduce((a, q) => a + q.ms, 0);
    lines.push(`${head} | lens | ${fmtMs(L.openMs)} | ${fmtMs(lt)} | ${Math.round(L.peakMb)} MiB | ${L.queries.filter(lensOk).length}/${QUERIES.length} complete, passed |`);
    for (const [name, D] of [[`DuckDB, memory_limit ${opts.maxMemoryMb}MB`, r.duck], ["DuckDB, defaults", r.duckFree]]) {
      if (!D) continue;
      const failed = D.queries.filter((q) => q.error).length;
      const total = D.queries.filter((q) => !q.error).reduce((a, q) => a + q.ms, 0);
      lines.push(`${head} | ${name} | ${D.error ? "–" : fmtMs(D.openMs)} | ${D.error ? "–" : fmtMs(total)}${failed ? ` (${failed} failed)` : ""} | ${Math.round(D.peakMb)} MiB | ${D.queries.filter((q) => q.correct).length}/${QUERIES.length}${failed ? `, ${failed} out of memory or failed` : ""} |`);
    }
  }
  lines.push("");
  const engines = runs[0] && runs[0].duck ? (runs[0].duckFree ? "lens / DuckDB limited / DuckDB defaults" : "lens / DuckDB") : "lens";
  lines.push(`Per question (${engines}; ✗ = wrong, failed, or for lens not complete and "passed"):`);
  lines.push("");
  lines.push(`| question | ${runs.map((r) => `${r.format} ${r.rows / 1000}k`).join(" | ")} |`);
  lines.push(`|---|${runs.map(() => "---:").join("|")}|`);
  const cell = (q) => (q ? `${fmtMs(q.ms)}${q.correct ? "" : " ✗"}` : "–");
  for (const q of QUERIES) {
    const cells = runs.map((r) => {
      const l = r.lens.queries.find((x) => x.id === q.id);
      if (!l) return "–";
      const parts = [`${fmtMs(l.ms)}${lensOk(l) ? "" : " ✗"}`];
      if (r.duck) parts.push(cell(r.duck.queries.find((x) => x.id === q.id)));
      if (r.duckFree) parts.push(cell(r.duckFree.queries.find((x) => x.id === q.id)));
      return parts.join(" / ");
    });
    lines.push(`| \`${q.expr}\` | ${cells.join(" | ")} |`);
  }
  const problems = [];
  for (const r of runs) {
    if (r.lens.error) problems.push(`- lens ${r.format} ${r.rows}: open failed: ${r.lens.error.slice(0, 300)}`);
    for (const q of r.lens.queries) {
      if (!lensOk(q)) problems.push(`- lens ${r.format} ${r.rows}: ${q.id}: ${q.error ? q.error.slice(0, 300) : `value=${JSON.stringify(q.value)} complete=${q.complete} verified=${q.verified}`}`);
    }
    for (const [name, D] of [["DuckDB limited", r.duck], ["DuckDB defaults", r.duckFree]]) {
      if (!D) continue;
      if (D.error) problems.push(`- ${name} ${r.format} ${r.rows}: ${D.error.slice(0, 200)}`);
      for (const q of D.queries) if (!q.correct) problems.push(`- ${name} ${r.format} ${r.rows}: ${q.id}: ${q.error ? q.error.slice(0, 200) : `value=${JSON.stringify(q.value)}`}`);
    }
  }
  if (problems.length) { lines.push(""); lines.push("Problems:"); lines.push(...problems); }
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.worker) return duckdbWorker();
  if (process.platform !== "linux") throw new Error("peak memory is read from /proc: run on Linux");
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), "lens-large-"));
  fs.mkdirSync(dir, { recursive: true });
  const runs = [];
  try {
    for (const rows of opts.rows) {
      const t0 = Date.now();
      const { files, expected } = generate(dir, rows, opts.formats);
      process.stderr.write(`generated ${rows} rows in ${Date.now() - t0} ms\n`);
      for (const format of opts.formats) {
        const file = files[format];
        const bytes = fs.statSync(file).size;
        process.stderr.write(`lens   ${format} ${rows} (${(bytes / 1048576).toFixed(0)} MB)...\n`);
        const lens = await runLens(file, expected, opts.maxMemoryMb);
        let duck = null, duckFree = null;
        if (opts.duckdb) {
          process.stderr.write(`duckdb ${format} ${rows} (memory_limit ${opts.maxMemoryMb}MB, then defaults)...\n`);
          duck = await runDuck(opts.duckdb, file, expected, opts.maxMemoryMb);
          duckFree = await runDuck(opts.duckdb, file, expected, 0);
        }
        runs.push({ format, rows, bytes, lens, duck, duckFree, expected });
      }
      if (!opts.keep) for (const f of Object.values(files)) fs.rmSync(f, { force: true });
    }
  } finally {
    if (!opts.keep && !opts.dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  const d = runs.find((r) => r.duckFree && r.duckFree.version)?.duckFree;
  const text = report(runs, opts) + (d ? `\n\nDuckDB ${d.version} (@duckdb/node-api), ${d.threads} threads, default memory_limit ${d.memoryLimit}; each file queried in place through a view (every question reads the file again), in its own process. Peak RSS includes Node.js (about 40 MiB for an empty process).` : "");
  process.stdout.write(text + "\n");
  if (opts.json) fs.writeFileSync(opts.json, JSON.stringify({ opts, runs }, (_, v) => (typeof v === "bigint" ? Number(v) : v), 2));
  const failed = runs.some((r) => r.lens.error || r.lens.queries.some((q) => !(q.correct && q.complete === true && q.verified === "passed")) || r.lens.peakMb > opts.maxMemoryMb);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exit(2); });
