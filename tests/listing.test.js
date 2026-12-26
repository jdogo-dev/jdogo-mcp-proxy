// jdogo_query: filtered row listing (src/listing.ts).
// Found by the long-session benchmark (jdogo scripts/bench/long_session, L2b): asked which rows meet a condition,
// agents wrote `order_id where status = "refunded"` or `all where errors / requests > 0.01`; the grammar needs an
// aggregate, so they fetched the whole table with op=snapshot instead.
"use strict";

const assert = require("assert");
const { queryRows } = require("../dist/context");
const { ProxyState, defaultConfig, trackClientLine, interceptClientLine, rewriteServerLine } = require("../dist/proxy");

const ctx = { handle: "ctx_t", version: 2, tool: "t" };
const q = (rows, expr, extra = {}) => {
  const r = queryRows(ctx, rows, { expr, ...extra });
  return r.isError ? { error: r.text } : JSON.parse(r.text);
};

// --- fixed cases (the shapes agents wrote in the benchmark) ------------------------------------------------------
const orders = [
  { order_id: "o1", status: "paid", total: 10.5, region: "eu" },
  { order_id: "o2", status: "refunded", total: 1493.65, region: "us" },
  { order_id: "o3", status: "cancelled", total: 20, region: "eu" },
  { order_id: "o4", status: "paid", total: 1493.65, region: "eu" },
  { order_id: "o5", status: "refunded", total: 5, region: "us", note: "late" },
];
{
  const r = q(orders, 'order_id where status = "refunded" or status = "cancelled"');
  assert.strictEqual(r.listing, true);
  assert.deepStrictEqual(r.columns, ["order_id"]);
  assert.deepStrictEqual(r.values, ["o2", "o3", "o5"], "one column: a plain list, in row order");
  assert.strictEqual(r.matched_rows, 3);
  assert.strictEqual(r.verified, "passed", "checked against the grammar's own count with the same filter");
  assert.strictEqual(r.expr, 'order_id where status = "refunded" or status = "cancelled"');
}
assert.deepStrictEqual(q(orders, "order_id where total = 1493.65").values, ["o2", "o4"]);
{
  const r = q(orders, 'select order_id, total where region = "us"');
  assert.deepStrictEqual(r.columns, ["order_id", "total"]);
  assert.deepStrictEqual(r.rows, [["o2", 1493.65], ["o5", 5]], "several columns: rows of values");
}
{
  const r = q(orders, 'all where status = "refunded"');
  assert.deepStrictEqual(r.columns, ["order_id", "status", "total", "region", "note"], "all: every column, first-seen order");
  assert.deepStrictEqual(r.rows[0], ["o2", "refunded", 1493.65, "us", null], "a missing value is null in its column");
}
for (const head of ["*", "rows", "list *", "show all", "find rows"]) {
  assert.strictEqual(q(orders, `${head} where total > 100`).matched_rows, 2, head);
}
{
  const r = q(orders, 'status != "paid"');
  assert.strictEqual(r.listing, true, "a bare condition lists the rows");
  assert.strictEqual(r.matched_rows, 3);
}
{
  const r = q(orders, "order_id where total > 1 limit 2");
  assert.deepStrictEqual(r.values, ["o1", "o2"]);
  assert.strictEqual(r.next_offset, 2);
  const r2 = q(orders, "order_id where total > 1 limit 2 offset 2");
  assert.deepStrictEqual(r2.values, ["o3", "o4"]);
  const r3 = q(orders, "order_id where total > 1", { offset: 4, limit: 10 });
  assert.deepStrictEqual(r3.values, ["o5"], "offset and limit also come from the call's arguments");
  assert.ok(!("next_offset" in r3));
}
{
  const many = Array.from({ length: 500 }, (_, i) => ({ id: i, v: i % 2 }));
  const r = q(many, "id where v = 1");
  assert.strictEqual(r.matched_rows, 250);
  assert.strictEqual(r.returned, 100, "100 rows by default");
  assert.strictEqual(q(many, "id where v = 1 limit 5000").returned, 200, "at most 200 a call");
}
assert.strictEqual(q(orders, "order_id where total > 9999").matched_rows, 0);
assert.ok(q(orders, "bogus where total > 1").error, "an unknown column to list: the original error stands");
assert.ok(q(orders, "order_id where bogus > 1").error, "an unknown column in the condition: an error");
assert.ok(q(orders, "max total").error, "not a listing: the original error stands");
{
  const r = q(orders, 'count where status = "paid"');
  assert.strictEqual(r.value, 2);
  assert.ok(!("listing" in r), "aggregates are unchanged");
}

// --- with arithmetic between columns ---------------------------------------------------------------------------
const stats = [
  { endpoint_id: "e1", errors: 2, requests: 100 },
  { endpoint_id: "e2", errors: 5, requests: 100 },
  { endpoint_id: "e3", errors: 3, requests: 0 },
  { endpoint_id: "e4", errors: 1, requests: 500 },
];
{
  const r = q(stats, "endpoint_id where errors / requests > 0.01");
  assert.deepStrictEqual(r.values, ["e1", "e2"]);
  assert.strictEqual(r.rewritten_expr, "endpoint_id where __expr1 > 0.01");
  assert.strictEqual(r.derived_columns[0].formula, "errors / requests");
  const all = q(stats, "all where (errors / requests) > 0.01");
  assert.deepStrictEqual(all.columns, ["endpoint_id", "errors", "requests"], "derived columns are not listed in all");
  const sel = q(stats, "endpoint_id, errors / requests where errors > 1");
  assert.deepStrictEqual(sel.rows, [["e1", 0.02], ["e2", 0.05], ["e3", null]], "an expression can be listed");
}

// --- end to end through jdogo_ctx on a handle ------------------------------------------------------------------
{
  let id = 1;
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 }));
  const rows = Array.from({ length: 80 }, (_, i) => ({ endpoint_id: `ep${i}`, requests: 100 + i * 11, errors: (i * 7) % 6 }));
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_service_stats", arguments: {} } }));
  const out = JSON.parse(rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: id++, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } })));
  const handle = out.result.content[0].text.split(/\s+/)[4];
  const r = JSON.parse(JSON.parse(interceptClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: { op: "query", handle, expr: "endpoint_id where errors / requests > 0.03" } } }))).result.content[0].text);
  assert.deepStrictEqual(r.values, rows.filter((x) => x.errors / x.requests > 0.03).map((x) => x.endpoint_id));
  assert.strictEqual(r.verified, "passed");
}

// --- property-based: random rows and conditions, an independent filter -----------------------------------------
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const CATS = ["x", "y", "z"];
let checked = 0;
for (let seed = 1; seed <= 10; seed++) {
  const r = rng(seed * 104729);
  for (let step = 0; step < 50; step++) {
    const n = 1 + Math.floor(r() * 700); // past one 256-row block
    const rows = Array.from({ length: n }, (_, i) => {
      const row = { id: `r${i}`, cat: CATS[Math.floor(r() * 3)], a: Math.floor(r() * 100), b: Math.floor(r() * 50) + 1 };
      if (r() < 0.1) delete row.a;
      return row;
    });
    const k = Math.floor(r() * 100);
    const c = CATS[Math.floor(r() * 3)];
    const kind = Math.floor(r() * 4);
    let expr, pred;
    if (kind === 0) { expr = `id where a > ${k}`; pred = (x) => typeof x.a === "number" && x.a > k; }
    else if (kind === 1) { expr = `id where a <= ${k} and cat = "${c}"`; pred = (x) => typeof x.a === "number" && x.a <= k && x.cat === c; }
    else if (kind === 2) { expr = `id where cat != "${c}" or b > ${k % 50}`; pred = (x) => x.cat !== c || x.b > k % 50; }
    else { expr = `id where a / b > ${(k / 20).toFixed(2)}`; pred = (x) => typeof x.a === "number" && x.a / x.b > Number((k / 20).toFixed(2)); }
    const want = rows.filter(pred).map((x) => x.id);
    const got = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const res = q(rows, expr, { offset, limit: 200 });
      assert.ok(!res.error, `seed ${seed} step ${step}: ${expr} -> ${res.error}`);
      assert.strictEqual(res.matched_rows, want.length, `seed ${seed} step ${step}: ${expr}`);
      assert.strictEqual(res.verified, "passed", `seed ${seed} step ${step}: ${expr}`);
      got.push(...res.values);
      if (res.next_offset === undefined) break;
      offset = res.next_offset;
    }
    assert.deepStrictEqual(got, want, `seed ${seed} step ${step}: ${expr} (all pages)`);
    checked++;
  }
}
assert.strictEqual(checked, 500);
console.log(`listing: fixed cases, arithmetic, handle end-to-end and ${checked} random cases (all pages) passed`);
