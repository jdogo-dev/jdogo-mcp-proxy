// Spellings models wrote in round 21 that the grammar refused (each led to raw-row reads): hour(ts) = 14, like with a
// prefix, in (...), "count where ... group by a, b" and "top N where ... group by a, b". Each answer is checked against
// the rows, in memory and from disk, and both must agree.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { likePrefix, inParens, normalizeQueryExpr } = require("../dist/context");
const { bucketQuery } = require("../dist/buckets");
const { splitAggregates, splitOrderBy } = require("../dist/spellings");
const { Lens } = require("../dist/lens");

// ---- the rewrites on their own
assert.strictEqual(likePrefix('count where ts like "2026-12-24T14:%"'), 'count where (ts >= "2026-12-24T14:" and ts < "2026-12-24T14;")');
assert.strictEqual(likePrefix('count where svc like "pay"'), 'count where svc = "pay"');
for (const keep of ['count where route like "%pay%"', 'count where route like "a_b%"', 'count where ts like "%"', 'count where msg = "a like \\"b%\\""']) {
  assert.strictEqual(likePrefix(keep), keep, keep);
}
assert.strictEqual(inParens('count where status in (500, 503)'), "count where status in [500, 503]");
assert.strictEqual(inParens('count where svc not in ("a", "b")'), 'count where svc not in ["a", "b"]');
assert.strictEqual(inParens('count where msg = "in (1)"'), 'count where msg = "in (1)"');
assert.strictEqual(normalizeQueryExpr("count where status >= 500 group by svc, day"), "group by svc, day with count where status >= 500");
assert.strictEqual(normalizeQueryExpr("count where status >= 500 group by svc, day with count"), "group by svc, day with count where status >= 500");
assert.strictEqual(normalizeQueryExpr("top 5 where status >= 500 group by svc, day"), "top 5 group by svc, day with count where status >= 500");
assert.strictEqual(normalizeQueryExpr("bottom 2 where x = 1 group by svc with sum(n)"), "bottom 2 group by svc with sum(n) where x = 1");
// two different aggregates before and after: not guessed
const two = "sum(n) where x = 1 group by svc with avg(n)";
assert.strictEqual(normalizeQueryExpr(two), two);
// hour compared with a number is the hour of the day; with a label it is the bucket; day and month with a number: error
const cols = new Set(["ts", "svc"]);
assert.ok(/__hod_ts/.test(bucketQuery("count where hour(ts) = 14", cols).expr));
assert.ok(/__hod_ts/.test(bucketQuery("count where hour(ts) in (9, 10)", cols).expr));
assert.ok(/__hour_ts/.test(bucketQuery('count where hour(ts) = "2026-12-24T14:00Z"', cols).expr));
assert.ok(/gives dates like/.test(bucketQuery("count where day(ts) = 24", cols).error));
assert.ok(/gives months like/.test(bucketQuery("count where month(ts) >= 12", cols).error));
const both = bucketQuery("top 3 group by hour(ts) with count where hour(ts) >= 9", cols);
assert.deepStrictEqual(both.buckets.map((b) => b.fn), ["hour", "hour_of_day"]);

assert.deepStrictEqual(splitAggregates('min(ts), max(ts) where svc = "a, b"'), ['min(ts) where svc = "a, b"', 'max(ts) where svc = "a, b"']);
assert.deepStrictEqual(splitAggregates("count, count distinct(svc)"), ["count", "count distinct(svc)"]);
assert.strictEqual(splitAggregates("min(ts)"), null);
assert.strictEqual(splitAggregates("top 3 group by a, b with count"), null);
assert.deepStrictEqual(splitOrderBy("top 3 group by svc with count order by count desc"), { expr: "top 3 group by svc with count", by: "count", dir: "desc" });
assert.strictEqual(splitOrderBy('count where note = "order by x"'), null);

// ---- on rows, in memory and from disk
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-spell-"));
try {
  const rows = { a: [], b: [] };
  let n = 0;
  for (const [f, day] of [["a", "2026-12-23"], ["b", "2026-12-24"]]) {
    for (let h = 0; h < 24; h++) {
      for (let k = 0; k < 6 + (h % 5); k++) {
        n++;
        const svc = ["pay", "web", "auth"][(n * 7) % 3];
        const status = [200, 200, 500, 503, 404][(n * 3 + h) % 5];
        // some times carry +02:00 (same instant, other wall clock), one has no zone, edge minutes included
        const mm = k === 0 ? "00" : k === 1 ? "59" : String(10 + k);
        const z = n % 9 === 0 ? "+02:00" : n % 13 === 0 ? "" : "Z";
        const wall = z === "+02:00" ? (h + 2) % 24 : h;
        const d = z === "+02:00" && h + 2 >= 24 ? (day === "2026-12-23" ? "2026-12-24" : "2026-12-25") : day;
        rows[f].push({ ts: `${d}T${String(wall).padStart(2, "0")}:${mm}:30${z}`, svc, status });
      }
    }
    fs.writeFileSync(path.join(root, `${f}.jsonl`), rows[f].map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  const all = [...rows.a.map((r) => ({ ...r, _file: "a.jsonl" })), ...rows.b.map((r) => ({ ...r, _file: "b.jsonl" }))];
  const utcHour = (ts) => new Date(/[Z+-]\d{2}:\d{2}$|Z$/.test(ts) ? ts : ts + "Z").getUTCHours();
  const count = (p) => all.filter(p).length;
  const s5 = (r) => r.status >= 500 && r.status <= 599;
  const cfg = { roots: [fs.realpathSync(root)], maxFileBytes: 64 << 20, maxMemoryBytes: 64 << 20 };
  const seen = [];
  for (const [label, conf] of [["memory", cfg], ["disk", { ...cfg, maxMemoryBytes: 8_000, streamUnions: true }]]) {
    const lens = new Lens(conf);
    const opened = lens.call("lens_open", { path: "*.jsonl" });
    assert.ok(/ctx_[0-9a-f]{16}/.test(opened.text), `${label}: ${opened.text}`);
    const h = /ctx_[0-9a-f]{16}/.exec(opened.text)[0];
    assert.strictEqual(lens.isStreamed(h), label === "disk", label);
    const ask = (expr) => {
      const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr });
      assert.ok(!r.isError, `${label} ${expr}: ${r.text}`);
      const o = JSON.parse(r.text);
      o.refs_shown = o.row_refs === undefined ? undefined : o.row_refs.length; // checked below; from disk there are none
      if (o.refs_shown !== undefined) assert.ok(o.refs_shown <= 3, `${label} ${expr}: ${o.refs_shown} row refs`);
      for (const k of ["handle", "streamed", "row_refs", "row_refs_total", "expr", "refs_shown"]) delete o[k];
      return o;
    };
    const got = {};
    // hour of the day, in UTC and at an offset
    got.h14 = ask('count where svc = "pay" and status >= 500 and hour(ts) = 14');
    assert.strictEqual(got.h14.value, count((r) => r.svc === "pay" && r.status >= 500 && utcHour(r.ts) === 14), label);
    assert.strictEqual(got.h14.verified, "passed", label);
    assert.strictEqual(got.h14.time_buckets[0].compared_as, "hour of the day, 0-23", label);
    got.hge = ask("count where hour(ts) >= 20");
    assert.strictEqual(got.hge.value, count((r) => utcHour(r.ts) >= 20), label);
    got.hin = ask("count where hour(ts) in (0, 23)");
    assert.strictEqual(got.hin.value, count((r) => [0, 23].includes(utcHour(r.ts))), label);
    got.hoff = ask('count where hour(ts, "+02:00") = 1');
    assert.strictEqual(got.hoff.value, count((r) => (utcHour(r.ts) + 2) % 24 === 1), label);
    // a bucket and the hour of the day in one query
    got.mix = ask("rank group by hour(ts) with count where hour(ts) >= 22");
    assert.ok(got.mix.value.every((l) => /T2[23]:00Z$/.test(l)), `${label}: ${JSON.stringify(got.mix.value)}`);
    // like with a prefix: the same rows as startsWith on the text
    got.like = ask('count where status >= 500 and ts like "2026-12-24T14:%"');
    assert.strictEqual(got.like.value, count((r) => r.status >= 500 && r.ts.startsWith("2026-12-24T14:")), label);
    got.likeEq = ask('count where svc like "pay"');
    assert.strictEqual(got.likeEq.value, count((r) => r.svc === "pay"), label);
    const bad = lens.call("jdogo_ctx", { op: "query", handle: h, expr: 'count where svc like "%a%"' });
    assert.ok(bad.isError && /like matches only a prefix/.test(bad.text), `${label}: ${bad.text}`);
    // in (...) lists
    got.inp = ask('count where status in (500, 503) and svc in ("pay", "web")');
    assert.strictEqual(got.inp.value, count((r) => [500, 503].includes(r.status) && ["pay", "web"].includes(r.svc)), label);
    // several group columns with the aggregate first, and with where before group by
    got.cg = ask("count where status >= 500 and status < 600 group by svc, _file");
    const byKey = new Map();
    for (const r of all.filter(s5)) { const k = `${r.svc}|${r._file}`; byKey.set(k, (byKey.get(k) || 0) + 1); }
    const most = Math.max(...byKey.values());
    const leaders = [...byKey].filter(([, v]) => v === most).map(([k]) => ({ svc: k.split("|")[0], _file: k.split("|")[1] }));
    const tuples = [].concat(got.cg.value);
    const key = (t) => `${t.svc}|${t._file}`;
    assert.deepStrictEqual(tuples.map(key).sort(), leaders.map(key).sort(), `${label}: ${JSON.stringify(got.cg)}`);
    assert.strictEqual(Array.isArray(got.cg.value), leaders.length > 1, `${label}: a tie lists every leader`);
    got.tw = ask("top 100 where status >= 500 group by svc, day(ts) with count");
    assert.strictEqual(got.tw.groups.reduce((s, g) => s + g.value, 0), count((r) => r.status >= 500), label);
    assert.deepStrictEqual(got.tw.group_columns, ["svc", "day(ts)"], label);
    // several aggregates: each value checked on its own
    got.mm = ask('min(ts), max(ts) where svc = "pay"');
    const payTs = all.filter((r) => r.svc === "pay").map((r) => r.ts).sort();
    assert.deepStrictEqual(got.mm.values.map((v) => [v.aggregate, v.value]), [["min(ts)", payTs[0]], ["max(ts)", payTs[payTs.length - 1]]], label);
    assert.strictEqual(got.mm.verified, "passed", label);
    got.ca = ask("count, count distinct(svc) where status >= 500");
    assert.deepStrictEqual(got.ca.values.map((v) => v.value), [count((r) => r.status >= 500), new Set(all.filter((r) => r.status >= 500).map((r) => r.svc)).size], label);
    // order by: by value changes nothing, asc turns top into bottom, anything else is dropped and said
    const scores = new Map();
    for (const r of all.filter((x) => x.status >= 500)) scores.set(r.svc, (scores.get(r.svc) || 0) + 1);
    const byScore = [...scores].sort((x, y) => y[1] - x[1]).map(([k]) => k);
    got.od = ask("top 2 group by svc with count where status >= 500 order by count desc");
    assert.deepStrictEqual(got.od.value, byScore.slice(0, 2), label);
    assert.strictEqual(got.od.ignored, undefined, label);
    got.oa = ask("top 1 group by svc with count where status >= 500 order by count asc");
    assert.strictEqual(got.oa.value, byScore[byScore.length - 1], label);
    got.on = ask("count where status >= 500 group by svc order by svc");
    assert.strictEqual(got.on.value, byScore[0], label);
    assert.ok(/groups are listed by their value/.test(got.on.ignored), `${label}: ${JSON.stringify(got.on)}`);
    // one column, the aggregate first: a group by (from disk it once read "group by svc" as part of a count's filter)
    got.c1 = ask("count where status >= 500 group by svc");
    assert.strictEqual(got.c1.value, byScore[0], label);
    assert.strictEqual(got.c1.verified, "passed", label);
    // previews written as queries: rows or the columns, never a parse error
    const head = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "head 3" });
    assert.ok(!head.isError && /slice: rows 1\.\.3 of/.test(head.text), `${label}: ${head.text.slice(0, 120)}`);
    const first = lens.call("lens_open", { path: "*.jsonl", query: "first 2 rows" });
    assert.ok(!first.isError && /slice: rows 1\.\.2 of/.test(first.text), `${label}: ${first.text.slice(-200)}`);
    const schema = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "schema" });
    assert.ok(!schema.isError && /svc/.test(schema.text) && /status/.test(schema.text), `${label}: ${schema.text.slice(0, 120)}`);
    assert.ok(Array.isArray(ask("top 5 group by svc with count").value), `${label}: top 5 stays the grammar's`);
    // an answer lists three row references and counts them all
    const refs = ask("count where status >= 500");
    if (refs.row_refs !== undefined) assert.ok(refs.row_refs.length <= 3, label);
    seen.push(got);
  }
  assert.deepStrictEqual(seen[1], seen[0], "the same answers in memory and from disk");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("✓ query spellings from round 21: hour(ts) = 14 as the hour of the day, like with a prefix, in (...), aggregate or where before group by, several aggregates, order by; the same in memory and from disk");
