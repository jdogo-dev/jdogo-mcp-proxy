// jdogo_query: arithmetic between columns and comparisons between two columns (src/arith.ts).
// Found by the long-session benchmark (jdogo scripts/bench/long_session, L2b): jdogo/compute's grammar rejects
// `count where errors / requests > 0.01`, so an agent asked for an error rate had to fetch the whole table.
"use strict";

const assert = require("assert");
const { queryRows } = require("../dist/context");
const { ProxyState, defaultConfig, trackClientLine, interceptClientLine, rewriteServerLine } = require("../dist/proxy");

const ctx = { handle: "ctx_t", version: 1, tool: "t" };
const q = (rows, expr) => {
  const r = queryRows(ctx, rows, { expr });
  return r.isError ? { error: r.text } : JSON.parse(r.text);
};
const close = (a, b, msg) => assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${msg}: ${a} vs ${b}`);

// --- fixed cases ---------------------------------------------------------------------------------------------
const rows = [
  { svc: "a", errors: 2, requests: 100, thr: 1, region: "eu" },
  { svc: "b", errors: 5, requests: 100, thr: 9, region: "us" },
  { svc: "c", errors: 3, requests: 0, thr: 1, region: "eu" },
  { svc: "d", errors: null, requests: 50, thr: 0, region: "us" },
  { svc: "e", requests: 10, thr: 0, region: "eu" }, // errors missing
  { svc: "f", errors: "N/A", requests: 10, thr: 0, region: "us" },
  { svc: "g", errors: "4", requests: 200, thr: 5, region: "eu" }, // numeric text counts as a number
];
{
  const r = q(rows, "count where errors / requests > 0.01");
  assert.strictEqual(r.value, 3); // a 0.02, b 0.05, g 0.02; c divides by 0, d/e/f have no number
  assert.strictEqual(r.expr, "count where errors / requests > 0.01", "the query as asked is kept");
  // 4.4.1: a derived value compared with a number becomes an exact 0/1 column, so compute never compares a rounded number
  assert.strictEqual(r.rewritten_expr, "count where __expr2 = 1");
  assert.strictEqual(r.derived_columns[1].formula, "(errors / requests) > 0.01");
  assert.strictEqual(r.derived_columns[0].formula, "errors / requests");
  assert.strictEqual(r.derived_columns[0].null_rows, 4);
  assert.ok(/4 rows have no value/.test(r.derived_columns[0].note));
}
assert.strictEqual(q(rows, "count where errors/requests>0.03").value, 1, "no spaces");
assert.strictEqual(q(rows, 'count where (errors / requests) > 0.01 and region = "eu"').value, 2);
assert.strictEqual(q(rows, 'count where region = "eu" and errors * 100 / requests >= 2').value, 2, "left-to-right * and /");
assert.strictEqual(q(rows, "count where (errors + 1) * 2 > 10").value, 1, "parentheses: only b (12); g gives 10");
close(q(rows, "avg(errors / requests)").value, (0.02 + 0.05 + 0.02) / 3, "avg of a ratio");
close(q(rows, "sum(errors * requests)").value, 200 + 500 + 0 + 800, "sum of a product");
close(q(rows, 'sum(errors * requests) where region = "eu"').value, 200 + 0 + 800, "with a filter");
assert.strictEqual(q(rows, "count where errors > thr").value, 2, "column vs column: a 2>1, c 3>1; b 5<9, g 4<5");
assert.strictEqual(q(rows, "count where errors * 100 > requests").value, 4, "arithmetic vs column: a, b, c, g");
assert.strictEqual(q(rows, "count where errors >= thr * 2").value, 2, "a 2>=2, c 3>=2");
{
  const r = q(rows, "top 2 group by region with sum(errors * 10)");
  assert.deepStrictEqual(r.value, ["eu", "us"]);
}
{
  const r = q(rows, "count where requests > 50");
  assert.strictEqual(r.value, 3, "plain queries are unchanged");
  assert.ok(!("rewritten_expr" in r) && !("derived_columns" in r), "no rewrite when the grammar already parses");
}
{
  const clean = [{ e: 2, r: 100 }, { e: 6, r: 100 }];
  const r = q(clean, "ratio(sum(e), sum(r))");
  assert.strictEqual(r.value, 0.04, "the grammar's own ratio of aggregates is untouched");
  assert.ok(!("rewritten_expr" in r));
  assert.strictEqual(q(clean, "count where e / r > 0.03 and ratio_x = 1").error !== undefined, true, "unknown column after a rewrite still errors");
}
{
  const r = q(rows, "count where bogus / requests > 1");
  assert.ok(r.error && /Parse error/.test(r.error), "an unknown name is not a column: the original error stands");
}
{
  const r = q(rows, "count where errors / 0 > 1");
  assert.strictEqual(r.value, 0, "division by zero gives no value, not Infinity");
}
{
  const nested = [{ m: { a: 3, b: 4 } }, { m: { a: 1, b: 4 } }];
  assert.strictEqual(q(nested, "count where m.a / m.b > 0.5").value, 1, "dot paths");
}
{
  const r = q([{ __expr1: 1, a: 4, b: 2 }], "count where a / b = 2");
  assert.strictEqual(r.value, 1);
  assert.notStrictEqual(r.derived_columns[0].column, "__expr1", "a derived name never shadows a real column");
}

// --- end to end through jdogo_ctx on a handle ----------------------------------------------------------------
{
  let id = 1;
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 }));
  const stats = Array.from({ length: 60 }, (_, i) => ({ service: `s${i}`, requests: 100 + i * 7, errors: (i * 13) % 9 }));
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_service_stats", arguments: {} } }));
  const out = JSON.parse(rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: id++, result: { content: [{ type: "text", text: JSON.stringify(stats) }] } })));
  const text = out.result.content[0].text;
  assert.ok(text.startsWith("JDogo Lazy Context Handle:"), "the result became a handle");
  const handle = text.split(/\s+/)[4];
  const call = (args) => JSON.parse(JSON.parse(interceptClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } }))).result.content[0].text);
  const r = call({ op: "query", handle, expr: "count where errors / requests > 0.03" });
  assert.strictEqual(r.value, stats.filter((s) => s.errors / s.requests > 0.03).length);
  assert.strictEqual(r.verified, "passed");
  const top = call({ op: "query", handle, expr: "top 3 group by service with sum(errors / requests)" });
  const want = [...stats].sort((a, b) => b.errors / b.requests - a.errors / a.requests).slice(0, 3).map((s) => s.service);
  assert.deepStrictEqual(top.value, want);
}

// --- property-based: random rows, random arithmetic, an independent evaluator --------------------------------
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const COLS = ["a", "b", "c", "d"];
const OPS = ["+", "-", "*", "/"];
const PREC = { "+": 1, "-": 1, "*": 2, "/": 2 };

function genTree(r, depth) {
  if (depth === 0 || r() < 0.3) return r() < 0.75 ? { col: COLS[Math.floor(r() * COLS.length)] } : { num: Math.floor(r() * 20) / (r() < 0.5 ? 1 : 4) };
  return { op: OPS[Math.floor(r() * 4)], a: genTree(r, depth - 1), b: genTree(r, depth - 1) };
}
function hasCol(t) { return "col" in t || ("op" in t && (hasCol(t.a) || hasCol(t.b))); }
function render(t, r, sp) {
  if ("col" in t) return t.col;
  if ("num" in t) return String(t.num);
  const wrap = (child, right) => {
    const s = render(child, r, sp);
    if (!("op" in child)) return s;
    const need = PREC[child.op] < PREC[t.op] || (right && PREC[child.op] === PREC[t.op] && (t.op === "-" || t.op === "/"));
    return need || r() < 0.3 ? `(${s})` : s;
  };
  return `${wrap(t.a, false)}${sp}${t.op}${sp}${wrap(t.b, true)}`;
}
function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return null;
}
function evalTree(t, row) {
  if ("col" in t) return num(row[t.col]);
  if ("num" in t) return t.num;
  const a = evalTree(t.a, row);
  const b = evalTree(t.b, row);
  if (a === null || b === null) return null;
  if (t.op === "/" && b === 0) return null;
  const v = t.op === "+" ? a + b : t.op === "-" ? a - b : t.op === "*" ? a * b : a / b;
  return Number.isFinite(v) ? v : null;
}
function genRows(r) {
  const n = 5 + Math.floor(r() * 40);
  return Array.from({ length: n }, (_, i) => {
    const row = { id: i, cat: ["x", "y", "z"][Math.floor(r() * 3)] };
    for (const c of COLS) {
      const p = r();
      if (p < 0.06) continue; // missing
      row[c] = p < 0.1 ? null : p < 0.13 ? "n/a" : p < 0.2 ? 0 : p < 0.25 ? String(Math.floor(r() * 50)) : Math.floor(r() * 100) - 20;
    }
    return row;
  });
}
const CMPS = { ">": (x, y) => x > y, "<": (x, y) => x < y, ">=": (x, y) => x >= y, "<=": (x, y) => x <= y };

let checked = 0;
for (let seed = 1; seed <= 12; seed++) {
  const r = rng(seed * 7919);
  for (let step = 0; step < 60; step++) {
    const rowsN = genRows(r);
    let t = genTree(r, 3);
    if (!("op" in t) || !hasCol(t)) t = { op: "/", a: { col: "a" }, b: { col: "b" } };
    const e = render(t, r, r() < 0.5 ? " " : "");
    const vals = rowsN.map((row) => evalTree(t, row));
    const kind = Math.floor(r() * 5);
    const label = `seed ${seed} step ${step}: `;
    if (kind <= 1) {
      const cmp = Object.keys(CMPS)[Math.floor(r() * 4)];
      const k = Math.floor(r() * 40) - 10;
      const filt = kind === 1;
      const expr = `count where ${e} ${cmp} ${k}` + (filt ? ' and cat = "x"' : "");
      const want = rowsN.filter((row, i) => vals[i] !== null && CMPS[cmp](vals[i], k) && (!filt || row.cat === "x")).length;
      const res = q(rowsN, expr);
      assert.ok(!res.error, label + expr + " -> " + res.error);
      assert.strictEqual(res.value, want, label + expr);
    } else if (kind === 2) {
      const cmp = Object.keys(CMPS)[Math.floor(r() * 4)];
      const other = COLS[Math.floor(r() * COLS.length)];
      const expr = `count where ${e} ${cmp} ${other}`;
      const want = rowsN.filter((row, i) => vals[i] !== null && num(row[other]) !== null && CMPS[cmp](vals[i], num(row[other]))).length;
      const res = q(rowsN, expr);
      assert.ok(!res.error, label + expr + " -> " + res.error);
      assert.strictEqual(res.value, want, label + expr);
    } else {
      const present = vals.filter((v) => v !== null);
      if (present.length === 0) continue;
      const agg = ["sum", "avg", "min", "max"][kind === 3 ? Math.floor(r() * 2) : 2 + Math.floor(r() * 2)];
      const expr = `${agg}(${e})`;
      const want = agg === "sum" ? present.reduce((s, v) => s + v, 0)
        : agg === "avg" ? present.reduce((s, v) => s + v, 0) / present.length
        : agg === "min" ? Math.min(...present) : Math.max(...present);
      const res = q(rowsN, expr);
      assert.ok(!res.error, label + expr + " -> " + res.error);
      close(res.value, want, label + expr);
    }
    checked++;
  }
}
assert.ok(checked > 600, `property cases checked: ${checked}`);
console.log(`arith: fixed cases, handle end-to-end and ${checked} random cases passed`);
