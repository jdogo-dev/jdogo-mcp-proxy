"use strict";
// What the lens server sends a model is shorter (round 21, Gemini): no handle/version in answers, one time_zone,
// a tie told once, and example queries on the card. Lens.call itself is unchanged.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { compactAnswerObject, compactAnswerText, cardExamples, compactForModel } = require("../dist/lens-compact");
const { Lens } = require("../dist/lens");

const tie = {
  handle: "ctx_1", version: 1, expr: "top 3 group by hour(ts) with count", time_buckets: [{ bucket: "hour(ts)", zone: "UTC", rows: 9 }],
  value: ["a", "b", "c", "d"], leaders: [{ group: "a", score: 5 }], tied: true, tied_at_position: 3, cutoff_score: 2,
  tied_at_cutoff: ["c", "d"], tied_at_cutoff_count: 2, groups: [{ group: "a", score: 5 }, { group: "b", score: 3 }, { group: "c", score: 2 }, { group: "d", score: 2 }],
  total_rows: 9, verified: "not checked: group-by-tie",
};
const c = compactAnswerObject(tie);
assert.deepStrictEqual(Object.keys(c), ["expr", "time_zone", "value", "tied", "tied_at_cutoff", "groups", "total_rows", "verified"]);
assert.strictEqual(c.time_zone, "UTC");
// another zone, or a bucket with more than zone and rows, stays as it is
const z = compactAnswerObject({ ...tie, time_buckets: [{ bucket: "hour(ts)", zone: "+02:00", rows: 9 }] });
assert.ok(z.time_buckets && !("time_zone" in z));
const cmp = compactAnswerObject({ ...tie, time_buckets: [{ bucket: "hour(ts)", zone: "UTC", rows: 9, compared_as: "hour of the day, 0-23" }] });
assert.ok(cmp.time_buckets);
// groups without scores keep the tie fields
const noScores = compactAnswerObject({ ...tie, groups: ["a", "b"] });
assert.ok("leaders" in noScores && "cutoff_score" in noScores);
// text: a JSON answer, a card + answer, and anything else untouched
assert.ok(!/"handle"/.test(compactAnswerText(JSON.stringify(tie))));
const card = "JDogo Lazy Context Handle: ctx_1 (x)\nSchema: a:num\nQuery: count\n" + JSON.stringify({ handle: "ctx_1", version: 1, expr: "count", value: 3 });
assert.ok(/^Query: count\n\{"expr":"count","value":3\}$/m.test(compactAnswerText(card)) && /ctx_1 \(x\)/.test(compactAnswerText(card)));
assert.strictEqual(compactAnswerText("not json"), "not json");
assert.strictEqual(compactForModel("jdogo_ctx", JSON.stringify(tie), true), JSON.stringify(tie), "errors untouched");
assert.strictEqual(compactForModel("lens_list", "x"), "x");
// examples from the schema and sample, and none without a schema
const ex = cardExamples("Schema: ts:str,service:str,status:num,latency_ms:num,request_id:str,_file:str,_line:num\nSample(1/9): @ts,service,status,latency_ms,request_id,_file,_line\n2026-12-18T00:08:23.730Z,catalog,200,48,req-1,a.jsonl,1\n");
assert.strictEqual(ex, 'Queries look like: count where status >= 200 | top 5 group by service with count | top 3 group by day(ts) with count | avg(latency_ms) where service = "catalog" | top 3 group by service, hour(ts) with count');
assert.strictEqual(cardExamples("no schema"), null);

// every example on a real card runs, and the server sends the short forms while Lens.call keeps the full ones
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-compact-")));
try {
  fs.mkdirSync(path.join(dir, "app"));
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push(JSON.stringify({ ts: `2026-12-${10 + (i % 3)}T${String(i % 24).padStart(2, "0")}:00:00Z`, svc: ["a", "b", "c"][i % 3], status: i % 7 === 0 ? 500 : 200, ms: i * 3, request_id: `r${i}` }));
  fs.writeFileSync(path.join(dir, "app", "x.jsonl"), rows.join("\n") + "\n");
  const lens = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 1e9 });
  const full = lens.call("lens_open", { path: "app/*.jsonl" }).text;
  const shown = compactForModel("lens_open", full);
  const line = shown.split("\n").find((l) => l.startsWith("Queries look like: "));
  assert.ok(line, shown);
  const h = /ctx_[0-9a-f]{16}/.exec(full)[0];
  for (const q of line.slice("Queries look like: ".length).split(" | ")) assert.ok(!lens.call("jdogo_ctx", { op: "query", handle: h, expr: q }).isError, q);
  assert.ok(/"handle"/.test(lens.call("jdogo_ctx", { op: "query", handle: h, expr: "count" }).text), "Lens.call keeps the handle");
  const msgs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lens_open", arguments: { path: "app/*.jsonl", query: "count where status >= 500" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "dist", "cli.js"), "lens", "--root", dir], { input: msgs, encoding: "utf8" });
  const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  const text = out.find((m) => m.id === 2).result.content[0].text;
  // an answer that is JSON: the JSON first, as it was (clients parse it), then the plain answer line
  const { toContent } = require("../dist/lens-compact");
  const h2 = /ctx_[0-9a-f]{16}/.exec(full)[0];
  const c3 = toContent(compactForModel("jdogo_ctx", lens.call("jdogo_ctx", { op: "query", handle: h2, expr: "count" }).text, false, true));
  assert.strictEqual(c3.length, 2);
  assert.strictEqual(JSON.parse(c3[0].text).value, 60, "the first block is the JSON");
  assert.strictEqual(c3[1].text, "Answer: 60 (exact, checked)");
  assert.strictEqual(toContent("card\nQuery: q\nAnswer: 1 (exact, checked)\n{}").length, 1, "a card stays one block");
  assert.ok(!/^Queries look like: /m.test(text) && !/^Sample\(/m.test(text) && /^Schema: /m.test(text), text);
  const answer = JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
  assert.ok(!("handle" in answer) && !("version" in answer) && answer.expr === "count where status >= 500" && answer.value === 9, JSON.stringify(answer));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
// columns in lens_open's description, from each file's first lines
{
  const { peekColumns, columnsLine } = require("../dist/lens-columns");
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-cols-")));
  try {
    const w = (n, t) => { fs.writeFileSync(path.join(d, n), t); return path.join(d, n); };
    assert.deepStrictEqual(peekColumns(w("a.jsonl", '{"x":1,"y":2}\n{"x":3,"z":4}\n')), ["x", "y", "z"]);
    assert.deepStrictEqual(peekColumns(w("b.csv", '\uFEFFid,"full name",amt\r\n1,"A, B",3\r\n')), ["id", "full name", "amt"]);
    assert.deepStrictEqual(peekColumns(w("c.tsv", "a\tb\n1\t2\n")), ["a", "b"]);
    assert.deepStrictEqual(peekColumns(w("d.json", '[{"k":1},{"k":2,"v":3}]')), ["k", "v"]);
    assert.strictEqual(peekColumns(w("e.json", '{"not":"rows"}')), null);
    assert.strictEqual(peekColumns(w("f.jsonl", "not json\n")), null);
    // a big file: only the first 64 KB are read, and a cut last line is skipped
    const big = Array.from({ length: 5000 }, (_, i) => JSON.stringify({ n: i, s: "x".repeat(20) })).join("\n");
    assert.deepStrictEqual(peekColumns(w("g.jsonl", big)), ["n", "s"]);
    assert.strictEqual(peekColumns(w("h.json", "[" + big.split("\n").join(",") + "]")), null, "a JSON file over the peek is left to its card");
    assert.strictEqual(columnsLine([{ path: "a.jsonl", full: path.join(d, "a.jsonl") }]), "Columns: x, y, z.");
    assert.strictEqual(columnsLine([{ path: "g.jsonl", full: path.join(d, "g.jsonl") }, { path: "g2", full: w("g2.jsonl", '{"n":1,"s":"a"}\n') }]), "Columns (every file): n, s.");
    assert.strictEqual(columnsLine([{ path: "a.jsonl", full: path.join(d, "a.jsonl") }, { path: "b.csv", full: path.join(d, "b.csv") }]), "Columns: a.jsonl: x, y, z; b.csv: id, full name, amt.");
    assert.strictEqual(columnsLine([{ path: "a.jsonl", full: path.join(d, "a.jsonl") }, { path: "e.json", full: path.join(d, "e.json") }]), null, "one unknown: none");
    assert.strictEqual(columnsLine([{ path: "w", full: w("w.csv", Array.from({ length: 400 }, (_, i) => `col${i}`).join(",") + "\n") }]), null, "too long");
    // in the description, for named files
    const l = new Lens({ roots: [d], maxFileBytes: 1e9, maxMemoryBytes: 1e9 });
    const desc = l.tools().find((t) => t.name === "lens_open").description;
    assert.ok(/your first call should carry the query/.test(desc) && !/Columns:/.test(desc), "files differ and one is unknown: no columns line");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// a card whose query is answered keeps the handle, schema and how to ask more; a tie or a note keeps more
{
  const { answeredCard } = require("../dist/lens-compact");
  const head = "JDogo Lazy Context Handle: ctx_1 (x)\nSchema: a:num\nSample(1/9): @a\n1\nUse `jdogo_ctx` (handle=\"ctx_1\", op=query).\nQueries look like: count | count where a > 0\nFiles (2): x (4 rows), y (5 rows).\nEach row has _file (its file) and _line (its line in that file), so you can ...\n";
  const ok = head + "\nQuery: count\n" + JSON.stringify({ expr: "count", value: 9, complete: true, verified: "passed" });
  assert.strictEqual(answeredCard(ok), 'JDogo Lazy Context Handle: ctx_1 (x)\nSchema: a:num\nUse `jdogo_ctx` (handle="ctx_1", op=query).\n\nQuery: count\n{"expr":"count","value":9,"complete":true,"verified":"passed"}');
  const tied = head + "\nQuery: top 1 group by a with count\n" + JSON.stringify({ expr: "x", value: ["1", "2"], verified: "not checked: group-by-tie" });
  assert.strictEqual(answeredCard(tied), tied, "a tie keeps the whole card");
  const partial = head + "\nQuery: count\n" + JSON.stringify({ expr: "count", value: 4, complete: false, verified: "passed" });
  assert.strictEqual(answeredCard(partial), partial, "an incomplete answer keeps the whole card");
  const noted = head.replace("Use `", "2 rows have the wrong number of fields: answers are incomplete.\nUse `") + "\nQuery: count\n" + JSON.stringify({ expr: "count", value: 9, verified: "passed" });
  assert.ok(/wrong number of fields/.test(answeredCard(noted)) && !/Sample/.test(answeredCard(noted)), "notes about the data stay");
  assert.ok(/^Queries look like: /m.test(compactForModel("lens_open", head)), "a card without a query keeps its examples");
}
// one tool: lens_open takes a handle; cards and errors point to it; a plain answer line for passed answers only
{
  const { answerLine, toLensOpen } = require("../dist/lens-compact");
  assert.strictEqual(answerLine({ value: 471, complete: true, verified: "passed" }), "Answer: 471 (exact, checked)");
  assert.strictEqual(answerLine({ value: ["a", "b"], groups: [{ group: "a", value: 5 }, { group: "b", value: 3 }, { group: "c", value: 1 }], complete: true, verified: "passed" }), "Answer: a (5), b (3) (exact, checked)");
  assert.strictEqual(answerLine({ value: [{ s: "a", "day(ts)": "2026-12-24" }], groups: [{ group: { s: "a", "day(ts)": "2026-12-24" }, value: 7 }], verified: "passed" }), "Answer: a / 2026-12-24 (7) (exact, checked)");
  assert.strictEqual(answerLine({ values: [{ aggregate: "count", value: 9, verified: "passed" }, { aggregate: "avg(x)", value: 1.5, verified: "passed" }], verified: "passed" }), "Answer: count = 9; avg(x) = 1.5 (exact, checked)");
  for (const o of [
    { value: 4, verified: "not checked: x" }, { value: 4, complete: false, verified: "passed" },
    { value: ["a", "b"], tied: true, groups: [], verified: "passed" }, { listing: true, values: ["r1"], verified: "passed" },
    { values: [{ aggregate: "count", value: 9, verified: "passed" }, { aggregate: "avg(x)", value: 1, verified: "not checked" }], verified: "passed" },
    { value: ["a"], groups: [{ group: "b", value: 1 }], verified: "passed" }, { value: { x: 1 }, verified: "passed" },
  ]) assert.strictEqual(answerLine(o), null, JSON.stringify(o));
  assert.strictEqual(toLensOpen('Use `jdogo_ctx` (handle="ctx_0123456789abcdef", op=query|slice).'), 'More queries: lens_open with {"handle": "ctx_0123456789abcdef", "query": "..."}.');
  assert.ok(/retry with lens_open \{"handle": "ctx_0123456789abcdef"/.test(toLensOpen("The file is open: retry with jdogo_ctx on ctx_0123456789abcdef.")));
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-one-")));
  try {
    fs.writeFileSync(path.join(d, "t.jsonl"), Array.from({ length: 30 }, (_, i) => JSON.stringify({ k: `k${i}`, s: i % 2 ? "x" : "y", n: i })).join("\n") + "\n");
    const l = new Lens({ roots: [d], maxFileBytes: 1e9, maxMemoryBytes: 1e9 });
    assert.deepStrictEqual(l.tools().map((t) => t.name), ["lens_open"]);
    assert.ok(l.oneTool() && /handle/.test(JSON.stringify(l.tools()[0].inputSchema)) && /ask more with lens_open's `handle`/.test(l.tools()[0].description));
    const h = /ctx_[0-9a-f]{16}/.exec(l.call("lens_open", { path: "t.jsonl" }).text)[0];
    const viaOpen = l.call("lens_open", { handle: h, query: "sum(n) where s = \"x\"" });
    assert.strictEqual(viaOpen.text, l.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(n) where s = \"x\"" }).text, "the same answer as jdogo_ctx");
    assert.strictEqual(JSON.parse(viaOpen.text).value, 225);
    assert.ok(/"columns"|"schema"|k:str|"k"/.test(l.call("lens_open", { handle: h }).text), "no query: the columns");
    assert.ok(l.call("lens_open", { handle: "ctx_ffffffffffffffff", query: "count" }).isError, "an unknown handle is an error");
    assert.ok(/Query: count/.test(l.call("lens_open", { path: "t.jsonl", handle: h, query: "count" }).text), "a path wins over a handle");
    const shown = compactForModel("lens_open", viaOpen.text, false, true);
    assert.ok(/^Answer: 225 \(exact, checked\)\n\{/.test(shown) && !/"handle"/.test(shown), shown);
    const card = compactForModel("lens_open", l.call("lens_open", { path: "t.jsonl" }).text, false, true);
    assert.ok(/^More queries: lens_open with \{"handle": "ctx_/m.test(card) && /^Queries look like: /m.test(card) && !/jdogo_ctx/.test(card), card);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// a group-by without top N lists every group up to 50; two group columns become a table in the server's answer
{
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-table-")));
  try {
    const rows = [];
    for (let s = 0; s < 6; s++) for (let day = 0; day < 5; day++) for (let k = 0; k <= s + day; k++) rows.push(JSON.stringify({ svc: `s${s}`, ts: `2026-12-2${day}T10:00:00Z`, n: k }));
    fs.writeFileSync(path.join(d, "t.jsonl"), rows.join("\n") + "\n");
    for (const budget of [1e9, 8 * 1024]) { // in memory and streamed from disk
      const l = new Lens({ roots: [d], maxFileBytes: 1e9, maxMemoryBytes: budget });
      const t = l.call("lens_open", { path: "t.jsonl", query: "count group by svc, day(ts)" }).text;
      const o = JSON.parse(t.slice(t.lastIndexOf("\n{") + 1));
      assert.strictEqual(o.groups.length, 30, `budget ${budget}: every group`);
      assert.strictEqual(o.total_groups, 30);
      const top = JSON.parse((x => x.slice(x.lastIndexOf("\n{") + 1))(l.call("lens_open", { path: "t.jsonl", query: "top 3 group by svc, day(ts) with count" }).text));
      assert.strictEqual(top.groups.length, 10, `budget ${budget}: top N keeps its own listing`);
      const shown = compactForModel("lens_open", t, false, true);
      const c = JSON.parse(shown.slice(shown.lastIndexOf("\n{") + 1));
      assert.ok(!("groups" in c), "the table replaces the list");
      assert.deepStrictEqual(Object.keys(c.table_by_svc), ["s0", "s1", "s2", "s3", "s4", "s5"]);
      assert.deepStrictEqual(c.table_by_svc.s5, { "2026-12-20": 6, "2026-12-21": 7, "2026-12-22": 8, "2026-12-23": 9, "2026-12-24": 10 });
    }
    // more than 50 groups: 10 listed, no table
    fs.writeFileSync(path.join(d, "t.jsonl"), Array.from({ length: 60 }, (_, i) => Array.from({ length: i + 1 }, () => JSON.stringify({ a: `a${i}`, b: "x" })).join("\n")).join("\n") + "\n");
    const l = new Lens({ roots: [d], maxFileBytes: 1e9, maxMemoryBytes: 1e9 });
    const t = l.call("lens_open", { path: "t.jsonl", query: "count group by a, b" }).text;
    const o = JSON.parse(t.slice(t.lastIndexOf("\n{") + 1));
    assert.ok(o.groups.length === 10 && o.total_groups === 60);
    assert.ok(!/table_by_/.test(compactForModel("lens_open", t, false, true)), "not every group listed: no table");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
console.log("✓ lens groups: every group up to 50 without top N, in memory and from disk; two columns as a table");
console.log("✓ lens one tool: lens_open takes a handle, texts point to it; a plain answer line only for passed, complete, untied answers");
console.log("✓ lens answered card: the sample, file list and notes go when the query is answered and passed; ties, incomplete answers and data notes keep them");
console.log("✓ lens columns: each file's columns from its first lines, in lens_open's description when they fit");
console.log("✓ lens compact: answers without handle/version, one time zone, a tie told once, example queries on the card; server only");
