// 4.5D time buckets: hour(ts), day(ts), month(ts), with an optional offset. Labels checked against the instants the
// test data was made from; the same answers in memory and from disk; values that are not times never look checked.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bucketOf, bucketQuery, parseOffset } = require("../dist/buckets");
const { Lens } = require("../dist/lens");

// ---- 1. the time parser
const B = (fn, offset = 0) => ({ call: fn, fn, source: "ts", offset, column: "__x" });
const label = (v, fn = "hour", offset = 0) => { const r = bucketOf(v, B(fn, offset)); return typeof r === "string" ? r : r.label; };
const cases = [
  ["2026-12-23T16:05:09Z", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23T16:59:59.999999Z", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23T16:05:09,5Z", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23T18:30:00+02:00", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23T18:30:00+0200", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23T11:00-05:30", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-12-23 16:05", "hour", 0, "2026-12-23T16:00Z"],        // no zone: read as UTC
  ["2026-12-23", "hour", 0, "2026-12-23T00:00Z"],
  ["2026-12-31T23:59:60Z", "hour", 0, "2026-12-31T23:00Z"],     // a leap second stays in its hour
  ["2027-01-01T01:00:00+05:00", "day", 0, "2026-12-31"],        // across the year in UTC
  ["2027-01-01T01:00:00+05:00", "month", 0, "2026-12"],
  ["2026-12-31T22:30:00Z", "day", 120, "2027-01-01"],           // and in a named offset
  ["2026-12-31T22:30:00Z", "hour", 330, "2027-01-01T04:00+05:30"],
  ["2026-12-31T22:30:00Z", "hour", -300, "2026-12-31T17:00-05:00"],
  ["2024-02-29T10:00:00Z", "day", 0, "2024-02-29"],
  [" 2026-12-23T16:05:09Z ", "hour", 0, "2026-12-23T16:00Z"],
  ["2026-02-30", "day", 0, "unreadable"], ["2025-02-29", "day", 0, "unreadable"], ["2026-13-01", "day", 0, "unreadable"],
  ["2026-12-23T24:00:00Z", "hour", 0, "unreadable"], ["2026-12-23T16:60:00Z", "hour", 0, "unreadable"],
  ["2026-12-23T16:00:00+19:00", "hour", 0, "unreadable"], ["2026-12-23T16:00:00+02:60", "hour", 0, "unreadable"],
  ["23/12/2026", "day", 0, "unreadable"], ["2026-12-23T16", "hour", 0, "unreadable"], ["yesterday", "day", 0, "unreadable"],
  [1766505909, "hour", 0, "unreadable"], [true, "hour", 0, "unreadable"], [{ t: 1 }, "hour", 0, "unreadable"],
  [null, "hour", 0, "missing"], [undefined, "hour", 0, "missing"], ["", "hour", 0, "missing"],
];
for (const [v, fn, off, want] of cases) assert.strictEqual(label(v, fn, off), want, `${fn}(${JSON.stringify(v)}) at ${off}`);
assert.strictEqual(bucketOf("2026-12-23T18:30:00+02:00", B("hour")).converted, true);
assert.strictEqual(bucketOf("2026-12-23T18:30:00+02:00", B("hour", 120)).converted, false);
assert.strictEqual(bucketOf("2026-12-23T18:30", B("hour")).zoned, false);
for (const [t, m] of [["UTC", 0], ["z", 0], ["+02:00", 120], ["-0530", -330], ["+18:00", 1080], ["+18:01", null], ["2", null], ["+2:00", null]]) assert.strictEqual(parseOffset(t), m, t);

// ---- 2. reading calls out of a query
const cols = new Set(["ts", "at", "msg", "__hour_ts"]);
let q = bucketQuery('top 1 group by hour(ts) with count where msg = "hour(ts)" and hour(ts) >= "x"', cols);
assert.strictEqual(q.buckets.length, 1, "the same call twice is one column");
assert.strictEqual(q.buckets[0].column, "__hour_ts_2", "a name the rows already use is not reused");
assert.strictEqual(q.expr, 'top 1 group by __hour_ts_2 with count where msg = "hour(ts)" and __hour_ts_2 >= "x"', "quoted text is left alone");
q = bucketQuery('rank group by day(ts), HOUR( at , "+02:00" ), day(ts, "UTC") with count', cols);
assert.deepStrictEqual(q.buckets.map((b) => [b.fn, b.source, b.offset]), [["day", "ts", 0], ["hour", "at", 120]], "UTC is the default zone");
assert.deepStrictEqual(bucketQuery("count where hour(nope) = 1", cols), { error: "hour(nope): there is no column nope" });
assert.ok(/is not an offset/.test(bucketQuery('count where hour(ts, "CET") = 1', cols).error));
assert.strictEqual(bucketQuery("count where hours(ts) = 1", cols), null);
assert.strictEqual(bucketQuery('count where msg = "day(ts)"', cols), null);

// ---- 3. generated logs: answers against the instants they were made from, in memory and from disk
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-buckets-"));
try {
  let seed = 45;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const offsets = [0, 120, -300, 330];
  const two = (n) => String(n).padStart(2, "0");
  const write = (ms, off) => {
    const t = new Date(ms + off * 60000);
    const z = off === 0 ? "Z" : `${off < 0 ? "-" : "+"}${two(Math.floor(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
    return `${t.toISOString().slice(0, 19)}${z}`;
  };
  const start = Date.UTC(2026, 11, 30, 18);
  const truth = { hour: new Map(), day: new Map(), dayPlus2: new Map() };
  const add = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  const files = { clean: [], dirty: [] };
  for (const name of ["a", "b", "c"]) {
    const rows = [];
    for (let i = 0; i < 1500; i++) {
      const ms = start + Math.floor(rand() * 3 * 86400000);
      const off = offsets[Math.floor(rand() * offsets.length)];
      const svc = ["pay", "auth", "web"][Math.floor(rand() * 3)];
      rows.push({ ts: write(ms, off), svc, n: i });
      const u = new Date(ms).toISOString(), p = new Date(ms + 7200000).toISOString();
      if (svc === "pay") { add(truth.hour, `${u.slice(0, 13)}:00Z`); add(truth.day, u.slice(0, 10)); add(truth.dayPlus2, p.slice(0, 10)); }
    }
    files.clean.push([name, rows]);
  }
  fs.mkdirSync(path.join(root, "clean"));
  for (const [name, rows] of files.clean) fs.writeFileSync(path.join(root, "clean", `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.mkdirSync(path.join(root, "dirty"));
  fs.copyFileSync(path.join(root, "clean", "a.jsonl"), path.join(root, "dirty", "a.jsonl"));
  fs.writeFileSync(path.join(root, "dirty", "b.jsonl"), [{ ts: "soon", svc: "pay" }, { ts: 1766505909, svc: "pay" }, { svc: "pay" }, { ts: null, svc: "web" }].map((r) => JSON.stringify(r)).join("\n") + "\n");

  const top = (m) => [...m].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  const expectAll = (m) => [...m].sort().map(([k, v]) => [k, v]);
  const cfg = { roots: [fs.realpathSync(root)], maxFileBytes: 64 << 20, maxMemoryBytes: 64 << 20 };
  const answers = [];
  for (const [label, conf] of [["memory", cfg], ["disk", { ...cfg, maxMemoryBytes: 2_000_000, streamUnions: true }]]) {
    const lens = new Lens(conf);
    const opened = lens.call("lens_open", { path: "clean/*.jsonl" });
    const h = /ctx_[0-9a-f]{16}/.exec(opened.text)[0];
    assert.strictEqual(lens.isStreamed(h), label === "disk", label);
    const ask = (expr) => { const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr }); assert.ok(!r.isError, `${label} ${expr}: ${r.text}`); const o = JSON.parse(r.text); delete o.handle; delete o.streamed; delete o.row_refs; delete o.row_refs_total; return o; };
    const hours = ask('top 50 group by hour(ts) with count where svc = "pay"');
    const want = top(truth.hour);
    assert.strictEqual(hours.total_groups, truth.hour.size, label);
    for (const g of hours.groups) assert.strictEqual(g.value, truth.hour.get(g.group), `${label} ${g.group}`);
    assert.strictEqual(hours.verified === "passed" || /^not checked: group-by-tie/.test(hours.verified), true, `${label}: ${hours.verified}`);
    const best = ask('top 1 group by hour(ts) with count where svc = "pay"');
    if (want[0][1] !== want[1][1]) assert.deepStrictEqual([best.value, best.verified], [want[0][0], "passed"], label);
    else assert.ok(best.tied && best.tied_at_cutoff.includes(want[0][0]), `${label}: ${JSON.stringify(best).slice(0, 300)}`);
    assert.deepStrictEqual(hours.time_buckets, [{ bucket: "hour(ts)", zone: "UTC", rows: 4500, converted_from_other_offsets: hours.time_buckets[0].converted_from_other_offsets }], label);
    assert.ok(hours.time_buckets[0].converted_from_other_offsets > 3000 && hours.complete === true, label);
    const days = ask('rank group by day(ts) with count where svc = "pay"');
    assert.deepStrictEqual(days.groups.map((g) => [g.group, g.value]).sort(), expectAll(truth.day), label);
    assert.strictEqual(days.verified, "passed", label);
    const plus2 = ask('rank group by day(ts, "+02:00") with count where svc = "pay"');
    assert.deepStrictEqual(plus2.groups.map((g) => [g.group, g.value]).sort(), expectAll(truth.dayPlus2), `${label}: days in +02:00`);
    const one = [...truth.hour][3];
    const c = ask(`count where svc = "pay" and hour(ts) = "${one[0]}"`);
    assert.strictEqual(c.value, one[1], label);
    assert.strictEqual(c.verified, "passed", label);
    const multi = ask("top 3 group by svc, month(ts) with count");
    assert.deepStrictEqual(multi.group_columns, ["svc", "month(ts)"], label);
    // a query that reads the rows more than once from disk (a sample, then every row): each value counted once
    const med = ask(`median(n) where hour(ts) = "${one[0]}"`);
    assert.strictEqual(med.time_buckets[0].rows, 4500, `${label}: ${JSON.stringify(med.time_buckets)}`);
    answers.push([hours, days, plus2, c, multi, med]);
    // one call: open and answer
    const both = lens.call("lens_open", { path: "clean/*.jsonl", query: 'top 1 group by day(ts) with count where svc = "pay"' });
    assert.ok(!both.isError && /"time_buckets"/.test(both.text), both.text.slice(-300));
    // values that are not times: the answer says so and is never "passed"
    const d = new Lens(conf);
    const dh = /ctx_[0-9a-f]{16}/.exec(d.call("lens_open", { path: "dirty/*.jsonl" }).text)[0];
    const dr = JSON.parse(d.call("jdogo_ctx", { op: "query", handle: dh, expr: 'rank group by day(ts) with count where svc = "pay"' }).text);
    assert.strictEqual(dr.complete, false, label);
    assert.ok(/^incomplete: 2 value\(s\) of ts are not times/.test(dr.verified), `${label}: ${dr.verified}`);
    assert.deepStrictEqual([dr.time_buckets[0].not_times, dr.time_buckets[0].missing, dr.time_buckets[0].example], [2, 2, '"soon"'], label);
    assert.ok(/there is no column nope/.test(d.call("jdogo_ctx", { op: "query", handle: dh, expr: "count where day(nope) = 1" }).text), label);
  }
  assert.deepStrictEqual(answers[1], answers[0], "the same answers in memory and from disk");

  // ---- 4. data is never renamed: values that look like generated column names come back exactly as they are
  fs.mkdirSync(path.join(root, "names"));
  const named = [
    { ts: "2026-01-01T00:15:00+02:00", svc: "__hour_ts" },  // the reviewer's three spellings of one instant
    { ts: "2025-12-31T22:15:00Z", svc: "__hour_ts" },
    { ts: "2025-12-31T22:15:00", svc: "__hour_ts_p120" },
    { ts: "2025-12-31T23:15:00Z", svc: "__jdogo_group" },
    { ts: "2025-12-31T23:45:00Z", svc: "hour(ts)" },
  ];
  fs.writeFileSync(path.join(root, "names", "a.jsonl"), named.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const seenNames = [];
  for (const [label, conf] of [["memory", cfg], ["disk", { ...cfg, streamUnions: true }]]) {
    const lens = new Lens(conf);
    const h = /ctx_[0-9a-f]{16}/.exec(lens.call("lens_open", { path: "names/*.jsonl" }).text)[0];
    assert.strictEqual(lens.isStreamed(h), label === "disk");
    const ask = (expr) => { const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr }); const o = JSON.parse(r.text); delete o.handle; delete o.streamed; delete o.row_refs; delete o.row_refs_total; return o; };
    let a = ask('top 1 group by svc with count where hour(ts) = "2025-12-31T22:00Z"');
    assert.deepStrictEqual([a.value, a.verified], ["__hour_ts", "passed"], `${label}: ${JSON.stringify(a)}`);
    assert.deepStrictEqual(a.groups, [{ group: "__hour_ts", value: 2 }, { group: "__hour_ts_p120", value: 1 }], label);
    a = ask("rank group by svc with count");
    assert.deepStrictEqual(a.value, ["__hour_ts", "__hour_ts_p120", "__jdogo_group", "hour(ts)"], label);
    // two buckets of one column in different zones keep their own names
    a = ask('rank group by hour(ts), hour(ts, "+02:00") with count');
    assert.deepStrictEqual(a.group_columns, ["hour(ts)", 'hour(ts, "+02:00")'], label);
    assert.deepStrictEqual(a.groups[0], { group: { "hour(ts)": "2025-12-31T22:00Z", 'hour(ts, "+02:00")': "2026-01-01T00:00+02:00" }, value: 3, key: '"2025-12-31T22:00Z" | "2026-01-01T00:00+02:00"' }, label);
    assert.strictEqual(a.verified, "passed", label);
    a = ask('rank group by day(ts), day(ts, "+02:00") with count');
    assert.deepStrictEqual(a.groups.map((g) => [g.group["day(ts)"], g.group['day(ts, "+02:00")'], g.value]), [["2025-12-31", "2026-01-01", 5]], label);
    // a value equal to the multi-column key name, and the label holding it
    a = ask('rank group by svc, day(ts) with count where svc = "__jdogo_group"');
    assert.deepStrictEqual(a.groups, [{ group: { svc: "__jdogo_group", "day(ts)": "2025-12-31" }, value: 1, key: '"__jdogo_group" | "2025-12-31"' }], label);
    // a hint keyed by a bucket column names the call; its values are data
    a = ask('count where hour(ts) = "2025-12-31T21:00Z"');
    assert.strictEqual(a.value, 0, label);
    if (a.hint) assert.deepStrictEqual(Object.keys(a.hint), ["hour(ts)"], `${label}: ${JSON.stringify(a.hint)}`);
    // an error keeps the query's quoted text as written
    const e = lens.call("jdogo_ctx", { op: "query", handle: h, expr: 'count where nope = "__hour_ts" and hour(ts) = "x"' });
    assert.ok(e.isError && !/hour\(ts\)_|__hour_ts_?\d/.test(e.text), `${label}: ${e.text}`);
    seenNames.push(ask('rank group by svc, hour(ts) with count'));
  }
  assert.deepStrictEqual(seenNames[1], seenNames[0], "the same in memory and from disk");
  assert.ok(seenNames[0].groups.some((g) => g.group.svc === "hour(ts)" && g.group["hour(ts)"] === "2025-12-31T23:00Z"), "a value spelled like the call stays a value");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("✓ time buckets: ISO 8601 parsing and calendar checks, offsets, labels against the source instants, the same in memory and from disk, values that are not times make answers incomplete");
