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
  assert.deepStrictEqual(out[1].result.tools.map((x) => x.name), ["lens_list", "lens_open", "jdogo_ctx"]);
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
  assert.strictEqual(c.rows[1].id, "12");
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

  // a returned handle always answers; a file too big for --max-memory-mb is refused instead
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-mem-")));
  try {
    fs.writeFileSync(path.join(dir, "big.csv"), "k,v\n" + Array.from({ length: 6000 }, (_, i) => `${i},${"x".repeat(200)}`).join("\n"));
    fs.writeFileSync(path.join(dir, "wide.csv"), "a,b,c,d,e,f,g,h\n" + Array.from({ length: 20000 }, (_, i) => `${i % 10},1,2,3,4,5,6,7`).join("\n"));
    fs.writeFileSync(path.join(dir, "ok.csv"), "k,v\n1,2\n3,4\n");
    const small = new Lens({ roots: [dir], maxFileBytes: 1e9, maxMemoryBytes: 1024 * 1024 });
    const big = small.call("lens_open", { path: "big.csv" });
    assert.ok(big.isError && /--max-memory-mb/.test(big.text), big.text);
    const wide = small.call("lens_open", { path: "wide.csv" }); // 340 KB on disk, more than 1 MB parsed
    assert.ok(wide.isError && /once parsed/.test(wide.text), wide.text);
    const ok = small.call("lens_open", { path: "ok.csv" });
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
    // in a CSV the whole column stays text, so the sum is an error, never a total with Infinity in it
    assert.ok(csvRange.error && /Non-numeric/.test(csvRange.error), JSON.stringify(csvRange));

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
