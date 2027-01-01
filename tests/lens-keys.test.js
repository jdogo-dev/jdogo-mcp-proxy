// 4.7 step 3: keys hashed and compared from the column store equal exactly what a typed-key Map calls equal.
const assert = require("assert");
const { ColumnTable } = require("../dist/lens-table");
const { KeyIndex, tableSource, nullAt, shownAt } = require("../dist/lens-keys");

const info = (columns) => ({ columns, fileColumn: "_file", lineColumn: "_line", provenance: false });
const typed = (vs) => vs.map((v) => (typeof v === "object" ? `o:${JSON.stringify(v)}` : `${typeof v}:${String(v)}`)).join("\u0001");

let seed = 11;
const rnd = () => { // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const pool = ["a", "b", "42", "", "é", "日本", "😀", "\uFFFD", "A", "a "];
const odd = ["\uD800", "x\uDC00y", "\uFFFD"]; // lone surrogates (kept as a plain array) and the character they write as
const value = (mode) => {
  const r = rnd();
  if (r < 0.08) return null;
  if (mode === "num") return [0, -0, 1, 42, 1.5, NaN, -3, 1e21][Math.floor(rnd() * 8)];
  if (mode === "text") return rnd() < 0.2 ? pool[Math.floor(rnd() * pool.length)] : `id-${Math.floor(rnd() * 40000)}`;
  // mixed: numbers, strings, booleans, objects
  const k = rnd();
  return k < 0.3 ? [0, -0, 42, NaN][Math.floor(rnd() * 4)] : k < 0.6 ? pool[Math.floor(rnd() * pool.length)] : k < 0.7 ? odd[Math.floor(rnd() * odd.length)] : k < 0.85 ? rnd() < 0.5 : { a: Math.floor(rnd() * 3) };
};

let checked = 0;
for (let round = 0; round < 30; round++) {
  // two tables whose key columns end up stored differently (dictionary, packed text, numbers, plain)
  const modes = [["text", "text"], ["num", "num"], ["mixed", "text"], ["text", "mixed"], ["num", "text"]][round % 5];
  const n = round % 3 === 0 ? 12000 : 600; // 12000 rows of mostly distinct text become packed UTF-8
  const mk = (mode, cols) => {
    const rows = [];
    for (let i = 0; i < n; i++) { const o = {}; for (const c of cols) o[c] = value(mode); rows.push(o); }
    return { rows, t: ColumnTable.fromRows(rows, info(cols)) };
  };
  const cols = round % 2 ? ["k"] : ["k", "j"];
  const A = mk(modes[0], cols), B = mk(modes[1], cols);
  const sa = tableSource(A.t, cols), sb = tableSource(B.t, cols);
  const idx = new KeyIndex(16, round);
  const ref = new Map();
  const isNull = (o) => cols.some((c) => o[c] === null || o[c] === undefined);
  for (let r = 0; r < n; r++) {
    assert.strictEqual(nullAt(sa, r), isNull(A.rows[r]));
    if (isNull(A.rows[r])) continue;
    const id = idx.add(sa, r), k = typed(cols.map((c) => A.rows[r][c]));
    if (!ref.has(k)) { assert.ok(idx.added, `new key ${k}`); ref.set(k, id); } else assert.strictEqual(id, ref.get(k), `same key ${k}`);
  }
  assert.strictEqual(idx.size, ref.size);
  for (let r = 0; r < n; r++) {
    if (isNull(B.rows[r])) continue;
    const k = typed(cols.map((c) => B.rows[r][c]));
    assert.strictEqual(idx.find(sb, r), ref.has(k) ? ref.get(k) : -1, `find ${k} (${JSON.stringify(A.t.kinds())} / ${JSON.stringify(B.t.kinds())})`);
    checked++;
  }
  for (const [k, id] of ref) { const { src, t } = idx.repOf(id); assert.strictEqual(typed(cols.map((c) => A.rows[t][c])), k); void src; }
}
// the ways a column is stored all met: dictionary, packed text, numbers, plain
const kinds = new Set();
for (const mode of ["text", "num", "mixed"]) for (const n of [600, 12000]) {
  const rows = Array.from({ length: n }, () => ({ k: value(mode) }));
  kinds.add(ColumnTable.fromRows(rows, info(["k"])).kinds().k);
}
for (const k of ["dict", "text", "num", "plain"]) assert.ok(kinds.has(k), `a ${k} column was tested (${[...kinds]})`);
// shown keys: a value, or values for several columns, objects as their JSON
const t = ColumnTable.fromRows([{ k: { a: 1 }, j: 2 }], info(["k", "j"]));
assert.deepStrictEqual(shownAt(tableSource(t, ["k"]), 0), '{"a":1}');
assert.deepStrictEqual(shownAt(tableSource(t, ["k", "j"]), 0), ['{"a":1}', 2]);
console.log(`✓ lens keys: ${checked} lookups across dictionary, packed text, number and plain columns equal a typed-key Map`);
