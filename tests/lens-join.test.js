// 4.6 step B: named tables and inner/left equi-joins in the Data Lens.
// Every expected number here is computed independently: by hand for the fixtures, by a nested loop for the seeds.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Lens, parseLensArgs } = require("../dist/lens");
const { runJoin, parseFrom, tokens } = require("../dist/lens-join");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-join-")));
const root = path.join(tmp, "root");
const write = (rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };

function lens(extra = []) { return new Lens(parseLensArgs(["--root", root, ...extra])); }
function open(L, paths, query) {
  const r = L.call("lens_open", { paths, ...(query ? { query } : {}) });
  const handle = /ctx_[0-9a-f]{16}/.exec(r.text)?.[0];
  return { r, handle };
}
function ask(L, handle, expr) {
  const r = L.call("jdogo_ctx", { op: "query", handle, expr });
  if (r.isError) return { error: r.text };
  return JSON.parse(r.text);
}

try {
  // ---------------------------------------------------------------- the reconciliation fixture (design §7)
  write("erp/invoices.csv", "id,customer_id,amount\nINV-001,C1,100.00\nINV-002,C2,40.00\n");
  write("bank/payments.csv", "id,invoice_id,amount\nP1,INV-001,30.00\nP2,INV-001,20.00\nP3,INV-404,7.00\n");
  write("crm/customers.csv", "id,name,region\nC1,Acme,EU\nC2,Beta,US\nC3,Gamma,EU\n");
  const L = lens();
  const { r: card, handle: h } = open(L, { invoices: "erp/invoices.csv", payments: "bank/payments.csv", customers: "crm/customers.csv" });
  assert.ok(!card.isError && h, card.text);
  assert.match(card.text, /invoices: erp\/invoices\.csv, 2 rows/);
  assert.match(card.text, /Likely join keys: .*invoices\.customer_id = customers\.id/);
  assert.match(card.text, /payments\.invoice_id = invoices\.id/);

  {
    const billed = ask(L, h, "sum(invoices.amount) from invoices");
    assert.strictEqual(billed.value, 140);
    assert.strictEqual(billed.verified, "passed");
    assert.deepStrictEqual(billed.row_refs, [{ invoices: "erp/invoices.csv:2" }, { invoices: "erp/invoices.csv:3" }]);
    // the table can be named by its columns alone
    assert.strictEqual(ask(L, h, "sum(invoices.amount)").value, 140);

    const matched = ask(L, h, "sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id");
    assert.strictEqual(matched.value, 50);
    assert.strictEqual(matched.verified, "passed", "summing the many side of a 1:n join counts each payment once");
    assert.deepStrictEqual(matched.row_refs, [
      { invoices: "erp/invoices.csv:2", payments: "bank/payments.csv:2" },
      { invoices: "erp/invoices.csv:2", payments: "bank/payments.csv:3" },
    ]);
    const j = matched.join;
    assert.deepStrictEqual(
      [j.kind, j.left_rows, j.right_rows, j.matched_left, j.unmatched_left, j.matched_right, j.unmatched_right, j.output_rows],
      ["inner", 2, 3, 1, 1, 2, 1, 2]);
    assert.deepStrictEqual(j.duplicate_keys_right, { count: 1, examples: ["INV-001"] }, "two payments on one invoice: a repeated key, reported");
    assert.strictEqual(j.recount, "passed");
    assert.match(j.fan_out, /1 invoices row appears more than once/);

    // INV-001 counted twice gives 240 billed (190 outstanding): never "passed"
    const twice = ask(L, h, "sum(invoices.amount) from invoices left join payments on payments.invoice_id = invoices.id");
    assert.strictEqual(twice.value, 240);
    assert.match(twice.verified, /^not checked: fan-out \(1 invoices row appears more than once/);
    const outstanding = ask(L, h, "sum(invoices.amount - payments.amount) from invoices left join payments on payments.invoice_id = invoices.id");
    assert.ok(!String(outstanding.verified).startsWith("passed"), JSON.stringify(outstanding));
    // count distinct counts the invoices themselves, whatever the fan-out
    const invoices = ask(L, h, "count distinct(invoices.id) from invoices left join payments on payments.invoice_id = invoices.id");
    assert.strictEqual(invoices.value, 2);
    assert.strictEqual(invoices.verified, "passed");
    // an unpaid invoice: the left join keeps it, its payment columns absent
    const unpaid = ask(L, h, "count from invoices left join payments on payments.invoice_id = invoices.id where payments.id is missing");
    assert.strictEqual(unpaid.value, 1);
    assert.deepStrictEqual(unpaid.row_refs, [{ invoices: "erp/invoices.csv:3", payments: null }]);
    assert.strictEqual(ask(L, h, "count from invoices left join payments on payments.invoice_id = invoices.id where payments.id is null").value, 1);

    // the orphan payment: kept apart, with its count and sum and its source line
    const orphan = ask(L, h, "sum(payments.amount) from payments left join invoices on invoices.id = payments.invoice_id where invoices.id is missing");
    assert.strictEqual(orphan.value, 7);
    assert.strictEqual(orphan.matched_rows, 1);
    assert.deepStrictEqual(orphan.row_refs, [{ payments: "bank/payments.csv:4", invoices: null }]);
    assert.strictEqual(orphan.verified, "passed");
    assert.strictEqual(orphan.join.unmatched_left, 1);

    // three tables, grouped by a column of the third
    const byCustomer = ask(L, h, "top 5 group by customers.name with sum(payments.amount) from invoices join customers on customers.id = invoices.customer_id left join payments on payments.invoice_id = invoices.id");
    assert.deepStrictEqual(byCustomer.groups, [{ group: "Acme", value: 50 }, { group: "Beta", value: 0 }]);
    assert.strictEqual(byCustomer.verified, "passed");
    assert.ok(Array.isArray(byCustomer.join) && byCustomer.join.length === 2);
    assert.strictEqual(byCustomer.join[0].unmatched_right, 1, "Gamma has no invoice");
    // bare column names work when one table of the clause has them
    assert.strictEqual(ask(L, h, "count from invoices join customers on customers.id = invoices.customer_id where region = \"EU\"").value, 1);
    // group columns are told back as table.column
    const multi = ask(L, h, "group by customers.region, invoices.id with count from invoices join customers on customers.id = invoices.customer_id");
    assert.deepStrictEqual(multi.group_columns, ["customers.region", "invoices.id"]);
    assert.ok(!JSON.stringify(multi).includes("__"), "no internal column names in answers");
    assert.ok(!JSON.stringify(multi).includes("_join_row_id"));
  }

  // ---------------------------------------------------------------- errors an agent can act on
  {
    const err = (e) => { const a = ask(L, h, e); assert.ok(a.error, `${e} should fail`); return a.error; };
    assert.match(err("sum(amount) from invoices join payments on payments.invoice_id = invoices.id"), /column amount is in invoices and payments: write invoices\.amount or payments\.amount/);
    assert.match(err("count from orders"), /no table orders .*invoices, payments, customers/);
    assert.match(err("count from invoices join payments on payments.nope = invoices.id"), /payments has no column nope/);
    assert.match(err("count from invoices join invoices on invoices.id = invoices.id"), /already in the from clause/);
    assert.match(err("count from invoices right join payments on payments.invoice_id = invoices.id"), /right joins are not supported/);
    assert.match(err("count from invoices join payments on payments.amount > invoices.amount"), /only = joins/);
    assert.match(err("count"), /name the table, e.g. 'count from invoices'/);
    assert.match(err("sum(payments.amount) where invoices.id = \"INV-001\""), /say how they join/);
    assert.match(err("count from invoices where payments.id = \"P1\""), /payments is not in the from clause/);
    assert.match(err("from invoices join payments on payments.invoice_id = invoices.id"), /say what to compute/);
    const slice = L.call("jdogo_ctx", { op: "slice", handle: h, offset: 0, limit: 2 });
    assert.ok(slice.isError && /not offered on a handle of several tables/.test(slice.text));
    const d = JSON.parse(L.call("jdogo_ctx", { op: "describe", handle: h }).text);
    assert.deepStrictEqual(d.tables.map((t) => [t.name, t.rows]), [["invoices", 2], ["payments", 3], ["customers", 3]]);
    assert.ok(d.likely_keys.some((k) => k.left === "invoices.customer_id" && k.right === "customers.id"));
    // lens_open's own errors
    assert.match(L.call("lens_open", { paths: { invoices: "erp/invoices.csv" } }).text, /give two or more/);
    assert.match(L.call("lens_open", { paths: { "bad name": "erp/invoices.csv", b: "bank/payments.csv" } }).text, /not usable in queries/);
    assert.match(L.call("lens_open", { paths: { a: "erp/invoices.csv", b: "nope.csv" } }).text, /^b: /);
  }

  // ---------------------------------------------------------------- open and answer in one call; follow-ups
  {
    const one = L.call("lens_open", { paths: { invoices: "erp/invoices.csv", payments: "bank/payments.csv" }, query: "count from payments left join invoices on invoices.id = payments.invoice_id where invoices.id is missing" });
    assert.ok(!one.isError, one.text);
    const answer = JSON.parse(one.text.slice(one.text.indexOf("{")));
    assert.strictEqual(answer.value, 1);
    const h2 = /ctx_[0-9a-f]{16}/.exec(one.text)[0];
    const again = L.call("lens_open", { handle: h2, query: "sum(payments.amount) from payments" });
    assert.strictEqual(JSON.parse(again.text).value, 57);
  }

  // ---------------------------------------------------------------- keys: composite, nulls, types, leading zeroes
  {
    write("k/stock.csv", "store,sku,qty\nS1,007,5\nS1,7,6\nS2,007,1\nS3,,4\n");
    write("k/prices.csv", "store,sku,price\nS1,007,2.50\nS2,007,3.00\nS2,8,9.99\nS9,,1.00\n");
    write("k/numbers.csv", "sku,label\n7,seven\n8,eight\n");
    const K = lens();
    const { handle: hk } = open(K, { stock: "k/stock.csv", prices: "k/prices.csv", numbers: "k/numbers.csv" });
    const both = ask(K, hk, "sum(stock.qty) from stock join prices on prices.store = stock.store and prices.sku = stock.sku");
    assert.strictEqual(both.value, 6, "S1/007 (5) and S2/007 (1); 007 is not 7");
    assert.deepStrictEqual([both.join.matched_left, both.join.unmatched_left, both.join.unmatched_right], [2, 2, 2]);
    assert.deepStrictEqual(both.join.null_keys, { left: 1, right: 1 }, "an empty sku never matches, and is counted");
    assert.strictEqual(both.join.on, "prices.store = stock.store and prices.sku = stock.sku");
    // stock.sku is text (007 keeps its zeroes), numbers.sku is a number: nothing matches, and the answer says why
    const typed = ask(K, hk, "count from stock left join numbers on numbers.sku = stock.sku");
    assert.strictEqual(typed.join.matched_left, 0);
    assert.match(typed.join.key_types, /stock\.sku is text, numbers\.sku is number/);
    // a left join keeps every left row: matched + unmatched = rows
    assert.strictEqual(typed.value, 4);
  }

  // ---------------------------------------------------------------- a table over many files
  {
    write("multi/pay/jan.csv", "id,invoice_id,amount\nA1,INV-001,10.00\n");
    write("multi/pay/feb.csv", "id,invoice_id,amount\nB1,INV-001,5.25\nB2,INV-002,1.75\n");
    const M = lens();
    const { r, handle: hm } = open(M, { invoices: "erp/invoices.csv", payments: "multi/pay/*.csv" });
    assert.match(r.text, /payments: 2 files matching multi\/pay\/\*\.csv, 3 rows/);
    const s = ask(M, hm, "sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id where invoices.id = \"INV-001\"");
    assert.strictEqual(s.value, 15.25);
    assert.deepStrictEqual(s.row_refs.map((x) => x.payments), ["multi/pay/feb.csv:2", "multi/pay/jan.csv:2"]);
    // a file changed since lens_open: no answer about the old contents
    fs.appendFileSync(path.join(root, "multi/pay/jan.csv"), "A2,INV-002,1.00\n");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, "multi/pay/jan.csv"), later, later);
    const stale = M.call("jdogo_ctx", { op: "query", handle: hm, expr: "count from payments" });
    assert.ok(stale.isError && /Files changed since lens_open: multi\/pay\/jan\.csv/.test(stale.text), stale.text);
  }

  // ---------------------------------------------------------------- an incomplete table: never "passed"
  {
    write("bad/invoices.jsonl", '{"id":"INV-001","amount":100}\nnot json\n{"id":"INV-002","amount":40}\n');
    const B = lens();
    const { handle: hb } = open(B, { invoices: "bad/invoices.jsonl", payments: "bank/payments.csv" });
    const a = ask(B, hb, "sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id");
    assert.strictEqual(a.value, 50);
    assert.strictEqual(a.complete, false);
    assert.ok(!String(a.verified).startsWith("passed"), a.verified);
  }

  // ---------------------------------------------------------------- limits inside the match loop
  {
    const n = 3000;
    write("big/a.csv", "k,v\n" + Array.from({ length: n }, (_, i) => `x,${i}`).join("\n") + "\n");
    write("big/b.csv", "k,w\n" + Array.from({ length: n }, (_, i) => `x,${i}`).join("\n") + "\n");
    // 3,000 × 3,000 rows on one key: 9 million pairs, more than 4 MiB of memory holds
    const S = lens(["--max-memory-mb", "4"]);
    const { r, handle: hs } = open(S, { a: "big/a.csv", b: "big/b.csv" });
    assert.ok(!r.isError, r.text);
    const big = S.call("jdogo_ctx", { op: "query", handle: hs, expr: "count from a join b on b.k = a.k" });
    assert.ok(big.isError && /more than half of --max-memory-mb holds/.test(big.text), big.text);
    // a cancel from the client stops the loop
    const C = lens();
    const { handle: hc } = open(C, { a: "big/a.csv", b: "big/b.csv" });
    let calls = 0;
    const cancelled = C.call("jdogo_ctx", { op: "query", handle: hc, expr: "count from a join b on b.k = a.k" }, { cancelled: () => ++calls > 3 });
    assert.ok(cancelled.isError && /Cancelled by the client while joining b/.test(cancelled.text), cancelled.text);
    // and so does the deadline
    const parsedA = { name: "a", rows: Array.from({ length: 10000 }, (_, i) => ({ k: i % 3, _file: "a", _line: i + 2 })), columns: ["k", "_file", "_line"], fileColumn: "_file", lineColumn: "_line" };
    const parsedB = { name: "b", rows: Array.from({ length: 10000 }, (_, i) => ({ k: i % 3, _file: "b", _line: i + 2 })), columns: ["k", "_file", "_line"], fileColumn: "_file", lineColumn: "_line" };
    const map = new Map([["a", parsedA], ["b", parsedB]]);
    const clause = parseFrom("count from a join b on b.k = a.k", map).clause;
    const late = runJoin(map, clause, { maxBytes: 1e9, deadline: Date.now() - 1, timeoutSeconds: 7 });
    assert.ok(late.error && /Stopped after 7 s \(--query-timeout-seconds\)/.test(late.error), JSON.stringify(late).slice(0, 200));
  }

  // ---------------------------------------------------------------- tokens keep strings whole
  {
    const words = tokens('count where name = "from x join y" from a').filter((t) => t.kind === "word").map((t) => t.text);
    assert.deepStrictEqual(words, ["count", "where", "name", "from", "a"]);
    const map = new Map([["a", { name: "a", rows: [], columns: ["name"], fileColumn: "_file", lineColumn: "_line" }]]);
    const p = parseFrom('count where name = "from x join y" from a', map);
    assert.strictEqual(p.rest, 'count where name = "from x join y"');
  }

  // ---------------------------------------------------------------- 200 seeds against a nested loop
  {
    function mulberry32(a) {
      return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    }
    const cents = (x) => Math.round(x * 100);
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = mulberry32(seed);
      const keyOf = () => (rnd() < 0.08 ? "" : `K${Math.floor(rnd() * 12)}`);
      const nl = 1 + Math.floor(rnd() * 25), nr = Math.floor(rnd() * 30);
      const left = Array.from({ length: nl }, (_, i) => ({ id: `L${i}`, k: keyOf(), g: rnd() < 0.5 ? "a" : "b", amt: (Math.floor(rnd() * 10000) / 100).toFixed(2) }));
      const right = Array.from({ length: nr }, (_, i) => ({ id: `R${i}`, k: keyOf(), amt: (Math.floor(rnd() * 10000) / 100).toFixed(2) }));
      const csv = (rows, cols) => cols.join(",") + "\n" + rows.map((r) => cols.map((c) => r[c]).join(",")).join("\n") + "\n";
      write(`seed/${seed}/l.csv`, csv(left, ["id", "k", "g", "amt"]));
      write(`seed/${seed}/r.csv`, nr ? csv(right, ["id", "k", "amt"]) : "id,k,amt\nR0,,0.00\n");
      const rightRows = nr ? right : [{ id: "R0", k: "", amt: "0.00" }];
      const S = lens();
      const { handle: hs } = open(S, { l: `seed/${seed}/l.csv`, r: `seed/${seed}/r.csv` });
      // the nested loop: every pair, keys equal and not empty
      const pairs = [];
      for (const a of left) for (const b of rightRows) if (a.k && b.k && a.k === b.k) pairs.push([a, b]);
      const leftOut = left.filter((a) => !pairs.some(([x]) => x === a));
      const inner = ask(S, hs, "count from l join r on r.k = l.k");
      assert.strictEqual(inner.value, pairs.length, `seed ${seed}: inner count`);
      const lj = ask(S, hs, "count from l left join r on r.k = l.k");
      assert.strictEqual(lj.value, pairs.length + leftOut.length, `seed ${seed}: left count`);
      assert.strictEqual(lj.join.matched_left + lj.join.unmatched_left, nl, `seed ${seed}: matched + unmatched = rows`);
      assert.strictEqual(lj.join.recount, "passed");
      const sum = ask(S, hs, "sum(r.amt) from l join r on r.k = l.k where l.g = \"a\"");
      const want = pairs.filter(([a]) => a.g === "a").reduce((n, [, b]) => n + cents(Number(b.amt)), 0);
      if (pairs.some(([a]) => a.g === "a")) assert.strictEqual(cents(sum.value), want, `seed ${seed}: sum over the joined rows`);
      // a sum over r is "passed" only when no r row repeats among the rows summed
      const rRepeats = new Set(pairs.map(([, b]) => b)).size < pairs.length;
      if (rRepeats) assert.ok(!String(sum.verified).startsWith("passed"), `seed ${seed}: fan-out never passed`);
      const unmatched = ask(S, hs, "count from l left join r on r.k = l.k where r.id is missing");
      assert.strictEqual(unmatched.value, leftOut.length, `seed ${seed}: unmatched left rows`);
    }
  }

  console.log("✓ lens joins: named tables, inner and left joins, unmatched and duplicate keys, fan-out never passed, sources, limits, 200 seeds");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
