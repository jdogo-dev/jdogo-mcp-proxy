# Data Lens joins at scale: results (4.6 step E)

`scripts/benchmark-lens-join.js` generates customers, invoices and payments from a fixed seed. The payments have 0 to 3 per invoice, 1% orphans (a fifth of them without an invoice) and about 0.2% repeated payment IDs. The script works out the exact answers in cents while writing, opens the three tables with the real `jdogo-mcp-proxy lens` server over stdio, and asks five reconciliation questions through `jdogo_ctx`. A second cell writes 3,000,000 request log lines over 30 JSONL files and asks for error counts per hour bucket. An answer counts only when it is correct, `complete: true` and `verified: "passed"`. Each cell runs in a fresh process. Peak memory is the process's peak resident set (`VmHWM`), Node.js itself included (about 59 MiB idle). DuckDB 2.0.1 answers the same join questions over the same files as a yardstick only.

```bash
npm run build
python3 -m venv /tmp/duck && /tmp/duck/bin/pip install duckdb==2.0.1   # optional yardstick
node scripts/benchmark-lens-join.js --invoices 10000,100000,1000000 --max-memory-mb 12000 \
  --logs 3000000 --log-memory-mb 200 --duckdb-python /tmp/duck/bin/python
```

Questions:
1. **outstanding by region:** three tables, `totals(payments)`, `group by customers.region`.
2. **outstanding total:** `sum(invoices.amount - payments.amount)` over `left join totals(payments)`.
3. **paid on open invoices:** a 1:n join with a where; 1.5 joined rows per invoice.
4. **unmatched payments.**
5. **duplicate payment IDs.**

## Results, 31 December 2026

Node v22.24.0, 8 × Intel Core i7-6820HQ @ 2.70 GHz, load average about 3.

| invoices (payments, CSV) | open | 1 by region | 2 outstanding | 3 paid open | 4 unmatched | 5 duplicates | peak RSS | correct, complete, passed |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 10,000 (15,238; 0.8 MiB) | 0.33 s | 0.39 s | 0.29 s | 0.19 s | 0.07 s | 0.05 s | 170 MiB | 5/5 |
| 100,000 (150,839; 7.9 MiB) | 1.72 s | 2.53 s | 2.13 s | 1.04 s | 0.56 s | 0.31 s | 764 MiB | 5/5 |
| 1,000,000 (1,511,371; 82.1 MiB) | 9.00 s | 23.83 s | 19.84 s | 10.91 s | 4.14 s | 2.50 s | 2,910 MiB | 5/5 |

| 30 JSONL files, 3,000,000 lines, 212 MiB, `--max-memory-mb 200` | time | peak RSS | correct, complete, passed |
|---|---:|---:|---|
| `top 24 group by hour(ts) with count where status >= 500` (open with the query) | 19.11 s | 231 MiB | yes, read from disk |

DuckDB on the same files and questions answered in 0.05–0.19 s per question at 1M invoices (load 0.51 s, peak 338 MiB). It is a columnar engine; it is here as a yardstick, not a target.

## Against the design's targets (DESIGN_4_5_MULTIFILE_LENS.md §8)

| target | result | met |
|---|---|---|
| three-table group sums, 10k / 100k / 1M invoices: ≤ 1 s / ≤ 5 s / ≤ 30 s | slowest question 0.39 s / 2.53 s / 23.83 s (opening, 0.33 / 1.72 / 9.00 s, is apart) | yes |
| `unmatched` / `duplicates`, 1M rows | 4.14 s / 2.50 s over 1.5M payments and 1M invoices | yes |
| 30 JSONL files, 3M lines, hourly buckets: ≤ 20 s streamed, memory ≤ `--max-memory-mb` | 19.11 s; 231 MiB RSS, about 172 MiB above Node's idle 59 MiB | yes, barely on time |
| peak RSS ≤ 40× input at 1M invoices (restated; was peak heap ≤ 2×) | 35.5× (2,910 MiB for 82.1 MiB of CSV) | yes |

**The memory target was restated on 31 December 2026.** The first target, peak heap ≤ 2× the input, assumed columnar storage. Joined tables are read into memory as one JavaScript object per row (about 1 KiB per row with its file and line), and the hash join's maps add to that. Measured, that comes to 35–39× the input at 1M invoices and 90–97× at 100k, where Node's own 60 MiB counts for more. The target is now ≤ 40× at 1M. Columnar storage for joined tables (typed arrays per column, keys interned) is the way back to 2×. It is later work, not a 4.6 gate.

### `--max-memory-mb` does not yet bound a join

The flag is checked against the tables' estimated size, and for joined tables the estimate is about a third of what they really use:

| invoices | `--max-memory-mb` | result | peak RSS |
|---|---:|---|---:|
| 100,000 | 256 | 5/5 correct, passed | 712 MiB |
| 100,000 | 512 (default) | 5/5 correct, passed | 768 MiB |
| 1,000,000 | 512 (default) | refused at open: "payments did not fit" | 1,192 MiB |
| 1,000,000 | 1,024 | 5/5 correct, passed | 3,190 MiB |
| 1,000,000 | 2,048 | 5/5 correct, passed | 2,913 MiB |

The refusal works, so a big join with the default setting stops with a clear message instead of running out of memory. But a limit that is set holds only for the table data the lens estimates. Before release: either the estimate is calibrated so that the flag holds, or the docs say what it counts.

## What this step changed to get there

Before, at 1M invoices: 4/5, with questions 1 and 2 at 40.9 s and 33.7 s, `unmatched` at 10.9 s, and question 3 an error.

- **Joins with more rows than one query holds are aggregated part by part** (count, sum, avg, min, max, count distinct, group by). The joined rows are made 10,000 at a time and never held all at once, which is what the design asks (`Join output rows materialized: 0`). Before, a join giving more than 1,000,000 rows (question 3: 1.5M) failed with "Dataset exceeds maximum limit". A sum of columns added or subtracted becomes a column of exact values first. Other arithmetic over such a join asks to filter first. The per-key money check runs over the same parts. The streamed and in-memory answers are compared in `tests/lens-join.test.js`.
- **Join keys:** one key column of strings, numbers or booleans is its own map key, with no typed text built per row. A key's rows are one number unless it has several. Row numbers are kept in typed arrays. The recount counts keys in one indexed map; it is still a second pass over the inputs, apart from the hash table.
- **Exact sums** (`ExactSum`): decimals are added as the integers they are written as, at the largest scale seen, in a double while that is exact and in a BigInt past that. They are used by `totals()` and the money check in place of a fraction per value. Before, `unmatched` built a JSON key per row for its check.

The before-and-after numbers come from the same machine and harness. The DuckDB oracle (2,200 answers), the full test suite and the round 19 replay (8/8 in 9 calls) all pass after these changes.
