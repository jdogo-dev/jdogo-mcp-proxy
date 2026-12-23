// `lens`: table files as handles. Parsing (CSV quoting, typing), the folder boundary, limits, and an MCP session.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { Lens, parseLensArgs, parseDelimited, typedRows, rowsFromFile, resolveInRoots } = require("../dist/lens");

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
