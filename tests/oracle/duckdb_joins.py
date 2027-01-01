"""DuckDB as an independent oracle for lens joins (design 4.5 section 7; CI step, never a runtime dependency).

Generates customers, invoices and payments for each seed, with planted orphans, null keys, repeated payment IDs,
several payments per invoice and two-decimal money; asks the lens (tests/oracle/lens-answers.js) and DuckDB the
same questions, and compares: counts exactly, money as exact decimals, groups as sets. Every answer the lens marks
"passed" must agree; the answers expected to pass must say "passed".

usage: python3 tests/oracle/duckdb_joins.py [seeds]   (after npm run build; needs duckdb)
"""
import csv, json, os, random, shutil, subprocess, sys, tempfile
from decimal import Decimal

import duckdb

SEEDS = int(sys.argv[1]) if len(sys.argv) > 1 else 200
HERE = os.path.dirname(os.path.abspath(__file__))

QUERIES = [
    # name, lens query, SQL, expected to pass
    ("inner_count", "count from invoices join payments on payments.invoice_id = invoices.id",
     "select count(*) from invoices i join payments p on p.invoice_id = i.id", True),
    ("left_count", "count from invoices left join payments on payments.invoice_id = invoices.id",
     "select count(*) from invoices i left join payments p on p.invoice_id = i.id", True),
    ("paid_open", 'sum(payments.amount) from invoices join payments on payments.invoice_id = invoices.id where invoices.status = "open"',
     "select coalesce(sum(p.amount), 0) from invoices i join payments p on p.invoice_id = i.id where i.status = 'open'", True),
    ("billed_distinct", "count distinct(invoices.id) from invoices left join payments on payments.invoice_id = invoices.id",
     "select count(distinct i.id) from invoices i left join payments p on p.invoice_id = i.id", True),
    ("outstanding", "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id",
     "select sum(i.amount - coalesce(t.s, 0)) from invoices i left join (select invoice_id, sum(amount) s from payments where invoice_id is not null group by 1) t on t.invoice_id = i.id", True),
    ("outstanding_by_customer", "top 50 group by customers.name with sum(invoices.amount - payments.amount) from invoices join customers on customers.id = invoices.customer_id left join totals(payments) on payments.invoice_id = invoices.id",
     "select c.name, sum(i.amount - coalesce(t.s, 0)) from invoices i join customers c on c.id = i.customer_id left join (select invoice_id, sum(amount) s from payments where invoice_id is not null group by 1) t on t.invoice_id = i.id group by 1", True),
    ("card_paid", 'sum(payments.amount) from invoices join totals(payments where method = "card") on payments.invoice_id = invoices.id',
     "select coalesce(sum(p.amount), 0) from invoices i join payments p on p.invoice_id = i.id where p.method = 'card'", True),
    ("unpaid_invoices", "count from invoices left join totals(payments) on payments.invoice_id = invoices.id where payments._rows = 0",
     "select count(*) from invoices i where not exists (select 1 from payments p where p.invoice_id = i.id)", True),
    ("orphan_payments", "unmatched payments vs invoices on payments.invoice_id = invoices.id",
     "select count(*), coalesce(sum(amount), 0) from payments p where p.invoice_id is null or not exists (select 1 from invoices i where i.id = p.invoice_id)", True),
    ("repeated_payment_ids", "duplicates payments on id",
     "select count(*), coalesce(sum(n), 0) from (select id, count(*) n from payments where id is not null group by 1 having count(*) > 1)", True),
    ("by_region_paid", "top 50 group by customers.region with sum(payments.amount) from payments join invoices on invoices.id = payments.invoice_id join customers on customers.id = invoices.customer_id",
     "select c.region, sum(p.amount) from payments p join invoices i on i.id = p.invoice_id join customers c on c.id = i.customer_id group by 1", True),
]


def money(r):
    return Decimal(r.randrange(100, 500000)) / 100


def make(seed, root):
    r = random.Random(seed)
    d = os.path.join(root, f"s{seed}")
    os.makedirs(d)
    nc, ni = r.randint(1, 12), r.randint(1, 60)
    customers = [(c, f"name{c}", r.choice(["EU", "US", "APAC"])) for c in range(1, nc + 1)]
    invoices = [(f"INV-{i:04d}", r.randint(1, nc + 2), money(r), r.choice(["open", "closed"])) for i in range(1, ni + 1)]
    payments = []
    for k in range(r.randint(0, 90)):
        roll = r.random()
        inv = "" if roll < 0.05 else f"INV-{r.randint(1, ni + 5):04d}"  # null keys, orphans past ni
        pid = f"P{k}" if r.random() > 0.06 or not payments else payments[r.randrange(len(payments))][0]  # repeated IDs
        payments.append((pid, inv, money(r), r.choice(["card", "wire"])))
    def write(name, header, rows):
        with open(os.path.join(d, name), "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(header)
            for row in rows:
                w.writerow([str(x) for x in row])
    write("customers.csv", ["id", "name", "region"], customers)
    write("invoices.csv", ["id", "customer_id", "amount", "status"], invoices)
    write("payments.csv", ["id", "invoice_id", "amount", "method"], payments if payments else [("P0", "", Decimal("1.00"), "card")])
    return d


def duck(d):
    con = duckdb.connect()
    for t, cols in [("customers", "id INTEGER, name VARCHAR, region VARCHAR"),
                    ("invoices", "id VARCHAR, customer_id INTEGER, amount DECIMAL(38, 10), status VARCHAR"),
                    ("payments", "id VARCHAR, invoice_id VARCHAR, amount DECIMAL(38, 10), method VARCHAR")]:
        con.execute(f"create table {t} ({cols})")
        con.execute(f"insert into {t} select * from read_csv('{os.path.join(d, t + '.csv')}', header = true, all_varchar = true, nullstr = '')")
    return con


def dec(x):
    return None if x is None else Decimal(str(x))


def main():
    root = tempfile.mkdtemp(prefix="duckdb-joins-")
    try:
        run(root)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def run(root):
    manifest = []
    for seed in range(1, SEEDS + 1):
        d = make(seed, root)
        manifest.append({"seed": seed, "dir": d, "tables": {"customers": "customers.csv", "invoices": "invoices.csv", "payments": "payments.csv"},
                         "queries": [{"name": n, "expr": q} for n, q, _, _ in QUERIES]})
    mpath = os.path.join(root, "manifest.json")
    with open(mpath, "w") as f:
        json.dump(manifest, f)
    out = subprocess.run(["node", os.path.join(HERE, "lens-answers.js"), mpath], capture_output=True, text=True, check=True).stdout
    answers = {(a["seed"], a["name"]): a for a in map(json.loads, out.splitlines())}
    failures, checked, passed = [], 0, 0
    for m in manifest:
        con = duck(m["dir"])
        for name, _, sql, must_pass in QUERIES:
            a = answers[(m["seed"], name)]
            where = f"seed {m['seed']} {name}"
            if "error" in a:
                failures.append(f"{where}: lens error {a['error'][:200]}")
                continue
            rows = con.execute(sql).fetchall()
            if a.get("groups") is not None:
                got = {g["group"]: dec(g["value"]) for g in a["groups"]}
                want = {k: Decimal(v) for k, v in rows}
                ok = got == want
            elif name == "orphan_payments":
                ok = a["value"] == rows[0][0] and dec(a["totals"].get("payments.amount", 0)) == Decimal(rows[0][1])
            elif name == "repeated_payment_ids":
                ok = a["value"] == rows[0][0] and a["rows_in_duplicates"] == rows[0][1]
            else:
                ok = dec(a["value"]) == Decimal(rows[0][0])
            checked += 1
            v = str(a.get("verified"))
            if v.startswith("passed"):
                passed += 1
            if not ok and v.startswith("passed"):
                failures.append(f"{where}: passed but wrong: lens {a.get('value')} {a.get('groups')} vs duckdb {rows}")
            elif not ok:
                failures.append(f"{where}: wrong ({v}): lens {a.get('value')} vs duckdb {rows}")
            elif must_pass and not v.startswith("passed"):
                failures.append(f"{where}: right but {v}")
    print(f"duckdb {duckdb.__version__}: {checked} answers over {SEEDS} seeds x {len(QUERIES)} queries, {passed} passed, {len(failures)} disagreements")
    for f in failures[:20]:
        print("  " + f)
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
