// `lens`: table files as handles. Parsing (CSV quoting, typing), the folder boundary, limits, and an MCP session.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { Lens, parseLensArgs, parseDelimited, typedRows, rowsFromFile, resolveInRoots, quoteLongNumbers, significantDigits } = require("../dist/lens");

// 1. CSV: quotes, doubled quotes, newlines in fields, CRLF, BOM, trailing newline
assert.deepStrictEqual(parseDelimited('﻿a,b\r\n"x,1","say ""hi"""\n"two\nlines",\n', ","),
  [["a", "b"], ["x,1", 'say "hi"'], ["two\nlines", ""]]);
assert.throws(() => parseDelimited('a\n"open', ","), /unterminated/);

// 2. typing: numbers only when the whole column is plain numbers; ids with leading zeros stay text; empty is null
const t = typedRows([["id", "zip", "amt", "ok", "", "id"], ["1", "00123", "1.5", "true", "x", "a"], ["2", "12345", "", "false", "y", "b"], ["3", "1", "-2e3", "", "z"]]);
assert.deepStrictEqual(t.columns, ["id", "zip", "amt", "ok", "column_5", "id_2"]);
assert.deepStrictEqual(t.rows[0], { id: 1, zip: "00123", amt: 1.5, ok: true, column_5: "x", id_2: "a" });
assert.deepStrictEqual(t.rows[2], { id: 3, zip: "1", amt: -2000, ok: null, column_5: "z", id_2: null });
assert.strictEqual(t.ragged, 1);

// 3. JSONL skips non-object lines and says so; JSON finds the array inside an object
const jl = rowsFromFile("x.jsonl", '{"a":1}\nnot json\n[1]\n{"a":2}\n');
assert.strictEqual(jl.rows.length, 2);
assert.ok(jl.note.includes("2 lines"));
assert.strictEqual(rowsFromFile("x.json", '{"meta":{},"items":[{"a":1},{"a":2}]}').rows.length, 2);
assert.throws(() => rowsFromFile("x.json", '{"a":1}'));
assert.throws(() => rowsFromFile("x.xlsx", ""), /unsupported/);

// 4. the folder boundary and limits
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-")));
try {
  const root = path.join(tmp, "root");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "secret.csv"), "a\n1\n");
  fs.writeFileSync(path.join(root, "sub", "t.csv"), "id,v\n" + Array.from({ length: 50 }, (_, i) => `${i},${i * 2}`).join("\n"));
  fs.symlinkSync(path.join(tmp, "secret.csv"), path.join(root, "link.csv"));
  const roots = [root];
  assert.ok("path" in resolveInRoots(roots, "sub/t.csv"));
  assert.ok("error" in resolveInRoots(roots, "../secret.csv"));
  assert.ok("error" in resolveInRoots(roots, path.join(tmp, "secret.csv")));
  assert.ok("error" in resolveInRoots(roots, "link.csv"), "a symlink out of the root was followed");
  assert.ok("error" in resolveInRoots(roots, "sub"));

  const lens = new Lens(parseLensArgs(["--root", root]));
  assert.ok(lens.call("lens_list", {}).text.includes("sub/t.csv"));
  const opened = lens.call("lens_open", { path: "sub/t.csv" });
  assert.ok(!opened.isError && opened.text.includes("rows=50"), opened.text);
  const h = opened.text.match(/ctx_[a-f0-9]{16}/)[0];
  const q = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v) where id >= 40" }).text);
  assert.strictEqual(q.value, 2 * (40 + 41 + 42 + 43 + 44 + 45 + 46 + 47 + 48 + 49));
  assert.strictEqual(q.verified, "passed");
  assert.ok(lens.call("lens_open", { path: "link.csv" }).isError);
  const small = new Lens(parseLensArgs(["--root", root, "--max-file-mb", "0.0001"]));
  assert.ok(/above the limit/.test(small.call("lens_open", { path: "sub/t.csv" }).text));
  assert.strictEqual(typeof parseLensArgs([]), "string");
  assert.strictEqual(typeof parseLensArgs(["--root", path.join(tmp, "nope")]), "string");

  // 5. an MCP session over stdio
  const msgs = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lens_open", arguments: { path: "sub/t.csv" } } },
    { jsonrpc: "2.0", id: 4, method: "nope" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "dist", "cli.js"), "lens", "--root", root], { input: msgs, encoding: "utf8" });
  const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.strictEqual(out.length, 4);
  // one file, named in lens_open's description: lens_list is not offered (round 21), and the instructions say so
  // the files are named: lens_open is the only tool (it takes a handle for more queries); jdogo_ctx still answers
  assert.deepStrictEqual(out[1].result.tools.map((x) => x.name), ["lens_open"]);
  // the instructions are enough alone (round 21: Gemini read the schema files): files, columns and grammar, no lens_list
  const ins = out[0].result.instructions;
  assert.ok(/call lens_open again with the handle/.test(ins) && !/jdogo_ctx/.test(ins), ins);
  // (no columns here: link.csv leads outside the root, so its columns are not read and the line is left out)
  assert.ok(/Files: link\.csv, sub\/t\.csv\./.test(ins) && !/Columns: /.test(ins) && /Grammar: /.test(ins) && !/lens_list/.test(ins), ins);
  assert.ok(out[2].result.content[0].text.startsWith("JDogo Lazy Context Handle"));
  assert.strictEqual(out[3].error.code, -32601);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("✓ lens: CSV/TSV/JSON/JSONL parsing and typing, folder boundary (.., absolute, symlinks), limits, MCP stdio session");

// ---- 4.1.1 regressions
{
  // duplicate headers never overwrite a column: a,a,a_2 keeps all three values
  const d = typedRows([["a", "a", "a_2"], ["1", "2", "3"]]);
  assert.deepStrictEqual(d.columns, ["a", "a_3", "a_2"]);
  assert.deepStrictEqual(d.rows[0], { a: 1, a_3: 2, a_2: 3 });
  const e = typedRows([["x", "x", "x", "x_2"], ["1", "2", "3", "4"]]);
  assert.strictEqual(new Set(e.columns).size, 4);
  assert.deepStrictEqual(Object.values(e.rows[0]).sort(), [1, 2, 3, 4]);

  // numbers longer than a double holds exactly stay text, as written
  assert.strictEqual(significantDigits("9007199254740993"), 16);
  assert.strictEqual(significantDigits("-0.000123400"), 4);
  assert.strictEqual(significantDigits("62003.94"), 7);
  const c = rowsFromFile("x.csv", "id,v,amt\n9007199254740993,1,12345678901234.56\n12,2,1.5\n");
  assert.deepStrictEqual(c.rows[0], { id: "9007199254740993", v: 1, amt: "12345678901234.56" });
  assert.strictEqual(c.rows[1].id, 12); // only the long cell stays text, as in JSON (4.3); 4.2 made the whole column text
  assert.ok(/kept as text.*id, amt/.test(c.note), c.note);
  const safe = rowsFromFile("x.csv", "id\n900719925474099\n");
  assert.strictEqual(safe.rows[0].id, 900719925474099);
  const j = rowsFromFile("x.json", '{"rows":[{"id":9007199254740993,"s":"9007199254740993 in text","n":1.25,"e":1e400}]}');
  assert.strictEqual(j.rows[0].id, "9007199254740993");
  assert.strictEqual(j.rows[0].s, "9007199254740993 in text");
  assert.strictEqual(j.rows[0].n, 1.25);
  assert.strictEqual(j.rows[0].e, "1e400"); // outside the 64-bit range: kept as written, not Infinity (4.1.2)
  assert.ok(/2 numbers/.test(j.note), j.note);
  const l = rowsFromFile("x.jsonl", '{"id":12345678901234567890}\n{"id":"a\\"9999999999999999"}\n');
  assert.strictEqual(l.rows[0].id, "12345678901234567890");
  assert.strictEqual(l.rows[1].id, 'a"9999999999999999');
  assert.deepStrictEqual(quoteLongNumbers('{"a":"x\\\\",  "b":12345678901234567}'), { text: '{"a":"x\\\\",  "b":"12345678901234567"}', count: 1 });

  // a returned handle always answers; a file too big for --max-memory-mb is streamed from disk instead (4.2)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-mem-")));
  try {
    fs.writeFileSync(path.join(dir, "big.csv"), "k,v\n" + Array.from({ length: 6000 }, (_, i) => `${i},${"x".repeat(200)}`).join("\n"));
    fs.writeFileSync(path.join(dir, "wide.csv"), "a,b,c,d,e,f,g,h\n" + Array.from({ length: 20000 }, (_, i) => `${i % 10},1,2,3,4,5,6,7`).join("\n"));
    fs.writeFileSync(path.join(dir, "ok.csv"), "k,v\n1,2\n3,4\n");
    const small = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 1024 * 1024 });
    const big = small.call("lens_open", { path: "big.csv" });
    assert.ok(!big.isError && /rows=6000 streamed/.test(big.text) && /bigger than --max-memory-mb/.test(big.text), big.text);
    const wide = small.call("lens_open", { path: "wide.csv" }); // 340 KB on disk, more than 1 MB parsed
    assert.ok(!wide.isError && /streamed/.test(wide.text) && /once parsed/.test(wide.text), wide.text);
    const ok = small.call("lens_open", { path: "ok.csv" });
    assert.ok(!/streamed/.test(ok.text), ok.text);
    const h = ok.text.match(/ctx_[0-9a-f]+/)[0];
    assert.ok(small.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" }).text.includes("6"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.1.1: unique column names, numbers over 15 digits kept exact, no handle that cannot answer");

// 4.1.2: no wrong or incomplete answer is reported as verified "passed" (cases from the 24 December 2026 review)
{
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-412-")));
  try {
    const lens = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 64 * 1024 * 1024 });
    const q = (file, body, expr) => {
      fs.writeFileSync(path.join(dir, file), body);
      const opened = lens.call("lens_open", { path: file });
      assert.ok(!opened.isError, opened.text);
      const h = opened.text.match(/ctx_[0-9a-f]+/)[0];
      const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr });
      return r.isError ? { error: r.text } : JSON.parse(r.text);
    };

    // 1. eleven 15-digit values: exact total past 2^53 (reference: BigInt)
    const eleven = q("eleven.csv", "v\n" + Array(11).fill("999999999999999").join("\n") + "\n", "sum(v)");
    assert.strictEqual(eleven.value, (999999999999999n * 11n).toString());
    assert.strictEqual(eleven.verified, "passed");
    assert.strictEqual(eleven.complete, true);

    // 2. a value kept as text to stay exact is added exactly, not left out
    const mixed = q("mixed.json", '[{"v":1},{"v":9007199254740993}]', "sum(v)");
    assert.strictEqual(mixed.value, "9007199254740994");
    assert.strictEqual(mixed.added_exactly_from_text, 1);
    assert.strictEqual(mixed.matched_rows, 2);
    assert.strictEqual(mixed.verified, "passed");
    assert.strictEqual(mixed.complete, true);
    //    ... but an average cannot use it: the answer says it is incomplete
    const mixedAvg = q("mixed2.json", '[{"v":1},{"v":9007199254740993}]', "avg(v)");
    assert.strictEqual(mixedAvg.value, 1);
    assert.strictEqual(mixedAvg.skipped_non_numeric, 1);
    assert.strictEqual(mixedAvg.complete, false);
    assert.match(mixedAvg.verified, /^incomplete: 1 value is not a number and was left out$/);
    //    a real non-number ("N/A") is left out and reported, never "passed"
    const na = q("na.json", '[{"v":1,"k":"a"},{"v":"N/A","k":"a"},{"v":5,"k":"b"},{"v":"N/A","k":"b"}]', 'sum(v) where k = "a"');
    assert.strictEqual(na.value, 1);
    assert.strictEqual(na.skipped_non_numeric, 1);
    assert.strictEqual(na.complete, false);
    assert.match(na.verified, /^incomplete:/);

    // 3. out of range: 1e400 and 1e-400 are kept as written, and the answer says what was left out
    const huge = q("huge.json", '[{"v":1},{"v":1e400}]', "sum(v)");
    assert.strictEqual(huge.value, 1);
    assert.strictEqual(huge.complete, false);
    assert.match(huge.verified, /^incomplete:/);
    const tiny = q("tiny.jsonl", '{"v":1e-400}\n{"v":2}\n', "sum(v)");
    assert.strictEqual(tiny.value, 2);
    assert.strictEqual(tiny.complete, false);
    assert.match(tiny.verified, /^incomplete:/);
    const csvRange = q("range.csv", "v\n1\n1e400\n", "sum(v)");
    // as in JSON: the out-of-range cell stays text and is left out, never a total with Infinity in it (4.3)
    assert.strictEqual(csvRange.value, 1, JSON.stringify(csvRange));
    assert.strictEqual(csvRange.complete, false);
    assert.match(csvRange.verified, /^incomplete:/);

    // 4. a malformed JSONL line makes every answer over that file incomplete
    const bad = q("bad.jsonl", '{"v":1}\n{"v":2,,}\n{"v":3}\n', "sum(v)");
    assert.strictEqual(bad.value, 4);
    assert.strictEqual(bad.complete, false);
    assert.strictEqual(bad.verified, "incomplete: 1 line was not JSON objects and was skipped");

    //    a code written as text ("00042") is not a long number: left out and reported, not added
    const code = q("code.json", '[{"v":1},{"v":"00042"}]', "sum(v)");
    assert.strictEqual(code.value, 1);
    assert.strictEqual(code.complete, false);
    //    more than 10,000 skipped rows with a filter: only those the filter matches are counted, none is added
    const many = [];
    for (let i = 0; i < 12000; i++) many.push({ v: "12345678901234567", k: i < 5 ? "a" : "b" });
    many.push({ v: 3, k: "a" });
    const big = q("many.json", JSON.stringify(many), 'sum(v) where k = "a"');
    assert.strictEqual(big.value, 3);
    assert.strictEqual(big.skipped_non_numeric, 5);
    assert.strictEqual(big.complete, false);

    // a clean file still passes
    const clean = q("clean.csv", "v\n0.1\n0.2\n", "sum(v)");
    assert.strictEqual(clean.value, 0.3);
    assert.strictEqual(clean.verified, "passed");
    assert.strictEqual(clean.complete, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.1.2: exact totals, values kept as text added exactly, out-of-range and skipped input never \"passed\"");

// ---- 4.2: files bigger than --max-memory-mb are streamed from disk
{
  const { indexTable, readRows } = require("../dist/stream");
  const MB = 1024 * 1024;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-stream-")));
  const strip = (text) => text.replace(/ctx_[0-9a-f]{16}/g, "ctx_H");
  const handleOf = (r) => { assert.ok(!r.isError, r.text); return r.text.match(/ctx_[0-9a-f]{16}/)[0]; };
  const RAGGED_ONLY = /^incomplete: 60 rows had a different number of fields than the header[^;]*$/;
  try {
    // a CSV of about 2 MB with everything the parser handles: BOM, CRLF, quoted commas, quotes and newlines, blank
    // lines, short and long rows, empty cells, ids with leading zeros, numbers longer than a double, repeated headers
    const lines = ["id,region,amount,price,zip,big,note,flag,a,a,a_2"];
    for (let i = 0; i < 30000; i++) {
      const note = i % 97 === 0 ? `"multi\nline ""${i}"", ok"` : i % 5 === 0 ? `"x,${i}"` : `n${i}`;
      const amount = i % 11 === 0 ? "" : String(i % 1000);
      const big = (9007199254740993n + BigInt(i)).toString();
      let row = `${i},${["north", "south", "east", "west"][i % 4]},${amount},${(i % 300) / 4},${String(i % 1000).padStart(5, "0")},${big},${note},${i % 2 === 0},${i % 3},${i % 7},${i % 13}`;
      if (i % 1009 === 0) row = `${i},short`; // fewer fields than the header
      if (i % 1013 === 5) row += ",extra"; // more
      lines.push(row);
      if (i % 4001 === 0) lines.push("");
    }
    const csvText = "\ufeff" + lines.join("\r\n") + "\r\n";
    fs.writeFileSync(path.join(dir, "big.csv"), csvText);
    assert.ok(Buffer.byteLength(csvText) > MB, "the test file must be bigger than --max-memory-mb");

    // the index reads every row back exactly as the in-memory parser does
    const mem = rowsFromFile("big.csv", csvText);
    const t = indexTable(path.join(dir, "big.csv"), "csv", { maxIndexBytes: MB, readBytes: 64 * 1024 });
    assert.strictEqual(t.rowCount, mem.rows.length);
    assert.deepStrictEqual(readRows(t, 0, t.rowCount), mem.rows);
    assert.deepStrictEqual(readRows(t, 12345, 12350), mem.rows.slice(12345, 12350));
    assert.strictEqual(t.notes.join("; "), mem.note);
    assert.deepStrictEqual(t.columns, ["id", "region", "amount", "price", "zip", "big", "note", "flag", "a", "a_3", "a_2"]);
    assert.strictEqual(mem.rows[1].big, "9007199254740994"); // 4.1.1: long numbers stay text
    assert.strictEqual(mem.rows[1].zip, "00001");

    const streamed = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: MB });
    const inMemory = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    const so = streamed.call("lens_open", { path: "big.csv" });
    const mo = inMemory.call("lens_open", { path: "big.csv" });
    const sh = handleOf(so), mh = handleOf(mo);
    assert.ok(streamed.isStreamed(sh) && !inMemory.isStreamed(mh));
    assert.ok(/rows=30000 streamed/.test(so.text), so.text);
    const line = (text, prefix) => text.split("\n").find((l) => l.startsWith(prefix));
    assert.strictEqual(line(so.text, "Schema:"), line(mo.text, "Schema:"));
    assert.strictEqual(line(so.text, "Sample("), line(mo.text, "Sample("));
    assert.strictEqual(line(so.text, "Note:"), line(mo.text, "Note:"));
    // it is charged for its index, not its rows
    assert.ok(t.indexBytes < MB / 2, `index ${t.indexBytes} bytes`);

    const both = (args) => [streamed.call("jdogo_ctx", { handle: sh, ...args }), inMemory.call("jdogo_ctx", { handle: mh, ...args })];
    // slice, snapshot and lookup give the same text as an in-memory handle
    for (const args of [
      { op: "slice" }, { op: "slice", offset: 29990, limit: 50 }, { op: "slice", offset: 9700, limit: 3, fields: ["id", "note", "big"] },
      { op: "snapshot", maxRows: 30 }, { op: "snapshot", maxRows: 5, format: "json" },
      { op: "lookup", field: "id", value: 19400 }, { op: "lookup", field: "region", value: "east", limit: 3 }, { op: "lookup", field: "zip", value: "00042" },
      { op: "lookup", field: "big", value: "9007199254741000" }, { op: "lookup", field: "id", value: -1 },
    ]) {
      const [a, b] = both(args);
      assert.ok(!a.isError, a.text);
      assert.strictEqual(strip(a.text), strip(b.text), JSON.stringify(args));
    }
    // count / sum / avg / min / max with where: computed in parts that fit, the same values
    for (const expr of ["count", 'count where region = "north"', "sum(amount)", 'sum(amount) where region = "west" and flag = true',
      "avg(amount)", "min(price) where amount > 500", "sum(note) where id < 20", "avg(note)", "max(id) where note = \"n7\"", "max(region)", "count(*) where a_3 = 2"]) {
      const [a, b] = both({ op: "query", expr }).map((r) => JSON.parse(r.text));
      assert.strictEqual(a.value, b.value, expr);
      assert.strictEqual(a.matched_rows, b.matched_rows, expr);
      assert.strictEqual(a.skipped_non_numeric, b.skipped_non_numeric, expr); // text cells skipped as in memory
      assert.strictEqual(a.total_rows, 30000);
      assert.ok(/read from disk in \d+ parts/.test(a.streamed) && a.streamed !== "read from disk in 1 part", a.streamed);
      // sums and averages of decimals add up exactly across parts too, so every answer is checked (4.3)
      // the file has 60 rows with too few or too many fields, so no answer over it is "passed" (4.3), in either mode
      assert.strictEqual(a.verified, b.verified, expr);
      if (!/\(note\)/.test(expr)) assert.match(a.verified, RAGGED_ONLY, expr);
      else assert.ok(/^incomplete: 60 rows had .*; \d+ values are not numbers/.test(a.verified), `${expr}: ${a.verified} ${JSON.stringify(b)}`);
    }
    // group by and count distinct also stream (4.3): one pass in parts, each group of each part recounted
    for (const expr of ['top group by region with sum(amount)', 'rank group by region with avg(price) where flag = true', "bottom 2 group by a_2 with sum(id)",
      "group by region with sum(amount) having > 3000000", "count distinct(zip)", 'count distinct(region) where amount > 900', "sum(price) by region"]) {
      const [a, b] = both({ op: "query", expr }).map((r) => { assert.ok(!r.isError, r.text); return JSON.parse(r.text); });
      assert.deepStrictEqual(a.value, b.value, expr);
      assert.match(a.verified, RAGGED_ONLY, `${expr}: ${a.verified}`);
      assert.match(b.verified, RAGGED_ONLY, `${expr} (in memory): ${b.verified}`);
      assert.ok(/read from disk in \d+ parts/.test(a.streamed) && a.streamed !== "read from disk in 1 part", a.streamed);
      if (b.groups) assert.deepStrictEqual(a.groups, b.groups, expr);
      if (b.total_groups !== undefined) assert.strictEqual(a.total_groups, b.total_groups, expr);
      assert.strictEqual(a.matched_rows, b.matched_rows, expr);
    }
    // a tie where the answer cuts: both list the tied groups instead of picking one
    const [gs, gm] = both({ op: "query", expr: "top group by region with count" }).map((r) => JSON.parse(r.text));
    assert.strictEqual(gs.tied, true);
    assert.strictEqual(gs.verified, "not checked: group-by-tie");
    assert.deepStrictEqual(gs.value.map(String).sort(), gm.value.map(String).sort());
    const typo = streamed.call("jdogo_ctx", { handle: sh, op: "query", expr: "median(amount) whre x" });
    assert.ok(typo.isError && /jdogo_query error/.test(typo.text), typo.text);
    // diff cannot stream
    const diff = streamed.call("jdogo_ctx", { handle: sh, op: "diff", fromVersion: 1 });
    assert.ok(diff.isError && /diff is not available/.test(diff.text) && /--max-memory-mb/.test(diff.text), diff.text);
    assert.ok(/available: \[1\]/.test(streamed.call("jdogo_ctx", { handle: sh, op: "slice", version: 2 }).text));
    // describe from the index
    const [ds, dm] = both({ op: "describe" }).map((r) => JSON.parse(r.text));
    assert.strictEqual(ds.recordCount, dm.recordCount);
    assert.deepStrictEqual(ds.fields, dm.fields);
    assert.ok(!ds.capabilities.includes("diff") && ds.streamed.file_bytes === Buffer.byteLength(csvText));
    assert.strictEqual(`Schema: ${ds.schema}`, line(mo.text, "Schema:"));
    // the individual tool names still work
    assert.ok(streamed.call("jdogo_query", { handle: sh, expr: "count" }).text.includes("30000"));

    // a wide file whose queried columns fit in half of --max-memory-mb: every query works, group by included,
    // with the same answer (and the same check) as in memory
    const wideRows = ["id,cat,score,pad"];
    for (let i = 0; i < 4000; i++) wideRows.push(`${i},c${i % 6},${(i * 7) % 101},${"p".repeat(600)}`);
    fs.writeFileSync(path.join(dir, "wide.csv"), wideRows.join("\n"));
    const ws = handleOf(streamed.call("lens_open", { path: "wide.csv" }));
    const wm = handleOf(inMemory.call("lens_open", { path: "wide.csv" }));
    assert.ok(streamed.isStreamed(ws));
    for (const expr of ["top 3 group by cat with sum(score)", "count distinct(cat)", "median(score)", "group by cat, score with count where score = 5", "rank group by cat with avg(score)"]) {
      const a = streamed.call("jdogo_ctx", { handle: ws, op: "query", expr });
      const b = inMemory.call("jdogo_ctx", { handle: wm, op: "query", expr });
      assert.ok(!a.isError, a.text);
      // group by and count distinct stream in parts (4.3): the same answer, without the in-memory row_refs
      const bare = (text) => { const o = JSON.parse(strip(text)); delete o.row_refs; delete o.row_refs_total; delete o.streamed; return o; };
      assert.deepStrictEqual(bare(a.text), bare(b.text), expr);
    }

    // JSONL: blank and broken lines, CRLF, nested objects, keys missing from some rows, long numbers
    const jl = [];
    for (let i = 0; i < 20000; i++) {
      const o = { id: i, user: { name: `u${i % 50}`, tier: i % 3 }, amount: i % 9 === 0 ? null : (i % 500) + 0.25, tags: ["a", "b"] };
      if (i % 4 === 0) o.extra = `e${i}`;
      if (i % 777 === 0) o.big = 12345678901234567000n; // written as a JSON number below
      jl.push(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? `@@${v}@@` : v)).replace(/"@@(\d+)@@"/, "$1"));
      if (i % 3001 === 0) jl.push("not json", "", "[1,2]");
    }
    const jlText = jl.join("\r\n") + "\n";
    fs.writeFileSync(path.join(dir, "big.jsonl"), jlText);
    assert.ok(Buffer.byteLength(jlText) > MB);
    const jmem = rowsFromFile("big.jsonl", jlText);
    const jt = indexTable(path.join(dir, "big.jsonl"), "jsonl", { maxIndexBytes: MB, readBytes: 64 * 1024 });
    assert.deepStrictEqual(readRows(jt, 0, jt.rowCount), jmem.rows);
    assert.strictEqual(jt.notes.join("; "), jmem.note);
    assert.strictEqual(jmem.rows[777].big, "12345678901234567000");
    const js = streamed.call("lens_open", { path: "big.jsonl" });
    const jm = inMemory.call("lens_open", { path: "big.jsonl" });
    const jsh = handleOf(js), jmh = handleOf(jm);
    assert.ok(streamed.isStreamed(jsh));
    assert.strictEqual(line(js.text, "Schema:"), line(jm.text, "Schema:"));
    assert.strictEqual(line(js.text, "Note:"), line(jm.text, "Note:"));
    for (const args of [{ op: "slice", offset: 776, limit: 3 }, { op: "lookup", field: "user.name", value: "u7", limit: 4 }, { op: "lookup", field: "big", value: "12345678901234567000" }]) {
      const a = streamed.call("jdogo_ctx", { handle: jsh, ...args });
      const b = inMemory.call("jdogo_ctx", { handle: jmh, ...args });
      assert.strictEqual(strip(a.text), strip(b.text), JSON.stringify(args));
    }
    for (const expr of ["count where user.tier = 2", "max(amount) where extra is not null", "min(user.name)", "count where amount is null"]) {
      const a = JSON.parse(streamed.call("jdogo_ctx", { handle: jsh, op: "query", expr }).text);
      const b = JSON.parse(inMemory.call("jdogo_ctx", { handle: jmh, op: "query", expr }).text);
      assert.strictEqual(a.value, b.value, expr);
    }

    // more rows than one query holds (1,000,000): count still works in parts, group by says why it cannot
    const many = ["k"];
    for (let i = 0; i < 1_050_000; i++) many.push(String(i % 10));
    fs.writeFileSync(path.join(dir, "many.csv"), many.join("\n"));
    const roomy = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 24 * MB });
    const mh2 = handleOf(roomy.call("lens_open", { path: "many.csv" }));
    assert.ok(roomy.isStreamed(mh2));
    const cnt = JSON.parse(roomy.call("jdogo_ctx", { handle: mh2, op: "query", expr: "count where k = 3" }).text);
    assert.strictEqual(cnt.value, 105000);
    assert.strictEqual(cnt.verified, "passed");
    const sum = JSON.parse(roomy.call("jdogo_ctx", { handle: mh2, op: "query", expr: "sum(k)" }).text);
    assert.strictEqual(sum.value, 4.5 * 1_050_000);
    assert.strictEqual(sum.verified, "passed"); // whole numbers add up exactly in any order
    // group by and count distinct over more rows than one query holds (4.3)
    const top = JSON.parse(roomy.call("jdogo_ctx", { handle: mh2, op: "query", expr: "rank group by k with count where k != 4" }).text);
    assert.deepStrictEqual(top.value, ["0", "1", "2", "3", "5", "6", "7", "8", "9"].map(Number));
    assert.strictEqual(top.groups[0].value, 105000);
    assert.strictEqual(top.verified, "passed");
    const dist = JSON.parse(roomy.call("jdogo_ctx", { handle: mh2, op: "query", expr: "count distinct(k)" }).text);
    assert.strictEqual(dist.value, 10);
    assert.strictEqual(dist.verified, "passed");
    const med = roomy.call("jdogo_ctx", { handle: mh2, op: "query", expr: "median(k)" });
    assert.ok(med.isError && /1000000/.test(med.text) && /median/.test(med.text), med.text);

    // too many rows to index within the limit, a JSON file too big to stream: clear errors
    const tiny = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 64 * 1024 });
    const idx = tiny.call("lens_open", { path: "many.csv" });
    assert.ok(idx.isError && /too many rows to stream within --max-memory-mb/.test(idx.text), idx.text);
    fs.writeFileSync(path.join(dir, "big.json"), JSON.stringify(jmem.rows.slice(0, 5000)));
    const bj = streamed.call("lens_open", { path: "big.json" });
    assert.ok(bj.isError && /JSONL/.test(bj.text) && /--max-memory-mb/.test(bj.text), bj.text);

    // release frees the handle; so does the store when it needs the room
    assert.strictEqual(JSON.parse(streamed.call("jdogo_ctx", { handle: jsh, op: "release" }).text).released, true);
    assert.ok(!streamed.isStreamed(jsh));
    assert.ok(/not found/.test(streamed.call("jdogo_ctx", { handle: jsh, op: "count" }).text));
    // opening the same file again gives a fresh handle; the old one is gone
    const sh2 = handleOf(streamed.call("lens_open", { path: "big.csv" }));
    assert.ok(sh2 !== sh && !streamed.isStreamed(sh) && streamed.isStreamed(sh2));
    // a file that changed after it was opened is not read with a stale index
    fs.appendFileSync(path.join(dir, "big.csv"), "99999,north,1,1,00001,1,n,true,1,1,1\r\n");
    const stale = streamed.call("jdogo_ctx", { handle: sh2, op: "slice", offset: 5 });
    assert.ok(stale.isError && /changed since it was opened/.test(stale.text), stale.text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// 4.1.2 rules on streamed handles: exact totals across parts, skipped lines and left-out values never "passed"
{
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-412s-")));
  try {
    const n = 40000;
    fs.writeFileSync(path.join(dir, "ints.csv"), "v,pad\n" + Array.from({ length: n }, () => `999999999999999,${"p".repeat(40)}`).join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "bad.jsonl"), Array.from({ length: n }, (_, i) => (i === 7 ? "{broken" : `{"v":${i % 3},"pad":"${"p".repeat(40)}"}`)).join("\n") + "\n");
    const lens = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 1024 * 1024 });
    const open = (f) => { const o = lens.call("lens_open", { path: f }); assert.ok(/streamed/.test(o.text), o.text); return o.text.match(/ctx_[0-9a-f]+/)[0]; };
    const ih = open("ints.csv");
    const s = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: ih, expr: "sum(v)" }).text);
    assert.strictEqual(s.value, (999999999999999n * BigInt(n)).toString(), JSON.stringify(s));
    assert.strictEqual(s.complete, true);
    const bh = open("bad.jsonl");
    const b = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: bh, expr: "count" }).text);
    assert.strictEqual(b.value, n - 1);
    assert.strictEqual(b.complete, false);
    assert.strictEqual(b.verified, "incomplete: 1 line was not JSON objects and was skipped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.1.2 on streamed handles: exact totals across parts, skipped lines reported as incomplete");
console.log("✓ lens 4.2: CSV/JSONL above --max-memory-mb streamed from disk, same answers as in memory, clear errors for what cannot stream");

// ---- 4.2: memory stays bounded. A 50 MB CSV served over stdio by a process whose JS heap is capped at 40 MB: reading
// the file into memory (or parsing all its rows) would end the process.
{
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-heap-")));
  try {
    const fd = fs.openSync(path.join(dir, "huge.csv"), "w");
    fs.writeSync(fd, "id,grp,amount,text\n");
    const pad = "x".repeat(120);
    for (let b = 0; b < 40; b++) {
      let chunk = "";
      for (let i = 0; i < 10000; i++) { const id = b * 10000 + i; chunk += `${id},g${id % 10},${id % 1000},${pad}\n`; }
      fs.writeSync(fd, chunk);
    }
    fs.closeSync(fd);
    assert.ok(fs.statSync(path.join(dir, "huge.csv")).size > 50 * 1e6);
    const calls = [
      { op: "query", expr: 'count where grp = "g3"' }, { op: "query", expr: "sum(amount)" }, { op: "query", expr: "max(id) where amount < 5" },
      { op: "lookup", field: "id", value: 399999 }, { op: "slice", offset: 200000, limit: 3 }, { op: "snapshot", maxRows: 100 }, { op: "describe" },
    ];
    // the handle id is only known after lens_open, so the client is a small script that drives the server
    const driver = `
      const { spawn } = require("child_process");
      const srv = spawn(process.execPath, ["--max-old-space-size=40", ${JSON.stringify(path.join(__dirname, "..", "dist", "cli.js"))}, "lens",
        "--root", ${JSON.stringify(dir)}, "--max-memory-mb", "8"], { stdio: ["pipe", "pipe", "inherit"] });
      const calls = ${JSON.stringify(calls)};
      let buf = "", handle, id = 1;
      const out = [];
      const send = (name, args) => srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) + "\\n");
      srv.stdout.on("data", (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf("\\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
          out.push(m);
          if (!handle) handle = m.result.content[0].text.match(/ctx_[0-9a-f]{16}/)[0];
          const next = calls[out.length - 1];
          if (next) send("jdogo_ctx", { handle, ...next }); else srv.stdin.end();
        }
      });
      srv.on("exit", (code) => { console.log(JSON.stringify({ code, out })); });
      send("lens_open", { path: "huge.csv" });`;
    const r = spawnSync(process.execPath, ["-e", driver], { encoding: "utf8", timeout: 120000 });
    const res = JSON.parse(r.stdout);
    assert.strictEqual(res.code, 0, r.stderr);
    assert.strictEqual(res.out.length, calls.length + 1);
    const texts = res.out.map((m) => { assert.ok(!m.result.isError, m.result.content[0].text); return m.result.content[0].text; });
    assert.ok(/rows=400000 streamed/.test(texts[0]), texts[0]);
    assert.strictEqual(JSON.parse(texts[1]).value, 40000);
    assert.strictEqual(JSON.parse(texts[2]).value, 199800000);
    assert.strictEqual(JSON.parse(texts[3]).value, 399004);
    assert.ok(/showing 1 of 1/.test(texts[4]) && /399999,g9,999/.test(texts[4]));
    assert.ok(/rows 200001\.\.200003 of 400000/.test(texts[5]));
    assert.ok(/100 of 400000 rows/.test(texts[6]));
    assert.strictEqual(JSON.parse(texts[7]).recordCount, 400000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.2: a 50 MB file answered over stdio with a 40 MB JS heap and --max-memory-mb 8");

// ---- 4.3: large files measured (scripts/benchmark-lens-large.js) and what that found
{
  const { queryRows } = require("../dist/context");
  const { ExactTotal } = require("../dist/aggregate");
  const { runCompute } = require("jdogo/compute");

  // min and max over more rows than jdogo/compute can spread onto the stack (it overflowed at about 125,000 values)
  const rows = Array.from({ length: 200000 }, (_, i) => ({ id: i + 1, v: (i * 7919) % 100003, t: i === 150000 ? "zz" : "a" }));
  const q = (expr) => JSON.parse(queryRows({ handle: "ctx_x", version: 1, tool: "t" }, rows, { expr }).text);
  const mx = q("max(v)");
  assert.strictEqual(mx.value, 100002);
  assert.strictEqual(mx.verified, "passed");
  assert.strictEqual(mx.row_refs_total, 1000); // the rows the (absent) where clause matches, as in one call
  assert.deepStrictEqual(mx.row_refs.slice(0, 3), [1, 2, 3]); // ids, not part offsets
  const mn = q("min(v) where id > 150000");
  assert.strictEqual(mn.value, Math.min(...rows.slice(150000, 160000).map((r) => r.v), ...rows.slice(160000).map((r) => r.v)));
  assert.strictEqual(mn.matched_rows, 50000);
  assert.deepStrictEqual(mn.row_refs.slice(0, 2), [150001, 150002]);
  assert.strictEqual(q("max(t)").value, "zz");

  // totals of parts add up to the one-pass total exactly (decimals and integers past 2^53 alike)
  const vals = Array.from({ length: 30000 }, (_, i) => ((i * 37) % 1000) / 100 + 0.01);
  const total = new ExactTotal();
  for (let i = 0; i < vals.length; i += 7000) total.add(runCompute("sum(v)", vals.slice(i, i + 7000).map((v) => ({ v }))).value);
  const one = runCompute("sum(v)", vals.map((v) => ({ v })));
  assert.strictEqual(total.sum(), one.value);
  assert.strictEqual(total.avg(vals.length), runCompute("avg(v)", vals.map((v) => ({ v }))).value);
  const big = new ExactTotal();
  big.add(9007199254740993n.toString());
  big.add(1);
  assert.strictEqual(big.sum(), 9007199254740994); // a double holds it: a number, as exactSum gives
  big.add(1);
  assert.strictEqual(big.sum(), "9007199254740995"); // it does not: the digits

  const MB = 1024 * 1024;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-43-")));
  try {
    // a file under --max-memory-mb whose rows would not fit once parsed goes to disk without being read whole
    const lines = ["id,grp,amount,city"];
    for (let i = 0; i < 120000; i++) lines.push(`${i},g${i % 3000},${(i % 977) / 4},c${i % 7}`);
    fs.writeFileSync(path.join(dir, "mid.csv"), lines.join("\n") + "\n");
    const size = fs.statSync(path.join(dir, "mid.csv")).size;
    const lens = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: Math.ceil((size * 2) / MB) * MB });
    const realRead = fs.readFileSync;
    let readWhole = 0;
    fs.readFileSync = function (p, ...rest) { if (String(p).endsWith("mid.csv")) readWhole++; return realRead.call(this, p, ...rest); };
    let opened;
    try { opened = lens.call("lens_open", { path: "mid.csv" }); } finally { fs.readFileSync = realRead; }
    assert.ok(!opened.isError && /rows=120000 streamed/.test(opened.text) && /once parsed/.test(opened.text), opened.text);
    assert.strictEqual(readWhole, 0, "the file was read whole before it was streamed");
    const h = opened.text.match(/ctx_[0-9a-f]{16}/)[0];

    // a group-by with more groups in a part than are recounted one by one: added up in one pass, the where clause still
    // read by jdogo/compute, never "passed"; the answer is the in-memory one
    const roomy = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    const mh = roomy.call("lens_open", { path: "mid.csv" }).text.match(/ctx_[0-9a-f]{16}/)[0];
    assert.ok(!roomy.isStreamed(mh));
    for (const expr of ['top 5 group by grp with sum(amount) where city != "c3" and id >= 100', "bottom 3 group by grp with avg(id)", "rank group by city with count where amount > 100"]) {
      const a = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: h, expr }).text);
      const b = JSON.parse(roomy.call("jdogo_ctx", { op: "query", handle: mh, expr }).text);
      assert.deepStrictEqual(a.value, b.value, expr);
      assert.strictEqual(a.matched_rows, b.matched_rows, expr);
      assert.strictEqual(a.total_groups, b.total_groups, expr);
      if (/grp/.test(expr)) assert.ok(/^not checked: more than 1000 groups/.test(a.verified), a.verified);
      else assert.strictEqual(a.verified, "passed", expr);
      assert.ok(a.complete);
    }
    // a where clause that matches nothing: no groups, as in memory
    const none = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: h, expr: 'rank group by city with count where city = "nowhere"' }).text);
    assert.deepStrictEqual(none.value, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.3: min/max past 125,000 rows, exact totals across parts, no whole read of a file that will not fit, many-group group-by");

// ---- 4.3: a CSV reads like the same data in JSON, and rows with the wrong number of fields are never "passed"
{
  const MB = 1024 * 1024;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-review-")));
  try {
    const inMemory = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    const ask = (lens, file, expr) => {
      const opened = lens.call("lens_open", { path: file });
      assert.ok(!opened.isError, opened.text);
      const r = lens.call("jdogo_ctx", { op: "query", handle: opened.text.match(/ctx_[0-9a-f]{16}/)[0], expr });
      return r.isError ? { error: r.text } : JSON.parse(r.text);
    };
    // a long whole number stays text in a number column; the other cells are numbers, as in JSON
    fs.writeFileSync(path.join(dir, "big.csv"), "v\n9007199254740993\n2\n");
    fs.writeFileSync(path.join(dir, "big.json"), '[{"v":9007199254740993},{"v":2}]');
    fs.writeFileSync(path.join(dir, "only.csv"), "v\n9007199254740993\n9007199254740995\n");
    const csv = ask(inMemory, "big.csv", "sum(v)"), json = ask(inMemory, "big.json", "sum(v)");
    assert.strictEqual(csv.value, "9007199254740995", JSON.stringify(csv));
    assert.deepStrictEqual([csv.value, csv.complete, csv.verified], [json.value, json.complete, json.verified]);
    assert.strictEqual(ask(inMemory, "only.csv", "sum(v)").value, "18014398509481988");
    assert.deepStrictEqual(rowsFromFile("x.csv", "v\n9007199254740993\n2\n").rows, [{ v: "9007199254740993" }, { v: 2 }]);

    // a row with too few or too many fields: every answer says incomplete (CSV and TSV), as a bad JSONL line does
    fs.writeFileSync(path.join(dir, "bad.csv"), "id,v\n1,10\n2\n3,30,40\n");
    fs.writeFileSync(path.join(dir, "bad.tsv"), "id\tv\n1\t10\n2\n3\t30\t40\n");
    for (const [file, expr] of [["bad.csv", "max(v)"], ["bad.tsv", "sum(v)"], ["bad.csv", "count"]]) {
      const r = ask(inMemory, file, expr);
      assert.strictEqual(r.complete, false, `${file} ${expr}`);
      assert.match(r.verified, /^incomplete: 2 rows had a different number of fields than the header/);
    }
    assert.ok(/2 rows had a different number of fields/.test(rowsFromFile("x.csv", "id,v\n1,10\n2\n3,30,40\n").incomplete));

    // streamed: the same answers, long numbers added exactly across parts
    const lines = ["team,v,big"];
    for (let i = 0; i < 60000; i++) lines.push(`${i % 2 ? "A" : "B"},${i % 2 ? 0.001 : 0.0005},${i % 1000 ? i : "9007199254740993"}`);
    fs.writeFileSync(path.join(dir, "s.csv"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "r.csv"), lines.join("\n") + "\nA,5\n");
    const streamed = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: MB });
    for (const expr of ["sum(big)", 'sum(big) where team = "B"', "count", 'sum(v) where team = "A"']) {
      const a = ask(streamed, "s.csv", expr), b = ask(inMemory, "s.csv", expr);
      assert.ok(a.streamed, `${expr} must stream`);
      assert.deepStrictEqual([a.value, a.complete, a.verified], [b.value, b.complete, b.verified], expr);
      assert.strictEqual(a.verified, "passed", `${expr}: ${a.verified}`);
    }
    let want = 0n;
    for (let i = 0; i < 60000; i++) want += i % 1000 ? BigInt(i) : 9007199254740993n;
    assert.strictEqual(ask(streamed, "s.csv", "sum(big)").value, want.toString());
    const rs = ask(streamed, "r.csv", "count");
    assert.ok(rs.streamed);
    assert.match(rs.verified, /^incomplete: 1 row had a different number of fields than the header/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.3: CSV long numbers as in JSON, rows with the wrong number of fields make answers incomplete, in memory and streamed");

// ---- 4.3.1: every spelling of a group-by that compute accepts gets the same group values and check, in memory and
//      streamed (round 15: "count() ... group by ns" answered the winner only, and on a large file it failed)
{
  const MB = 1024 * 1024;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-forms-")));
  try {
    const lines = [];
    const ns = ["search", "billing", "auth"];
    for (let i = 0; i < 60000; i++) {
      const n = ns[i % 3 === 0 ? 0 : i % 7 === 0 ? 2 : 1];
      lines.push(JSON.stringify({ namespace: n, status: i % 5 === 0 ? "OOMKilled" : "Running", restarts: i % 4 }));
    }
    fs.writeFileSync(path.join(dir, "pods.jsonl"), lines.join("\n") + "\n");
    const inMemory = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    const streamed = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: MB });
    const ask = (lens, expr) => {
      const opened = lens.call("lens_open", { path: "pods.jsonl" });
      const r = lens.call("jdogo_ctx", { op: "query", handle: opened.text.match(/ctx_[0-9a-f]{16}/)[0], expr });
      assert.ok(!r.isError, `${expr}: ${r.text}`);
      return JSON.parse(r.text);
    };
    const canonical = 'top 1 group by namespace with count where status = "OOMKilled"';
    const forms = [
      canonical,
      'top 1 group by namespace with count() where status = "OOMKilled"',
      'group by namespace with count() where status = "OOMKilled"',
      'count group by namespace where status = "OOMKilled"',
      'count() where status = "OOMKilled" group by namespace',
      'count(*) where status = "OOMKilled" group by namespace',
    ];
    for (const lens of [inMemory, streamed]) {
      const want = ask(lens, canonical);
      assert.strictEqual(want.verified, "passed");
      assert.strictEqual(want.groups.length, 3);
      for (const expr of forms) {
        const r = ask(lens, expr);
        assert.strictEqual(!!r.streamed, lens === streamed, `${expr}: streamed`);
        assert.deepStrictEqual([r.value, r.verified, r.groups, r.complete], [want.value, want.verified, want.groups, want.complete], expr);
      }
      // a plain aggregate written with count(): checked, and streamed on a large file
      const c = ask(lens, 'count() where status = "OOMKilled"');
      assert.deepStrictEqual([c.value, c.verified], [12000, "passed"]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.3.1: every accepted group-by spelling gets the same group values and check, in memory and streamed");

// ---- 4.4: lens_open names the files and answers a query in the same call (fewer model round trips)
{
  const MB = 1024 * 1024;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-one-call-")));
  try {
    const lines = ["team,v"];
    for (let i = 0; i < 60000; i++) lines.push(`${i % 3 ? "A" : "B"},${i % 10}`);
    fs.writeFileSync(path.join(dir, "big.csv"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "small.json"), '[{"t":"x","v":1},{"t":"y","v":2},{"t":"x","v":3}]');
    const inMemory = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    const streamed = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: MB });
    // the description names the files with their sizes; the schema accepts `query`
    const open = inMemory.tools().find((t) => t.name === "lens_open");
    assert.match(open.description, /Files: big\.csv \(\d+ KB\), small\.json \(1 KB\)\./);
    assert.ok(open.inputSchema.properties.query);
    // one call: card, then the checked answer, the same as lens_open then jdogo_ctx
    for (const lens of [inMemory, streamed]) {
      const r = lens.call("lens_open", { path: "big.csv", query: 'sum(v) where team = "A"' });
      assert.ok(!r.isError, r.text);
      const h = r.text.match(/ctx_[0-9a-f]{16}/)[0];
      const answer = JSON.parse(r.text.slice(r.text.indexOf("{")));
      const separate = JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: h, expr: 'sum(v) where team = "A"' }).text);
      assert.deepStrictEqual([answer.value, answer.verified], [separate.value, separate.verified]);
      assert.strictEqual(answer.verified, "passed");
      assert.strictEqual(!!answer.streamed, lens === streamed);
    }
    // a query that fails still returns the handle, so the agent can retry with jdogo_ctx; since 4.4.1 the failure is
    // also a tool-level error with a parseable status line (an unknown column used to look like a success)
    for (const q of ["frobnicate(v)", "sum(nope)"]) {
      const bad = inMemory.call("lens_open", { path: "small.json", query: q });
      assert.strictEqual(bad.isError, true, bad.text);
      const h = bad.text.match(/ctx_[0-9a-f]{16}/)[0];
      assert.match(bad.text, /\nError: /);
      const st = JSON.parse(bad.text.slice(bad.text.indexOf("Query status: ") + 14));
      assert.deepStrictEqual([st.opened, st.handle, st.handle_open, st.query_ok], [true, h, true, false]);
      assert.ok(!inMemory.call("jdogo_ctx", { op: "query", handle: h, expr: "count" }).isError, "the handle is still open");
    }
    // without query, as before; an unknown file is still an error
    assert.ok(!/Query:/.test(inMemory.call("lens_open", { path: "small.json" }).text));
    assert.ok(inMemory.call("lens_open", { path: "nope.csv", query: "count" }).isError);
    // more than 40 files: no list in the description (lens_list still lists them)
    const many = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-many-")));
    for (let i = 0; i < 41; i++) fs.writeFileSync(path.join(many, `f${i}.csv`), "a\n1\n");
    const m = new Lens({ roots: [many], maxFileBytes: 1e9, maxMemoryBytes: 512 * MB });
    assert.ok(!/Files:/.test(m.tools().find((t) => t.name === "lens_open").description));
    assert.deepStrictEqual(m.tools().map((t) => t.name), ["lens_list", "lens_open", "jdogo_ctx"], "too many to name: lens_list is offered");
    assert.ok(/lens_list lists the files/.test(m.instructions()));
    fs.rmSync(many, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ lens 4.4: lens_open names the files and answers a query in the same call, in memory and streamed");
