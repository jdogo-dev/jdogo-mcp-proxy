# Data Lens on large files: results

`scripts/benchmark-lens-large.js` writes a table of orders (10 columns: id, ISO timestamp, region, category, status,
qty, price, discount with about 10% nulls, active, customer) as CSV and as JSONL from a fixed seed, works out the
exact answers to eleven questions while writing, then opens each file with the real `jdogo-mcp-proxy lens` server over
stdio (`--max-memory-mb 200`) and asks the questions through `jdogo_ctx`. An answer counts only when it is correct,
`complete: true` and `verified: "passed"`. Peak memory is the process's peak resident set (`VmHWM`), so it includes
Node.js itself (about 40 MiB idle). With `--duckdb <dir>` the same files and questions also go to DuckDB, once with
`memory_limit` set to the same 200 MB and once with its defaults; DuckDB is only a yardstick here, never a dependency.

```bash
npm run build
mkdir -p /tmp/duck && (cd /tmp/duck && npm init -y >/dev/null && npm install @duckdb/node-api)
node scripts/benchmark-lens-large.js --rows 100000,500000,1000000 --duckdb /tmp/duck
```

## Before: 4.2.0 at 500,000 rows

| file | open | 11 queries | peak RSS | correct, complete, passed |
|---|---:|---:|---:|---|
| CSV, 41 MB | 8.98 s | 46.4 s | 1,443 MiB | 7/11 |
| JSONL, 87 MB | 8.52 s | 49.0 s | 547 MiB | 7/11 |

`max(price)` failed with "Maximum call stack size exceeded" and the three group-bys said `"not checked"`. Opening
parsed the whole file before deciding it does not fit. (This run shared the machine with other work, load average
about 15 on 8 cores, so its times are inflated; memory and correctness are not.)

## After (this change), 24 December 2026

Node v20.20.2, 8 × Intel(R) Core(TM) i7-6820HQ CPU @ 2.70GHz, lens --max-memory-mb 200

| file | rows | MB | engine | open | 11 queries (total) | peak RSS | correct |
|---|---:|---:|---|---:|---:|---:|---|
| csv | 100,000 | 8 | lens | 211 ms | 2.18 s | 134 MiB | 11/11 complete, passed |
| csv | 100,000 | 8 | DuckDB, memory_limit 200MB | 105 ms | 995 ms | 162 MiB | 11/11 |
| csv | 100,000 | 8 | DuckDB, defaults | 106 ms | 947 ms | 161 MiB | 11/11 |
| jsonl | 100,000 | 17 | lens | 323 ms | 4.13 s | 129 MiB | 11/11 complete, passed |
| jsonl | 100,000 | 17 | DuckDB, memory_limit 200MB | 122 ms | 1.47 s | 193 MiB | 11/11 |
| jsonl | 100,000 | 17 | DuckDB, defaults | 122 ms | 1.36 s | 309 MiB | 11/11 |
| csv | 500,000 | 41 | lens | 812 ms | 9.75 s | 184 MiB | 11/11 complete, passed |
| csv | 500,000 | 41 | DuckDB, memory_limit 200MB | 118 ms | 1.49 s | 278 MiB | 11/11 |
| csv | 500,000 | 41 | DuckDB, defaults | 122 ms | 1.36 s | 315 MiB | 11/11 |
| jsonl | 500,000 | 87 | lens | 1.44 s | 19.50 s | 159 MiB | 11/11 complete, passed |
| jsonl | 500,000 | 87 | DuckDB, memory_limit 200MB | 128 ms | 1.62 s (2 failed) | 252 MiB | 9/11, 2 out of memory or failed |
| jsonl | 500,000 | 87 | DuckDB, defaults | 126 ms | 1.75 s | 425 MiB | 11/11 |
| csv | 1,000,000 | 81 | lens | 1.50 s | 19.52 s | 180 MiB | 11/11 complete, passed |
| csv | 1,000,000 | 81 | DuckDB, memory_limit 200MB | 121 ms | 2.03 s | 285 MiB | 11/11 |
| csv | 1,000,000 | 81 | DuckDB, defaults | 119 ms | 1.83 s | 512 MiB | 11/11 |
| jsonl | 1,000,000 | 173 | lens | 2.80 s | 40.23 s | 174 MiB | 11/11 complete, passed |
| jsonl | 1,000,000 | 173 | DuckDB, memory_limit 200MB | 134 ms | 0 ms (11 failed) | 235 MiB | 0/11, 11 out of memory or failed |
| jsonl | 1,000,000 | 173 | DuckDB, defaults | 128 ms | 2.51 s | 462 MiB | 11/11 |

Per question (lens / DuckDB limited / DuckDB defaults; ✗ = wrong, failed, or for lens not complete and "passed"):

| question | csv 100k | jsonl 100k | csv 500k | jsonl 500k | csv 1000k | jsonl 1000k |
|---|---:|---:|---:|---:|---:|---:|
| `count` | 105 ms / 83 ms / 84 ms | 289 ms / 108 ms / 106 ms | 370 ms / 126 ms / 118 ms | 1.29 s / 141 ms / 139 ms | 675 ms / 177 ms / 164 ms | 2.64 s / 100 ms ✗ / 192 ms |
| `sum(qty)` | 220 ms / 79 ms / 83 ms | 377 ms / 123 ms / 118 ms | 838 ms / 112 ms / 113 ms | 1.76 s / 175 ms / 166 ms | 1.78 s / 165 ms / 152 ms | 3.61 s / 111 ms ✗ / 229 ms |
| `avg(price)` | 306 ms / 117 ms / 86 ms | 477 ms / 135 ms / 124 ms | 1.35 s / 139 ms / 130 ms | 2.14 s / 193 ms / 155 ms | 2.72 s / 175 ms / 168 ms | 4.49 s / 109 ms ✗ / 234 ms |
| `max(price)` | 143 ms / 94 ms / 85 ms | 333 ms / 149 ms / 140 ms | 638 ms / 150 ms / 129 ms | 1.55 s / 191 ms / 163 ms | 1.28 s / 210 ms / 150 ms | 3.28 s / 105 ms ✗ / 222 ms |
| `count where region = "EU-WEST" and qty >= 10` | 160 ms / 93 ms / 86 ms | 344 ms / 132 ms / 117 ms | 743 ms / 133 ms / 124 ms | 1.66 s / 146 ms ✗ / 155 ms | 1.42 s / 174 ms / 156 ms | 3.35 s / 106 ms ✗ / 227 ms |
| `sum(price) where status = "paid"` | 186 ms / 90 ms / 83 ms | 398 ms / 126 ms / 116 ms | 918 ms / 131 ms / 122 ms | 1.83 s / 177 ms / 157 ms | 1.91 s / 210 ms / 167 ms | 3.69 s / 115 ms ✗ / 222 ms |
| `avg(discount)` | 249 ms / 81 ms / 82 ms | 412 ms / 133 ms / 109 ms | 1.11 s / 127 ms / 113 ms | 2.01 s / 145 ms ✗ / 152 ms | 2.19 s / 170 ms / 146 ms | 4.29 s / 100 ms ✗ / 215 ms |
| `count distinct(customer)` | 324 ms / 88 ms / 87 ms | 506 ms / 143 ms / 125 ms | 1.51 s / 142 ms / 122 ms | 2.33 s / 193 ms / 169 ms | 3.05 s / 193 ms / 168 ms | 4.88 s / 107 ms ✗ / 245 ms |
| `rank group by region with sum(qty)` | 167 ms / 93 ms / 91 ms | 341 ms / 139 ms / 123 ms | 775 ms / 150 ms / 130 ms | 1.68 s / 195 ms / 164 ms | 1.48 s / 198 ms / 195 ms | 3.39 s / 113 ms ✗ / 246 ms |
| `top 3 group by category with count` | 95 ms / 86 ms / 87 ms | 274 ms / 138 ms / 139 ms | 466 ms / 137 ms / 127 ms | 1.36 s / 173 ms / 162 ms | 955 ms / 175 ms / 199 ms | 2.78 s / 109 ms ✗ / 238 ms |
| `rank group by status with avg(price)` | 224 ms / 91 ms / 92 ms | 379 ms / 141 ms / 140 ms | 1.03 s / 143 ms / 131 ms | 1.89 s / 184 ms / 168 ms | 2.07 s / 186 ms / 166 ms | 3.84 s / 102 ms ✗ / 242 ms |

DuckDB with `memory_limit = 200MB` ran out of memory on JSONL: 2 of 11 questions at 500,000 rows and all 11 at
1,000,000 ("failed to allocate data of size 32.0 MiB"). Its peak RSS is above 200 MiB even when it succeeds, because
the limit covers DuckDB's buffer manager, not the whole process.

## Reading the numbers

- **Targets met.** 500,000 and 1,000,000 rows, CSV and JSONL: every answer correct, complete and checked, peak 159 to
  184 MiB with `--max-memory-mb 200`. Memory does not grow with the file: the index takes 8 bytes a row and a query
  holds 10,000 rows at a time.
- **DuckDB is much faster.** It answers each question in 0.1 to 0.25 s at any of these sizes; the lens takes 0.4 to
  1.5 s a question on 500,000 CSV rows, about twice that on JSONL and twice again at 1,000,000 rows, because every
  question parses the file again in one JavaScript thread (DuckDB reads it natively on 8 threads) and each part is
  computed twice (the answer and its independent recount). Exact decimal totals in `jdogo/compute` (a BigInt per
  value) are about a third of the query time.
- **The lens uses less memory.** DuckDB with defaults peaked at 315 to 512 MiB on these files; with a 200 MB limit it
  stayed above 200 MiB of RSS and could not read the larger JSONL files at all.
- **Small files now stream too.** An in-memory handle peaks at about five times the estimate of its rows; the
  100,000-row files (8 and 17 MB) used to open in memory and peaked at 256 and 262 MiB (11 queries in 1.5 s). They now
  stream within the limit (134 and 129 MiB) and take 2.2 and 4.1 s for the 11 queries.
