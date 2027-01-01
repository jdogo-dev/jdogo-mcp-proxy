// 4.7: joined tables held by column read back exactly as 4.6's in-memory reader gave them.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ColumnTable, parts } = require("../dist/lens-table");
const { readColumns } = require("../dist/lens-read");
const { readUnion } = require("../dist/lens-union");
const { estimateRowBytes } = require("../dist/table");

const info = { columns: ["a", "b", "c"], fileColumn: "_file", lineColumn: "_line" };
const same = (want, got, where) => {
  assert.strictEqual(got.length, want.length, `${where}: row count`);
  for (let r = 0; r < want.length; r++) {
    assert.deepStrictEqual(Object.keys(got[r]), Object.keys(want[r]), `${where}: row ${r} keys`);
    for (const k of Object.keys(want[r])) {
      const a = want[r][k], b = got[r][k];
      assert.ok(Object.is(a, b) || (a !== null && typeof a === "object" && JSON.stringify(a) === JSON.stringify(b)), `${where}: row ${r} ${k}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
};

// ---------------------------------------------------------------- every kind a column can become, and the changes between them
{
  const rows = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 20000; i++) {
    rows.push({
      // numbers with nulls, -0, NaN-free extremes
      a: i % 97 === 0 ? null : i === 5 ? -0 : i === 6 ? 1e308 : i === 7 ? -5e-324 : Math.round(rnd() * 1e6) / 100,
      // repeated text that turns unique after 4096 values (a dictionary, then packed text once most values are distinct), with empty strings and Unicode
      b: i < 2000 ? `r${i % 50}` : i % 11 === 0 ? null : i % 13 === 0 ? "" : `u${i}·é😀`,
      // text, then a number, then an object: a plain array from there on
      c: i < 100 ? `t${i}` : i === 100 ? 42 : i === 101 ? { x: [1, 2] } : i === 102 ? true : `t${i % 7}`,
      _file: `f${i % 3}.csv`, _line: i + 2,
    });
  }
  const t = ColumnTable.fromRows(rows, info);
  same(rows, t.rows(), "kinds");
  assert.deepStrictEqual(t.kinds(), { a: "num", b: "text", c: "plain" });
  assert.ok(Object.is(t.get(5, "a"), -0), "-0 kept");
  assert.strictEqual(t.get(0, "nope"), undefined, "a column the table does not have");
  assert.strictEqual(t.get(3, "_file"), "f0.csv");
  assert.strictEqual(t.get(3, "_line"), 5);
  // parts cover every row once, in order
  let n = 0;
  for (const p of parts(t, 4096)) { assert.strictEqual(p.start, n); same(rows.slice(n, n + p.rows.length), p.rows, `part ${n}`); n += p.rows.length; }
  assert.strictEqual(n, rows.length);
}

// ---------------------------------------------------------------- columns that start null, all null, a lone surrogate
{
  const rows = [
    { a: null, b: null, c: null, _file: "x", _line: 2 },
    { a: null, b: "s", c: null, _file: "x", _line: 3 },
    { a: 3, b: null, c: null, _file: "x", _line: 4 },
  ];
  for (let i = 0; i < 5000; i++) rows.push({ a: i, b: i === 4500 ? "bad\ud800" : `k${i}`, c: null, _file: "x", _line: i + 5 });
  const t = ColumnTable.fromRows(rows, info);
  same(rows, t.rows(), "nulls");
  assert.strictEqual(t.kinds().c, "empty");
  assert.strictEqual(t.kinds().b, "plain", "a lone surrogate keeps the column as plain strings");
  assert.strictEqual(t.get(4503, "b"), "bad\ud800");
}

// ---------------------------------------------------------------- a table made from other rows has no file or line
{
  const t = ColumnTable.fromRows([{ k: 1, s: 2 }], { columns: ["k", "s"], fileColumn: "_file", lineColumn: "_line", provenance: false });
  assert.deepStrictEqual(t.row(0), { k: 1, s: 2 });
  assert.strictEqual(t.get(0, "_file"), undefined);
}

// ---------------------------------------------------------------- files: the same as 4.6's reader, cell for cell
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-table-"));
  const w = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); const st = fs.statSync(p); return { real: p, shown: name, size: st.size, mtimeMs: st.mtimeMs }; };
  const lines = ["id,amount,note,when"];
  for (let i = 0; i < 3000; i++) lines.push(`${i % 5 === 0 ? `0${i}` : i},${i % 17 === 0 ? "" : (i * 1.1).toFixed(2)},"a, ""quoted"" ${i % 4}",2026-01-${String((i % 28) + 1).padStart(2, "0")}`);
  lines.push("12345678901234567890,1,long,2026-02-01"); // above 15 digits: kept exact
  lines.push("9,ragged"); // the wrong number of fields: a note and incomplete
  const sets = [
    [w("a.csv", lines.join("\n") + "\n")],
    [w("b.tsv", "k\tv\n" + Array.from({ length: 2000 }, (_, i) => `${i}\t${i % 3 ? "x" : ""}`).join("\n") + "\n")],
    [w("c.jsonl", Array.from({ length: 2000 }, (_, i) => JSON.stringify(i % 9 ? { id: `P${i}`, amt: i / 4, tags: i % 5 ? undefined : ["x"] } : { id: `P${i}`, extra: true })).join("\n") + "\nnot json\n")],
    [w("d.json", JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: i, nested: { v: i } }))))],
    [w("m1.csv", "id,x\n1,a\n2,b\n"), w("m2.csv", "id,y\n3,c\n"), w("m3.csv", "")],
    [w("n1.csv", "id,x\n1,a\n"), w("n2.csv", "\n\n")], // blank lines only: the index refuses it, 4.6's reader decides
  ];
  for (const files of sets) {
    const u = readUnion(files, 1e9, estimateRowBytes);
    const c = readColumns("t", files, { budgetBytes: 1e9, readBytes: 1 << 16 });
    const name = files.map((f) => f.shown).join("+");
    assert.ok(!u.error && !c.error, `${name}: ${u.error || c.error}`);
    assert.deepStrictEqual(c.columns, u.columns, `${name}: columns`);
    assert.deepStrictEqual(c.notes, u.notes, `${name}: notes`);
    assert.deepStrictEqual(c.perFile, u.perFile, `${name}: files`);
    assert.strictEqual(c.incomplete, u.incomplete, `${name}: incomplete`);
    same(u.rows, c.table.rows(), name);
  }
  // the budget: a table that will not fit is refused, and a stop is returned as given
  const big = sets[0];
  assert.ok(readColumns("t", big, { budgetBytes: 20000, readBytes: 1 << 16 }).error, "over the budget");
  const s = readColumns("t", big, { budgetBytes: 1e9, readBytes: 1 << 16, stop: () => "stopped here" });
  assert.deepStrictEqual(s, { error: "stopped here", stopped: true });
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("✓ lens 4.7 column tables: every column kind and change, nulls, provenance, parts, and files read exactly as the in-memory reader");
