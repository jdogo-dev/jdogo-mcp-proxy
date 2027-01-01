// 4.6 step B: named tables and inner/left equi-joins in the Data Lens.
// Every expected number here is computed independently: by hand for the fixtures, by a nested loop for the seeds.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Lens, parseLensArgs } = require("../dist/lens");
const { runJoin, parseFrom, tokens, collapse, columnMap, rewriteColumns, joinedRows, moneyCheck, joinQuery, ExactSum, ExactSums } = require("../dist/lens-join");
const { decToText } = require("../dist/decimal");
const { queryRows } = require("../dist/context");
const { ColumnTable } = require("../dist/lens-table");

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
    assert.deepStrictEqual(j.duplicate_keys_right, { count: 1, examples: ["INV-001"], matched: 1 }, "two payments on one invoice: a repeated key, reported");
    assert.strictEqual(j.recount, "passed");
    // round 22 pilot: the note names only a repeated table the answer counts or sums; here payments are summed and
    // the repeated invoices rows do not change the answer, so there is no note
    assert.strictEqual(j.fan_out, undefined, JSON.stringify(j));

    // INV-001 counted twice gives 240 billed (190 outstanding): never "passed"
    const twice = ask(L, h, "sum(invoices.amount) from invoices left join payments on payments.invoice_id = invoices.id");
    assert.strictEqual(twice.value, 240);
    assert.match(twice.verified, /^not checked: fan-out \(1 invoices row appears more than once/);
    assert.match(twice.join.fan_out, /1 invoices row appears more than once/);
    assert.match(ask(L, h, "count from invoices join payments on payments.invoice_id = invoices.id").join.fan_out, /1 invoices row appears/,
      "a plain count counts the from table's repeated rows: noted");
    assert.strictEqual(ask(L, h, "count distinct(invoices.id) from invoices join payments on payments.invoice_id = invoices.id").join.fan_out, undefined);
    assert.strictEqual(ask(L, h, "count from payments join invoices on payments.invoice_id = invoices.id").join.fan_out, undefined,
      "many-to-one: each payment once, the invoice repeated, and the count is the payments'");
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


  // ---------------------------------------------------------------- step C: totals per key, reconciliation statements
  {
    const T = lens();
    const { handle: ht } = open(T, { invoices: "erp/invoices.csv", payments: "bank/payments.csv", customers: "crm/customers.csv" });
    const out = ask(T, ht, "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id");
    assert.strictEqual(out.value, 90, "outstanding: 100 - 50 and 40 - 0");
    assert.strictEqual(out.verified, "passed");
    assert.match(out.money_check, /^passed: 2 joined rows recomputed from the source rows, each total recounted/);
    assert.deepStrictEqual(out.row_refs, [
      { invoices: "erp/invoices.csv:2", payments: "bank/payments.csv:2, bank/payments.csv:3" },
      { invoices: "erp/invoices.csv:3", payments: null },
    ]);
    assert.deepStrictEqual(out.join.totals, { rows: 3, keys: 2, null_keys: 0, summed: ["payments.amount"] });
    assert.strictEqual(out.join.duplicate_keys_right.count, 0, "one total per invoice: no fan-out");
    const perInvoice = ask(T, ht, "top 5 group by invoices.id with sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id");
    assert.deepStrictEqual(perInvoice.groups, [{ group: "INV-001", value: 50 }, { group: "INV-002", value: 40 }]);
    assert.strictEqual(perInvoice.verified, "passed");
    const perCustomer = ask(T, ht, "top 5 group by customers.name with sum(invoices.amount - payments.amount) from invoices join customers on customers.id = invoices.customer_id left join totals(payments) on payments.invoice_id = invoices.id");
    assert.deepStrictEqual(perCustomer.groups, [{ group: "Acme", value: 50 }, { group: "Beta", value: 40 }]);
    assert.strictEqual(perCustomer.verified, "passed");
    // the matched payments and the billed amount from the same join: 50 and 140
    assert.strictEqual(ask(T, ht, "sum(payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id").value, 50);
    assert.strictEqual(ask(T, ht, "sum(invoices.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id").verified, "passed");
    // a join with no rows: arithmetic over nothing is 0, not a parse error
    const none = ask(T, ht, "sum(invoices.amount - payments.amount) from invoices join totals(payments where amount > 1000) on payments.invoice_id = invoices.id");
    assert.deepStrictEqual([none.value, none.matched_rows, none.verified], [0, 0, "passed"]);
    assert.match(none.join_note, /the join gives no rows/);
    // unpaid invoices: _rows = 0
    const unpaid = ask(T, ht, "count from invoices left join totals(payments) on payments.invoice_id = invoices.id where payments._rows = 0");
    assert.strictEqual(unpaid.value, 1);
    // totals with a where: only the payments above 25
    const big = ask(T, ht, "sum(payments.amount) from invoices join totals(payments where amount > 25) on payments.invoice_id = invoices.id");
    assert.strictEqual(big.value, 30);
    assert.strictEqual(big.join.totals.where, "amount > 25");
    // the fan-out answer points to totals
    assert.match(ask(T, ht, "sum(invoices.amount) from invoices left join payments on payments.invoice_id = invoices.id").verified, /join totals\(payments\) instead of payments/);
    // errors
    assert.match(ask(T, ht, "count from invoices join totals(payments) on payments.invoice_id = invoices.id where payments.id = \"P1\"").error, /payments has no column id: totals\(payments\) has its keys, the sums of its number columns and _rows/);
    assert.match(ask(T, ht, "count from totals(payments) join invoices on invoices.id = payments.invoice_id").error, /totals\(\.\.\.\) goes after join/);
    // money outside the check's reach is not checked, never passed
    assert.match(ask(T, ht, "sum(payments.amount * 2) from invoices join payments on payments.invoice_id = invoices.id").verified, /^not checked: the per-key money check covers/);
    assert.match(ask(T, ht, "median(payments.amount) from invoices join payments on payments.invoice_id = invoices.id").verified, /^not checked/);
    assert.strictEqual(ask(T, ht, "avg(payments.amount) from invoices join payments on payments.invoice_id = invoices.id").value, 25);

    // unmatched, both ways, and with a where
    const orphans = ask(T, ht, "unmatched payments vs invoices on payments.invoice_id = invoices.id");
    assert.deepStrictEqual([orphans.value, orphans.rows_checked, orphans.verified], [1, 3, "passed"]);
    assert.deepStrictEqual(orphans.totals, { "payments.amount": 7 });
    assert.deepStrictEqual(orphans.rows, [{ source: "bank/payments.csv:4", "payments.id": "P3", "payments.invoice_id": "INV-404", "payments.amount": 7 }]);
    const unpaidInv = ask(T, ht, "unmatched invoices vs payments on invoices.id = payments.invoice_id");
    assert.deepStrictEqual([unpaidInv.value, unpaidInv.totals["invoices.amount"], unpaidInv.rows[0].source], [1, 40, "erp/invoices.csv:3"]);
    assert.strictEqual(ask(T, ht, "unmatched payments vs invoices on payments.invoice_id = invoices.id where amount < 5").value, 0);
    assert.match(ask(T, ht, "unmatched payments vs invoices on payments.invoice_id = invoices.id where invoices.amount > 1").error, /unmatched is about payments/);
    assert.match(ask(T, ht, "unmatched payments invoices").error, /write it as: unmatched/);

    // duplicates: two payments on one invoice is a repeated key, not a repeated payment
    const sameInvoice = ask(T, ht, "duplicates payments on invoice_id");
    assert.deepStrictEqual([sameInvoice.value, sameInvoice.rows_in_duplicates, sameInvoice.verified], [1, 2, "passed"]);
    assert.deepStrictEqual(sameInvoice.keys, [{ key: "INV-001", count: 2, rows: ["bank/payments.csv:2", "bank/payments.csv:3"] }]);
    assert.strictEqual(ask(T, ht, "duplicates payments on id").value, 0, "no payment ID repeats");
    write("dup/payments.csv", "id,invoice_id,amount\nP1,INV-001,30.00\nP2,INV-001,20.00\nP1,INV-001,30.00\nP4,,5.00\n");
    const D = lens();
    const { handle: hd } = open(D, { invoices: "erp/invoices.csv", payments: "dup/payments.csv" });
    const repeated = ask(D, hd, "duplicates payments on id");
    assert.deepStrictEqual([repeated.value, repeated.keys[0].key, repeated.keys[0].rows], [1, "P1", ["dup/payments.csv:2", "dup/payments.csv:4"]]);
    const pair = ask(D, hd, "duplicates payments on invoice_id, amount");
    assert.deepStrictEqual(pair.keys[0], { key: ["INV-001", 30], count: 2, rows: ["dup/payments.csv:2", "dup/payments.csv:4"] });
    assert.strictEqual(ask(D, hd, "duplicates payments on invoice_id").null_keys, 1);
    assert.match(ask(D, hd, "duplicates payments on nope").error, /payments has no column nope/);
  }

  // ---------------------------------------------------------------- the redistribution test (design §7)
  {
    // P2 moves from INV-001 to INV-002: the same rows, the same total paid, the same outstanding grand total (90),
    // but different balances per invoice, and each must be the right one
    write("redis/payments.csv", "id,invoice_id,amount\nP1,INV-001,30.00\nP2,INV-002,20.00\nP3,INV-404,7.00\n");
    const R = lens();
    const { handle: hr } = open(R, { invoices: "erp/invoices.csv", payments: "redis/payments.csv" });
    const q = "top 5 group by invoices.id with sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id";
    const moved = ask(R, hr, q);
    assert.deepStrictEqual(moved.groups, [{ group: "INV-001", value: 70 }, { group: "INV-002", value: 20 }]);
    assert.strictEqual(moved.verified, "passed");
    assert.strictEqual(ask(R, hr, "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id").value, 90);

    // the check sees a misattribution that keeps every count and the grand total: the same answer with two
    // invoices' balances swapped is a mismatch
    const tables = R.multis.get(hr);
    const p = parseFrom(q, tables);
    const eff = new Map(tables);
    eff.set("payments", collapse(tables.get("payments"), p.clause.steps[0]));
    const order = ["invoices", "payments"].map((n) => eff.get(n));
    const map = columnMap(order);
    const rw = rewriteColumns(p.rest, map, ["invoices", "payments"], ["invoices", "payments"]);
    const j = runJoin(eff, p.clause, { maxBytes: 1e9, deadline: Date.now() + 1e4, timeoutSeconds: 10 });
    const rows = joinedRows(j, map, { maxBytes: 1e9, deadline: Date.now() + 1e4, timeoutSeconds: 10 });
    const answer = JSON.parse(queryRows({ handle: "h", version: 1, tool: "t" }, rows, { expr: rw.expr }).text);
    assert.strictEqual(moneyCheck(j, map, rw.expr, rows, answer, tables).ok, true);
    const swapped = { ...answer, groups: [{ group: "INV-001", value: 20 }, { group: "INV-002", value: 70 }] };
    const verdict = moneyCheck(j, map, rw.expr, rows, swapped, tables);
    assert.strictEqual(verdict.ok, false);
    assert.match(verdict.detail, /group "INV-001": the answer is 20, the source rows give 70/);
    assert.strictEqual(moneyCheck(j, map, rw.expr.replace(/^top 5 group by \S+ with /, ""), rows, { value: 91 }, tables).ok, false, "a grand total off by one");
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
    assert.match(err("max(amount)"), /name the table, e.g. 'count from invoices'/);
    assert.deepStrictEqual(ask(L, h, "count(*)").value, { invoices: 2, payments: 3, customers: 3 }, "a bare count: each table's rows");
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

  // ---------------------------------------------------------------- round 22 pilot (2026-12-31): what models wrote
  {
    write("r22/customers.csv", "customer_id,region\nK1,EU\nK2,US\n");
    write("r22/invoices.csv", "invoice_id,customer_id,amount\nI1,K1,10.25\nI2,K1,5.50\nI3,K2,7.75\n");
    write("r22/payments.csv", "payment_id,invoice_id,amount\nQ1,I1,10.25\nQ2,I2,2.50\nQ3,I2,3.00\n");
    const R = lens();
    const { r: c22, handle: g } = open(R, { customers: "r22/customers.csv", invoices: "r22/invoices.csv", payments: "r22/payments.csv" });
    // amounts coincide (10.25 on both sides): a measure, never offered as a key
    assert.doesNotMatch(c22.text, /amount = /, c22.text);
    assert.match(c22.text, /invoices\.invoice_id = payments\.invoice_id/);
    // many-to-one: each customer repeats once per invoice; summing invoices is passed and carries no fan-out note
    const eu = ask(R, g, 'sum(invoices.amount) from invoices join customers on invoices.customer_id = customers.customer_id where customers.region = "EU"');
    assert.strictEqual(eu.value, 15.75);
    assert.strictEqual(eu.verified, "passed");
    assert.strictEqual(eu.join.fan_out, undefined, JSON.stringify(eu.join));
    // several aggregates over a join: each its own query, the join block kept
    const both = ask(R, g, "sum(invoices.amount), count from invoices join customers on invoices.customer_id = customers.customer_id");
    assert.deepStrictEqual(both.values.map((v) => [v.aggregate, v.value, v.verified]), [["sum(invoices.amount)", 23.5, "passed"], ["count", 3, "passed"]]);
    assert.strictEqual(both.join.output_rows, 3);
    const per = ask(R, g, "sum(invoices.amount), sum(payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.invoice_id group by invoices.customer_id");
    assert.deepStrictEqual(per.values[1].groups.map((x) => [x.group, x.value]), [["K1", 15.75], ["K2", 0]], JSON.stringify(per));
    // arithmetic between aggregates: an error that says what to write
    const minus = ask(R, g, "sum(invoices.amount) - sum(payments.amount) from invoices left join payments on payments.invoice_id = invoices.invoice_id");
    assert.match(minus.error, /arithmetic between aggregates .* has no form/);
    assert.match(minus.error, /left join totals\(payments\)/);
    assert.doesNotMatch(ask(R, g, "sum(invoices.amount) - sum(invoices.amount) from invoices").error, /totals\(payments\)/, "no join: no join hint");
  }

  // ---------------------------------------------------------------- round 22 test set (2026-12-31): what Gemini checked again
  {
    // a customer listed twice with no invoices, and one listed twice with an invoice; dates on the card
    write("r22b/customers.csv", "customer_id,region,since\nK1,EU,2025-03-01\nK2,US,2024-11-30\nK2,US,2024-11-30\nK3,EU,2025-01-15\nK3,EU,2025-01-15\n");
    write("r22b/invoices.csv", "invoice_id,customer_id,issued,amount\nI1,K1,2026-01-05,10\nI2,K3,2026-02-10,4\n");
    const B = lens();
    const { r: card, handle: h } = open(B, { customers: "r22b/customers.csv", invoices: "r22b/invoices.csv" });
    assert.match(card.text, /Dates: since 2024-11-30\.\.2025-03-01\./, card.text);
    assert.match(card.text, /Dates: issued 2026-01-05\.\.2026-02-10\./, card.text);
    // duplicated keys say how many of them joined: K2 found no invoice, K3 did (and repeats I2)
    const j = ask(B, h, "sum(invoices.amount) from invoices join customers on invoices.customer_id = customers.customer_id").join;
    assert.deepStrictEqual(j.duplicate_keys_right, { count: 2, examples: ["K2", "K3"], matched: 1 }, JSON.stringify(j));
    assert.strictEqual(j.output_rows, 3);
    // a bare count names no table: each table's rows
    const all = ask(B, h, "count");
    assert.deepStrictEqual([all.value, all.verified], [{ customers: 5, invoices: 2 }, "passed"], JSON.stringify(all));
    // a distinct count per group has no form: the error says to join one row per key
    const cd = ask(B, h, "group by customers.region with count distinct(invoices.invoice_id) from invoices join customers on invoices.customer_id = customers.customer_id");
    assert.match(cd.error, /not count distinct.*totals\(customers\)/s, cd.error);
    // a where comparing two columns is recomputed by the per-key money check, and a wrong total is still caught
    write("r22b/paid.csv", "payment_id,invoice_id,amount\nP1,I1,12\nP2,I1,0.5\nP3,I2,3\n");
    const C = lens();
    const { handle: hc } = open(C, { invoices: "r22b/invoices.csv", paid: "r22b/paid.csv" });
    const over = ask(C, hc, "sum(paid.amount - invoices.amount) from invoices join totals(paid) on paid.invoice_id = invoices.invoice_id where paid.amount > invoices.amount");
    assert.deepStrictEqual([over.value, over.verified], [2.5, "passed"], JSON.stringify(over));
    assert.match(over.money_check, /^passed/);
  }

  // ---------------------------------------------------------------- round 22 test set 3: what Gemini read before its first call
  {
    write("desc/orders/2026-01.csv", "id,account_id,total\nO1,A1,5\n");
    write("desc/orders/2026-02.csv", "id,account_id,total\nO2,A2,7\n");
    write("desc/orders/notes.csv", "note\nhello\n");
    write("desc/accounts.csv", "id,country\nA1,FR\n");
    const D = new Lens(parseLensArgs(["--root", path.join(root, "desc")]));
    const ins = D.instructions(), tool = D.tools()[0];
    // files in one folder with the same columns are one pattern, their columns said once; a file with others stays apart
    assert.match(ins, /Files: accounts\.csv, orders\/2026-01\.csv, orders\/2026-02\.csv, orders\/notes\.csv\.|Files: accounts\.csv, orders\/\*\.csv/, ins);
    write("desc/orders/notes.csv", "id,account_id,total\nO3,A1,1\n");
    const E = new Lens(parseLensArgs(["--root", path.join(root, "desc")]));
    assert.match(E.instructions(), /Files: accounts\.csv, orders\/\*\.csv \(3 files\)\./, E.instructions());
    assert.strictEqual((E.tools()[0].description.match(/account_id/g) || []).length, 1, E.tools()[0].description);
    // several tables: the instructions say how to join, with names that are not the files'
    assert.match(E.instructions(), /Joins: .*totals\(refunds\).*passed was recounted independently/);
    // the query parameter points to lens_open when it is the only tool
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /jdogo_ctx/);
    // one table: no join line
    const F = new Lens(parseLensArgs(["--root", path.join(root, "desc", "orders")]));
    assert.doesNotMatch(F.instructions(), /Joins:/, F.instructions());
  }

  // ---------------------------------------------------------------- round 22 test set 2: ties at the cut, SQL's having
  {
    const ids = Array.from({ length: 300 }, (_, i) => `C${String(i).padStart(3, "0")}`);
    write("tie/customers.csv", "customer_id,region\n" + [...ids, "C007", "C123"].map((c) => `${c},EU`).join("\n") + "\n");
    const T = lens();
    const r = T.call("lens_open", { path: "tie/customers.csv", query: "top 20 group by customer_id with count" });
    const o = JSON.parse(r.text.slice(r.text.indexOf("{", r.text.indexOf("Query:")), r.text.lastIndexOf("}") + 1));
    assert.deepStrictEqual(o.leaders.map((x) => x.group), ["C007", "C123"], "every group ahead of the tie listed");
    assert.strictEqual(o.tied_at_cutoff_count, 298);
    assert.strictEqual(o.tied_at_cutoff.length, 23, "the 18 places left, and 5 more; not 200");
    assert.ok(o.truncated && /having > 1/.test(o.tie_hint), o.tie_hint);
    for (const q of ["group by customer_id having count > 1", "group by customer_id with count having count > 1", "group by customer_id with count having > 1"]) {
      const h = T.call("lens_open", { path: "tie/customers.csv", query: q });
      assert.match(h.text, /"value":\["C007","C123"\]/, `${q}: ${h.text.slice(0, 400)}`);
    }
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
    // reading tables to join needs 1.25 × their rows' estimate plus 32 MB: 4 MiB refuses at open
    const tiny = open(lens(["--max-memory-mb", "4"]), { a: "big/a.csv", b: "big/b.csv" }).r;
    assert.ok(tiny.isError && /did not fit/.test(tiny.text), tiny.text);
    // 3,000 × 3,000 rows on one key: 9 million pairs, more than 40 MiB of memory holds
    const S = lens(["--max-memory-mb", "40"]);
    const { r, handle: hs } = open(S, { a: "big/a.csv", b: "big/b.csv" });
    assert.ok(!r.isError, r.text);
    const big = S.call("jdogo_ctx", { op: "query", handle: hs, expr: "count from a join b on b.k = a.k" });
    assert.ok(big.isError && /more than --max-memory-mb leaves room for/.test(big.text), big.text);
    // a query's working memory (120 bytes a row of its tables since 4.7) is charged before it runs
    const two = S.multis.get(hs);
    const short = joinQuery({ handle: hs, version: 1, tool: "t" }, two, { expr: "count from a join b on b.k = a.k" }, { maxBytes: 500_000, tablesBytes: 5 * 1048576, deadline: Date.now() + 9e5, timeoutSeconds: 900 });
    assert.ok(short.isError && /reads 6000 rows and needs about 1 MB to work in, beyond the 5 MB the open tables take/.test(short.text), short.text);
    assert.match(short.text, /Raise --max-memory-mb to about 7\b/);
    for (const e of ["unmatched a vs b on b.k = a.k", "duplicates a on k"]) {
      const x = joinQuery({ handle: hs, version: 1, tool: "t" }, two, { expr: e }, { maxBytes: 100_000, deadline: Date.now() + 9e5, timeoutSeconds: 900 });
      assert.ok(x.isError && /needs about \d+ MB to work in/.test(x.text), x.text);
    }
    // a cancel from the client stops the loop
    const C = lens();
    const { handle: hc } = open(C, { a: "big/a.csv", b: "big/b.csv" });
    let calls = 0;
    const cancelled = C.call("jdogo_ctx", { op: "query", handle: hc, expr: "count from a join b on b.k = a.k" }, { cancelled: () => ++calls > 3 });
    assert.ok(cancelled.isError && /Cancelled by the client while joining b/.test(cancelled.text), cancelled.text);
    // and so does the deadline
    const cols = (rows) => ColumnTable.fromRows(rows, { columns: ["k"], fileColumn: "_file", lineColumn: "_line" });
    const parsedA = { name: "a", data: cols(Array.from({ length: 10000 }, (_, i) => ({ k: i % 3, _file: "a", _line: i + 2 }))), columns: ["k", "_file", "_line"], fileColumn: "_file", lineColumn: "_line" };
    const parsedB = { name: "b", data: cols(Array.from({ length: 10000 }, (_, i) => ({ k: i % 3, _file: "b", _line: i + 2 }))), columns: ["k", "_file", "_line"], fileColumn: "_file", lineColumn: "_line" };
    const map = new Map([["a", parsedA], ["b", parsedB]]);
    const clause = parseFrom("count from a join b on b.k = a.k", map).clause;
    const late = runJoin(map, clause, { maxBytes: 1e9, deadline: Date.now() - 1, timeoutSeconds: 7 });
    assert.ok(late.error && /Stopped after 7 s \(--query-timeout-seconds\)/.test(late.error), JSON.stringify(late).slice(0, 200));
  }

  // ---------------------------------------------------------------- tokens keep strings whole
  {
    const words = tokens('count where name = "from x join y" from a').filter((t) => t.kind === "word").map((t) => t.text);
    assert.deepStrictEqual(words, ["count", "where", "name", "from", "a"]);
    const map = new Map([["a", { name: "a", data: ColumnTable.fromRows([], { columns: ["name"], fileColumn: "_file", lineColumn: "_line" }), columns: ["name"], fileColumn: "_file", lineColumn: "_line" }]]);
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
      if (!rRepeats && pairs.some(([a]) => a.g === "a")) assert.strictEqual(sum.verified, "passed", `seed ${seed}: ${sum.verified}`);
      const unmatched = ask(S, hs, "count from l left join r on r.k = l.k where r.id is missing");
      assert.strictEqual(unmatched.value, leftOut.length, `seed ${seed}: unmatched left rows`);
      // totals: each left row against the sum of its right rows (0 when none)
      const paid = (a) => rightRows.filter((b) => a.k && b.k === a.k).reduce((n, b) => n + cents(Number(b.amt)), 0);
      const bal = ask(S, hs, "sum(l.amt - r.amt) from l left join totals(r) on r.k = l.k");
      assert.strictEqual(cents(bal.value), left.reduce((n, a) => n + cents(Number(a.amt)) - paid(a), 0), `seed ${seed}: balances`);
      // a total joins once per left row with its key: with a repeated left key it repeats, and summing it is fan-out
      const leftKeys = left.filter((a) => a.k).map((a) => a.k);
      const totalRepeats = rightRows.some((b) => b.k && leftKeys.filter((k) => k === b.k).length > 1);
      if (totalRepeats) assert.match(bal.verified, /^not checked: fan-out \(\d+ r rows? appears? more than once/, `seed ${seed}`);
      else assert.strictEqual(bal.verified, "passed", `seed ${seed}: ${bal.verified}`);
      const byG = ask(S, hs, "top 2 group by l.g with sum(l.amt - r.amt) from l left join totals(r) on r.k = l.k");
      for (const g of byG.groups) {
        assert.strictEqual(cents(g.value), left.filter((a) => a.g === g.group).reduce((n, a) => n + cents(Number(a.amt)) - paid(a), 0), `seed ${seed}: group ${g.group}`);
      }
      assert.strictEqual(byG.verified, totalRepeats ? byG.verified.startsWith("not checked: fan-out") && byG.verified : "passed", `seed ${seed}: ${byG.verified}`);
      const orphanR = ask(S, hs, "unmatched r vs l on r.k = l.k");
      assert.strictEqual(orphanR.value, rightRows.filter((b) => !b.k || !left.some((a) => a.k === b.k)).length, `seed ${seed}: unmatched r`);
      assert.strictEqual(orphanR.verified, "passed");
      const dk = ask(S, hs, "duplicates l on k");
      const counts = new Map();
      for (const a of left) if (a.k) counts.set(a.k, (counts.get(a.k) ?? 0) + 1);
      assert.strictEqual(dk.value, [...counts.values()].filter((n) => n > 1).length, `seed ${seed}: duplicate keys`);
    }
  }

  // ---------------------------------------------------------------- joins too big for one query: in parts
  {
    const lines = ["id,customer_id,amount,status"], pay = ["id,invoice_id,amount,method"], cust = ["id,region"];
    for (let c = 1; c <= 40; c++) cust.push(`${c},R${c % 5}`);
    let p = 0;
    for (let i = 1; i <= 3000; i++) {
      lines.push(`I${i},${1 + (i % 43)},${((i * 37 % 9000) / 100 + 10).toFixed(2)},${i % 3 ? "open" : "closed"}`);
      for (let k = 0; k < i % 4; k++) pay.push(`P${++p},I${i},${(((i + k) * 13 % 900) / 100 + 1).toFixed(2)},${k % 2 ? "card" : "wire"}`);
    }
    for (let q = 0; q < 30; q++) pay.push(`P${++p},${q % 3 ? `I${9000 + q}` : ""},2.5,card`);
    write("big/invoices.csv", lines.join("\n") + "\n");
    write("big/payments.csv", pay.join("\n") + "\n");
    write("big/customers.csv", cust.join("\n") + "\n");
    const B = new Lens(parseLensArgs(["--root", path.join(root, "big")]));
    const ob = B.call("lens_open", { paths: { customers: "customers.csv", invoices: "invoices.csv", payments: "payments.csv" } });
    const hb = /ctx_[0-9a-f]{16}/.exec(ob.text)[0];
    const tables = B.multis.get(hb);
    const lim = (maxBytes) => ({ maxBytes, perRowBytes: 0, deadline: Date.now() + 60000, timeoutSeconds: 60 });
    const qs = [
      "count from invoices join payments on payments.invoice_id = invoices.id",
      'sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id where invoices.status = "open"',
      "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id",
      "top 10 group by customers.region with sum(invoices.amount - payments.amount) from invoices join customers on customers.id = invoices.customer_id left join totals(payments) on payments.invoice_id = invoices.id",
      'avg(invoices.amount - payments.amount + 1) from invoices left join totals(payments) on payments.invoice_id = invoices.id where invoices.status = "open"',
      "top 3 group by payments.method with count from invoices join payments on payments.invoice_id = invoices.id",
      "count distinct(invoices.customer_id) from invoices join payments on payments.invoice_id = invoices.id",
      "max(payments.amount - invoices.amount) from invoices join payments on payments.invoice_id = invoices.id",
    ];
    for (const q of qs) {
      const a = JSON.parse(joinQuery({ handle: hb, version: 1, tool: "t" }, tables, { expr: q }, lim(1e9)).text);
      const r = joinQuery({ handle: hb, version: 1, tool: "t" }, tables, { expr: q }, lim(150000));
      assert.ok(!r.isError, `${q}: ${r.text}`);
      const b = JSON.parse(r.text);
      assert.match(b.streamed, /joined rows aggregated in \d+ parts/, q);
      assert.ok(!a.streamed, q);
      assert.deepStrictEqual([b.value, b.groups], [a.value, a.groups], q);
      assert.strictEqual(b.verified, a.verified, q);
      assert.strictEqual(!!b.money_check, !!a.money_check, q);
      assert.ok(!JSON.stringify(b).includes("__sum"), `${q}: derived column told back`);
    }
    // in parts, arithmetic other than + and - asks to filter first instead of answering wrong
    const mul = joinQuery({ handle: hb, version: 1, tool: "t" }, tables, { expr: "sum(invoices.amount * 2) from invoices join payments on payments.invoice_id = invoices.id" }, lim(150000));
    assert.ok(mul.isError || JSON.parse(mul.text).verified !== "passed");
    // exact sums: decimals as written, past 2^53, and exponents
    const es = (xs, signs = []) => { const e = new ExactSum(); xs.forEach((x, i) => e.add(x, signs[i] ?? 1)); return [e.value(), decToText(e.dec()).text]; };
    assert.deepStrictEqual(es([0.1, 0.2]), [0.3, "0.3"]);
    assert.deepStrictEqual(es([9007199254740991, 1, 0.01]), ["9007199254740992.01", "9007199254740992.01"]);
    assert.deepStrictEqual(es([1e-7, 3]), [3.0000001, "3.0000001"]);
    assert.deepStrictEqual(es([10, 2.5], [1, -1]), [7.5, "7.5"]);
    assert.deepStrictEqual(es([0.30000000000000004, 0.3], [1, -1]), [4e-17, "0.00000000000000004"]);
    // 4.7: many groups' sums in arrays (ExactSums), and one sum added to another (addSum), as ExactSum gives them
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = () => {
      const r = rnd();
      return r < 0.5 ? Math.round(rnd() * 1e7) / 100 : r < 0.6 ? -Math.round(rnd() * 1e9) : r < 0.7 ? 9007199254740991 - Math.floor(rnd() * 3)
        : r < 0.8 ? rnd() * 1e-9 : r < 0.85 ? 1.5e21 * rnd() : r < 0.9 ? 0.1 + rnd() : r < 0.95 ? -0 : Math.round(rnd() * 1e12) / 1e6;
    };
    for (let round = 0; round < 40; round++) {
      const G = 1 + Math.floor(rnd() * 30), acc = new ExactSums(G), ref = Array.from({ length: G }, () => new ExactSum());
      for (let k = 0; k < 400; k++) { const g = Math.floor(rnd() * G), x = pick(), sg = rnd() < 0.3 ? -1 : 1; assert.strictEqual(acc.add(g, x, sg), ref[g].add(x, sg)); }
      for (let g = 0; g < G; g++) {
        assert.deepStrictEqual(acc.value(g), ref[g].value(), `ExactSums group ${g}`);
        const t1 = new ExactSum(), t2 = new ExactSum();
        t1.add(0.05); t2.add(0.05);
        acc.addTo(t1, g, -1);
        t2.addDec(ref[g].dec(), -1);
        assert.deepStrictEqual(t1.value(), t2.value(), `addTo group ${g}`);
        const t3 = new ExactSum(); t3.add(1.25); t3.addSum(ref[g], 1);
        const t4 = new ExactSum(); t4.add(1.25); t4.addDec(ref[g].dec(), 1);
        assert.deepStrictEqual(t3.value(), t4.value(), `addSum group ${g}`);
      }
    }
  }

  // ---------------------------------------------------------------- 4.7: part by part, the same answer as whole rows
  {
    const { readColumns } = require("../dist/lens-read");
    const dir = path.join(tmp, "parts");
    fs.mkdirSync(dir, { recursive: true });
    let seed = 5;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const regions = ["EU", "US", "APAC", "LATAM"], methods = ["card", "wire", "cash"];
    fs.writeFileSync(path.join(dir, "customers.csv"), "id,region\n" + Array.from({ length: 200 }, (_, i) => `${i},${regions[i % 4]}`).join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "invoices.csv"), "id,customer_id,amount,status\n" + Array.from({ length: 3000 }, (_, i) =>
      `INV-${i},${Math.floor(rnd() * 210)},${(rnd() * 1000).toFixed(2)},${rnd() < 0.3 ? "open" : "closed"}`).join("\n") + "\n");
    const pays = [];
    for (let i = 0; i < 4500; i++) pays.push(`P${i},${rnd() < 0.02 ? "" : `INV-${Math.floor(rnd() * 3100)}`},${(rnd() * 500).toFixed(2)},${methods[i % 3]}`);
    fs.writeFileSync(path.join(dir, "payments.csv"), "id,invoice_id,amount,method\n" + pays.join("\n") + "\n");
    const tbls = new Map();
    for (const n of ["customers", "invoices", "payments"]) {
      const real = path.join(dir, `${n}.csv`), st = fs.statSync(real);
      const c = readColumns(n, [{ real, shown: `${n}.csv`, size: st.size, mtimeMs: st.mtimeMs }], { budgetBytes: 1e9, readBytes: 1 << 16 });
      tbls.set(n, { name: n, source: n, data: c.table, columns: c.columns, fileColumn: c.fileColumn, lineColumn: c.lineColumn, perFile: c.perFile, notes: c.notes });
    }
    const IP = "from invoices join payments on payments.invoice_id = invoices.id";
    const LT = "from invoices left join totals(payments) on payments.invoice_id = invoices.id";
    const IC = "from invoices join customers on customers.id = invoices.customer_id";
    const qs = [
      `count ${IP}`, `count ${IP} where invoices.status = "open"`, `sum(payments.amount) ${IP}`, `avg(payments.amount) ${IP} where payments.amount > 100`,
      `min(payments.amount) ${IP}`, `max(invoices.amount) ${IP} where invoices.status = "none"`, `sum(invoices.amount - payments.amount) ${LT}`,
      `count ${LT} where payments._rows = 0`, `top 3 group by customers.region with sum(invoices.amount) ${IC}`,
      `bottom 2 group by customers.region with count ${IC} where invoices.status = "open"`, `group by payments.method with avg(payments.amount) ${IP}`,
      `top 2 group by customers.region with sum(invoices.amount - payments.amount) from invoices join customers on customers.id = invoices.customer_id left join totals(payments) on payments.invoice_id = invoices.id`,
      `count distinct(invoices.id) ${IP}`, `median(payments.amount) ${IP}`, `sum(invoices.amount * 2) ${IP}`, `invoices.id ${IP} where payments.amount > 495`,
    ];
    const run = (expr, streamRows) => {
      const r = joinQuery({ handle: "h", version: 1, tool: "t" }, tbls, { expr, __jdogo_refs: 3 }, { maxBytes: 1e9, deadline: Date.now() + 6e4, timeoutSeconds: 60, streamRows });
      const o = r.isError ? { error: r.text } : JSON.parse(r.text);
      return o;
    };
    let inParts = 0;
    for (const q of qs) {
      const whole = run(q, Infinity), part = run(q, 500);
      if (part.streamed) inParts++;
      for (const k of ["streamed", "rewritten_expr", "derived_columns", "arithmetic"]) { delete whole[k]; delete part[k]; }
      assert.deepStrictEqual(part, whole, `${q}: part by part as over whole rows`);
    }
    assert.ok(inParts >= 10, `${inParts} of ${qs.length} answered part by part`);
  }

  console.log("✓ lens joins: named tables, inner and left joins, totals per key, unmatched and duplicates, per-key money check, redistribution, fan-out never passed, sources, limits, joins in parts, round 22 spellings and test sets, 200 seeds, large joins part by part as over whole rows");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
