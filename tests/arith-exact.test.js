// 4.4.1: arithmetic between columns is exact decimal arithmetic on the values as written, and an answer is reported
// as checked only when every derived value was exact. Regression cases for prices, tax rates, percentages and
// threshold comparisons (an external review found `sum(price * qty)` = 0.90000000000000014 and
// `count where price * qty > total` = 2 on the rows below, both marked "passed").
const assert = require("assert");
const { queryRows } = require("../dist/context.js");

const ask = (rows, expr) => {
  const r = queryRows({ handle: "h", version: 1, tool: "t" }, rows, { expr });
  return r.isError ? { error: r.text } : JSON.parse(r.text);
};
const ledger = [{ id: 1, price: 0.1, qty: 3, total: 0.3 }, { id: 2, price: 0.2, qty: 3, total: 0.6 }];

let r = ask(ledger, "sum(price * qty)");
assert.strictEqual(String(r.value), "0.9", `revenue: ${r.value}`);
assert.strictEqual(r.verified, "passed");

r = ask(ledger, "count where price * qty > total");
assert.strictEqual(r.value, 0, "no row is overcharged");
r = ask(ledger, "count where price * qty = total");
assert.strictEqual(r.value, 2, "every total equals price * qty");
r = ask(ledger, "count where price * qty != total");
assert.strictEqual(r.value, 0);
r = ask(ledger, "count where price * qty >= 0.6");
assert.strictEqual(r.value, 1, "threshold against a literal");

// tax rates and percentages
const orders = [{ id: 1, net: 19.99, qty: 7, rate: 0.075 }, { id: 2, net: "0.07", qty: 3, rate: 0.2 }, { id: 3, net: 1.1, qty: 1.1, rate: 0 }];
r = ask(orders, "sum(net * qty * (1 + rate))");
// 139.93 * 1.075 + 0.21 * 1.2 + 1.21 = 150.42475 + 0.252 + 1.21
assert.strictEqual(String(r.value), "151.88675", `gross: ${r.value}`);
assert.strictEqual(r.verified, "passed");
r = ask(orders, "count where net * qty = 1.21");
assert.strictEqual(r.value, 1, "1.1 * 1.1 is 1.21 exactly");
r = ask(orders, "count where net * rate * 100 > 149");
assert.strictEqual(r.value, 1, "percent of a price: 19.99 * 0.075 * 100 = 149.925");

// a division that does not end is rounded at 30 places, which is ordinary rounding: still checked
r = ask([{ a: 1, b: 3 }, { a: 2, b: 4 }], "sum(a / b)");
assert.strictEqual(r.verified, "passed");
assert.ok(Math.abs(Number(r.value) - (1 / 3 + 0.5)) < 1e-12);
r = ask([{ a: 1, b: 3, c: 0.3 }, { a: 2, b: 3, c: 0.7 }], "count where a / b > c");
assert.strictEqual(r.value, 1, "1/3 > 0.3, 2/3 < 0.7");
assert.strictEqual(r.verified, "passed");
// comparisons of divisions are exact fractions: 1/3 = 2/6, and 1/3 is not 0.333... at any number of places
r = ask([{ a: 1, b: 3, c: 2, d: 6 }, { a: 1, b: 3, c: 333333, d: 1000000 }], "count where a / b = c / d");
assert.strictEqual(r.value, 1);
assert.strictEqual(r.verified, "passed");
r = ask([{ a: 1, b: 3, c: 333333, d: 1000000 }], "count where a / b > c / d");
assert.strictEqual(r.value, 1);
// a price split three ways and multiplied back is the price again
r = ask([{ p: 10, n: 3 }], "count where p / n * n = p");
assert.strictEqual(r.value, 1, "10 / 3 * 3 = 10 exactly");
// a division that ends is exact
r = ask([{ a: 1, b: 8 }, { a: 3, b: 4 }], "sum(a / b)");
assert.strictEqual(String(r.value), "0.875");
assert.strictEqual(r.verified, "passed");

// comparisons between derived values use the exact decimals
r = ask([{ a: 0.1, b: 0.2, c: 0.3 }], "count where a + b = c");
assert.strictEqual(r.value, 1, "0.1 + 0.2 = 0.3");
r = ask([{ a: 0.1, b: 0.2, c: 0.3 }], "count where a + b > c");
assert.strictEqual(r.value, 0);

// more than 17 significant digits cannot reach compute exactly: not checked, never "passed"
r = ask([{ a: "12345678901234567.5", b: 1 }], "sum(a * b)");
assert.ok(String(r.verified).startsWith("not checked"), `too many digits: ${r.verified}`);

// missing operands and division by zero still give no value
r = ask([{ a: 1, b: 0 }, { a: 2 }, { a: 3, b: 1 }], "sum(a / b)");
assert.strictEqual(String(r.value), "3");
assert.strictEqual(r.derived_columns[0].null_rows, 2);
assert.ok(/^exact/.test(r.arithmetic));

// ---- second external review (2026-12-27): literals, repeating decimals in aggregates, overflow --------------------
{
  // a number literal and a column holding the same number give the same answer
  const t = [1, 2, 3].map(() => ({ a: 1, b: 3, c: 0.3333333333333333 }));
  for (const e of ["count where a / b > c", "count where a / b > 0.3333333333333333", "count where 0.3333333333333333 < a / b"]) {
    const x = ask(t, e);
    assert.strictEqual(x.value, 3, e);
    assert.strictEqual(x.verified, "passed", e);
  }
  assert.strictEqual(ask(t, "count where a / b = 0.3333333333333333").value, 0);
  assert.strictEqual(ask(t, "count where a / b >= -0.5").value, 3, "negative literal");
  // arithmetic between literals alone is not supported: an error, never a wrong answer
  const lits = ask(t, "count where a / b > 0.1 * 3");
  assert.ok(lits.error || lits.value === 3, JSON.stringify(lits));

  // sums and averages of repeating decimals are exact
  const s = [{ g: "x", a: 1, b: 3 }, { g: "x", a: 2, b: 3 }, { g: "y", a: 1, b: 2 }, { g: "z", a: 1, b: 3 }, { g: "z", a: 1, b: 3 }, { g: "z", a: 1, b: 3 }];
  let x = ask(s, 'sum(a / b) where g = "x"');
  assert.strictEqual(x.value, 1, "1/3 + 2/3 = 1");
  assert.strictEqual(x.verified, "passed");
  assert.strictEqual(x.exact_recount, true);
  assert.strictEqual(ask(s, 'sum(a / b) where g = "z"').value, 1, "1/3 + 1/3 + 1/3 = 1");
  x = ask(s, 'avg(a / b) where g = "z"');
  assert.deepStrictEqual([x.value, x.value_fraction], ["0.333333333333333333333333333333", "1/3"]);
  x = ask(s, "top 2 group by g with sum(a / b)");
  assert.deepStrictEqual(x.groups.slice(0, 2).map((g) => g.value), [1, 1], "grouped sums are exact");
  assert.strictEqual(ask(s, "median(a / b)").value_fraction, "1/3");
  // two groups that are equal only in exact arithmetic: compute's floating-point pick must not pass as checked
  const tie = [...[1, 2, 3].map(() => ({ g: "p", a: 1, b: 3 })), ...Array.from({ length: 7 }, () => ({ g: "q", a: 1, b: 7 }))];
  x = ask(tie, "top 1 group by g with sum(a / b)");
  assert.notStrictEqual(x.verified, "passed", `exact tie: ${x.verified} ${JSON.stringify(x.value)}`);
  // a query shape that cannot be recounted over repeating decimals is not checked, never passed
  x = ask(s, "percent(sum(a / b) where g = \"x\", sum(a / b))");
  if (!x.error) assert.notStrictEqual(x.verified, "passed", `unsupported shape: ${x.verified}`);

  // beyond the number range: left out, so not complete and not checked
  x = ask([{ a: 1e200, b: 1e200 }, { a: 2, b: 3 }], "sum(a * b)");
  assert.strictEqual(x.complete, false);
  assert.ok(String(x.verified).startsWith("not checked"), x.verified);
  assert.strictEqual(x.derived_columns[0].overflow_rows, 1);
}

// ---- third external review: the row index never overwrites a customer column; many denominators stay fast ----------
{
  // a dataset that already has a column with the recount's index name
  const rows = [{ a: 1, b: 3e9, keep: 1, __jdogo_row: 1 }, { a: 1, b: 3e9, keep: 0, __jdogo_row: 0 }];
  for (const e of ["sum(a / b) where keep = 1", "sum(a / b) where __jdogo_row = 1"]) {
    const r = ask(rows, e);
    assert.strictEqual(r.value_fraction, "1/3000000000", e);
    assert.strictEqual(r.verified, "passed", e);
  }
  // thousands of distinct denominators: summed in fixed point, labelled, close to the exact value, and fast
  const many = Array.from({ length: 4000 }, (_, i) => ({ a: 1 + (i % 5), b: 1001 + i, g: `g${i % 4}` }));
  const t0 = Date.now();
  let r = ask(many, "sum(a / b)");
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `4,000 distinct denominators took ${ms} ms`);
  assert.ok(/fixed point/.test(r.value_rounding), JSON.stringify(r).slice(0, 300));
  assert.strictEqual(r.exact_recount, false, "a fixed-point sum is not reported as an exact recount");
  assert.strictEqual(r.value_fraction, undefined, "a rounded value has no fraction");
  let want = 0; // a float sum is close enough to check the 30-place value against
  for (const x of many) want += x.a / x.b;
  assert.ok(Math.abs(Number(r.value) - want) < 1e-9, `${r.value} vs ${want}`);
  r = ask(many, "top 2 group by g with sum(a / b)");
  assert.ok(r.verified === "passed" || /^mismatch|^not checked/.test(r.verified), r.verified);
  if (r.verified === "passed") { assert.ok(/fixed point/.test(r.value_rounding)); assert.strictEqual(r.exact_recount, false); }
  // the documented limitation: `sum(x) group by g` is not recounted, so it is never "passed" over repeating decimals
  r = ask([{ g: "x", a: 1, b: 3 }, { g: "x", a: 2, b: 3 }], "sum(a / b) group by g");
  if (!r.error) assert.notStrictEqual(r.verified, "passed", JSON.stringify(r).slice(0, 200));
}

// ---- the 200-denominator boundary: exact at 200, bounded precision (and labelled so) at 201 ----------------------
{
  // a / b with a = 1 and b = 1001, 1002, ...: one distinct denominator per row; groups g0..g3 split them
  const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ a: 1, b: 1001 + i, g: `g${i % 4}` }));
  const at200 = ask(rowsOf(200), "sum(a / b)");
  assert.strictEqual(at200.verified, "passed");
  assert.strictEqual(at200.exact_recount, true, "200 distinct denominators: exact");
  assert.ok(at200.value_fraction && at200.value_rounding === undefined && at200.value_error_bound === undefined);
  assert.ok(/^exact/.test(at200.arithmetic), at200.arithmetic);
  const at201 = ask(rowsOf(201), "sum(a / b)");
  assert.strictEqual(at201.verified, "passed", "passed within the stated bound");
  assert.strictEqual(at201.exact_recount, false, "201 distinct denominators: fixed point");
  assert.ok(/fixed point/.test(at201.value_rounding));
  assert.strictEqual(at201.value_error_bound, "1e-30");
  assert.strictEqual(at201.value_fraction, undefined);
  assert.ok(/^bounded precision/.test(at201.arithmetic) && !/^exact/.test(at201.arithmetic), at201.arithmetic);
  // the 201-row value is within its bound of the exact sum (computed here with BigInt fractions)
  let n = 0n, d = 1n;
  for (let i = 0; i < 201; i++) { const b = BigInt(1001 + i); n = n * b + d; d = d * b; }
  const scaled = (n * 10n ** 32n) / d; // exact value to 32 places, truncated
  const [ip, fp = ""] = String(at201.value).split(".");
  const shown = BigInt(ip + fp.padEnd(32, "0")); // to 32 places (trailing zeros may be trimmed)
  const diff = scaled > shown ? scaled - shown : shown - scaled;
  assert.ok(diff <= 100n, `shown ${at201.value} is within 1e-30 of the exact sum`);
  // the same boundary in a grouped answer: groups of 50 vs groups with 51 distinct denominators do not cross it,
  // so use one group per row set
  const g200 = ask(rowsOf(200).map((r) => ({ ...r, g: "all" })), "top 1 group by g with sum(a / b)");
  assert.strictEqual(g200.exact_recount, true);
  assert.ok(/^exact/.test(g200.arithmetic));
  const g201 = ask(rowsOf(201).map((r) => ({ ...r, g: "all" })), "top 1 group by g with sum(a / b)");
  assert.strictEqual(g201.exact_recount, false);
  assert.strictEqual(g201.value_error_bound, "1e-30");
  assert.ok(/^bounded precision/.test(g201.arithmetic), g201.arithmetic);
}

// ---- randomized: answers against a separate exact implementation (written here, not shared with src/) -------------
{
  const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
  const F = (n, d = 1n) => { if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d) || 1n; return [n / g, d / g]; };
  const fromText = (t) => { const [i, f = ""] = t.split("."); return F(BigInt(i + f), 10n ** BigInt(f.length)); };
  const ops = { "+": (x, y) => F(x[0] * y[1] + y[0] * x[1], x[1] * y[1]), "-": (x, y) => F(x[0] * y[1] - y[0] * x[1], x[1] * y[1]), "*": (x, y) => F(x[0] * y[0], x[1] * y[1]), "/": (x, y) => (y[0] === 0n ? null : F(x[0] * y[1], x[1] * y[0])) };
  const cmpF = (x, y) => { const l = x[0] * y[1], r = y[0] * x[1]; return l < r ? -1 : l > r ? 1 : 0; };
  // mulberry32: the earlier linear congruential generator took `seed % n` of its low bits, which cycle, so every round
  // drew "+" (found by the third external review)
  let seed = 20261227 >>> 0;
  const rand = (n) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
  const seen = { "+": 0, "-": 0, "*": 0, "/": 0 };
  const dec = () => { const scale = rand(3); const v = (rand(2000) - 300) / 10 ** scale; return Number(v.toFixed(scale)); };
  const parseValue = (r) => (r.value_fraction ? F(...r.value_fraction.split("/").map(BigInt)) : fromText(String(r.value)));
  let checked = 0;
  for (let round = 0; round < 150; round++) {
    const rows = Array.from({ length: 5 + rand(25) }, () => ({ a: dec(), b: dec(), c: dec(), k: ["u", "v", "w"][rand(3)] }));
    const o1 = "+-*/"[rand(4)], o2 = "+-*"[rand(3)];
    seen[o1]++;
    const lit = dec();
    const val = (r) => { const ab = ops[o1](fromText(String(r.a)), fromText(String(r.b))); return ab && ops[o2](ab, fromText(String(r.c))); };
    const litF = fromText(String(lit));
    // count with a literal threshold
    const want = rows.filter((r) => { const v = val(r); return v && cmpF(v, litF) > 0; }).length;
    const got = ask(rows, `count where (a ${o1} b) ${o2} c > ${lit}`);
    assert.strictEqual(got.value, want, `round ${round}: count where (a ${o1} b) ${o2} c > ${lit}`);
    // exact sum with a filter
    const matched = rows.filter((r) => r.k !== "u").map(val).filter(Boolean);
    const sum = ask(rows, `sum((a ${o1} b) ${o2} c) where k != "u"`);
    if (matched.length && !sum.error) {
      assert.strictEqual(sum.verified, "passed", `round ${round}: ${sum.verified}`);
      assert.strictEqual(cmpF(parseValue(sum), matched.reduce(ops["+"])), 0, `round ${round}: sum ${JSON.stringify(sum.value)}`);
      checked++;
    }
  }
  assert.ok(checked > 130, `randomized sums checked: ${checked}`);
  for (const op of "+-*/") assert.ok(seen[op] >= 20, `operator ${op} drawn ${seen[op]} times of 150`);
}

console.log("✓ arithmetic between columns is exact (prices, tax, percentages, thresholds, division, digits)");
