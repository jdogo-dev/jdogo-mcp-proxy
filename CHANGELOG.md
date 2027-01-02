# Changelog

Changes to `@jdogo/mcp-proxy`. Until 4.0.0 the proxy lived in [jdogo-js](https://github.com/jdogo-dev/jdogo-js) (`mcp-proxy/`); this repository keeps that history. Releases are tagged `vX.Y.Z` here (earlier tags were `mcp-proxy-vX.Y.Z` in jdogo-js).

## Unreleased

- **`lens`: pattern and streamed handles kept in `--context-dir` too.** 4.8.0 kept one-file and joined handles
  there; a handle from `lens_open` on a pattern (`sales/*.csv`), or on a file streamed from disk, was still kept in
  memory only, so a client that starts a new lens process for every call lost it by the next call. The folder now keeps a
  record of these handles: the pattern or path, and each file's path, size and time. The record holds no rows and no
  example values. Another lens process of the same session opens the files again under the same handle and gives
  the same answers. It refuses if a file changed since, or a pattern now matches other files, and then drops the
  record. A release from any process of the session removes it. An adaptive proxy that shares the folder never
  answers from a record. `tests/lens-reopen-records.test.js` covers a pattern read into memory, a file streamed from
  disk and a pattern streamed from disk.

## 4.8.0 - 2027-01-02

- **The proxy exits when stopped by a signal with stdin still open.** On SIGTERM or SIGINT the proxy passed the signal
  to the server, which exited, but the proxy itself waited for its stdin to end. A client that closes by signalling
  and keeps its end of the pipe open (the Vercel AI SDK's stdio transport on `close()`) was left with one proxy
  process per connection until the app exited. Now the proxy stops reading once the server has closed.
  `tests/signal-exit.test.js` covers the proxy and `lens`, with both signals.
- **`lens`: joined handles kept in `--context-dir`.** With `--context-dir` and `--session-id`, a handle from
  `lens_open {paths}` was kept in memory only, so a client that starts a new lens process for every call (LangChain's
  `get_tools()`, LlamaIndex's `BasicMCPClient`) lost it by the next call. The folder now keeps a record of the
  handle: each table's name and source, and each file's path, size and time, with no rows. Another lens process of the
  same session opens the same tables again under the same handle and gives the same answers. It refuses if a file
  has changed since, or a pattern now matches other files, and then drops the record. When a lens handle is not
  found, the answer now says to open the files again, and names `--context-dir` and `--session-id`, instead of
  telling the agent to re-run the original tool. `tests/lens-reopen.test.js` covers this.
- **Agent framework examples with checks that need no model** (`examples/frameworks`):
  - LangChain and LangGraph in Python (`langchain-mcp-adapters`);
  - LangChain.js and LangGraph.js (`@langchain/mcp-adapters`);
  - the Vercel AI SDK (`@ai-sdk/mcp`);
  - the OpenAI Agents SDK (`MCPServerStdio`; its 5 s default timeout is too short for big `lens` joins);
  - LlamaIndex (`llama-index-tools-mcp`, with `mcp_text.py`: an open session, and the results' text instead of their
    Python repr).

  They run in the CI jobs Frameworks (Python) and Frameworks (JS).

## 4.7.0 - 2027-01-02

- **`lens`: joined tables held by column (4.7 step 1).** Tables opened with `paths` were one JavaScript object per row,
  about 190 bytes a row with its file and line; they are now held by column: numbers in a `Float64Array`, repeated
  text as dictionary codes, mostly distinct text packed as UTF-8, anything else (objects, mixed types) as before, and
  each row's file and line as small integers. CSV, TSV and JSONL files are read a part at a time through the row index
  of streamed handles, so a file's whole text and all its row objects are never in memory at once. On 1M invoices,
  1.5M payments and 100k customers (82 MiB of CSV) the three tables hold 110 MiB instead of 480 MiB (44 bytes a row
  instead of 193) and opening them peaks at 406 MiB RSS instead of 1,600 MiB.
  - **The same answers.** Every value reads back as the in-memory reader gave it (the same numbers, strings, nulls and
    column order), and the notes, per-file row counts and incompleteness are the same; `tests/lens-table.test.js`
    compares every cell on each column kind and on CSV, TSV, JSONL, JSON and multi-file tables. A JSON file, or a
    file the row index cannot read, is read whole as before and then moved into columns, so it keeps its 4.6 notes
    and errors. An empty file still counts as 0 rows.
  - `where` clauses on a whole table (`totals(t where ...)`, `unmatched ... where`, `duplicates ... where`, and the
    money check's recount) are evaluated 65,536 rows at a time; each row is judged on its own values, so the rows kept
    are the same, and tables above the evaluator's 1,000,000 rows no longer stop it.
  - Memory charged against `--max-memory-mb` is what the columns hold.
- **`lens`: large joins answered part by part, from the columns (4.7 step 2).** A join of more than 65,536 rows is
  aggregated 65,536 rows at a time, each part built with only the columns the query names, as joins above 1,000,000
  rows already were: the same values, groups and checks, and the answer says `"streamed": "the N joined rows aggregated
  in K parts"`. Its `row_refs` are the rows the engine lists over whole rows (the joined rows its where clause keeps,
  the first 1,000). A form the parts cannot answer (arithmetic other than + and -, a listing) and an answer with no
  matching rows (for the engine's hint of the values there are) run over whole rows as before.
  - Smaller joins build their joined rows with only the columns an aggregate names; any error reruns over whole rows.
  - `totals(t)` sums in arrays per key, exactly (the same values), and the money check adds each recounted total as
    its exact sum instead of a fraction per joined row. The join counts its probe side's keys by number instead of a
    map of every key, with the same recount and the same duplicate examples in the same order.
- **`lens`: join keys hashed from the columns (4.7 step 3).** Keys are no longer decoded into strings and kept in maps:
  each is hashed from the bytes the column store holds (UTF-8 text, dictionary words, numbers) into a key index of
  typed arrays, one number per distinct key. Keys are equal exactly when 4.6's maps called them equal ("42" is not 42,
  -0 is 0). The join, its recount, `totals(t)`, the money check, `unmatched` and `duplicates` all use it; each recount
  and check uses an index of its own with a different hash function, and `duplicates` counts its keys a second time
  that way instead of sorting them.
  - 5M invoices and 7.5M payments (419 MiB of CSV) now answer the five benchmark questions with
    `--max-memory-mb 1024`; before, every question was refused or ran out of memory.
  - Work memory charged per row of the tables a query reads goes from 120 to 32 bytes, calibrated on the process's peak
    RSS over the open tables (at most 25 bytes a row at 5M), since the key indexes live outside V8's heap.
  - The guard against joins that multiply rows charges only joined rows beyond the rows the query reads (those are in
    the 32 bytes); a join that gives more rows than that is still stopped when they do not fit.
  - Sums skip writing each amount as text when it has at most 6 decimals (the same digits, checked on 3M values).
  - Tables that do not fit the column store within `--max-memory-mb` are still refused at open: joins do not read
    tables from disk.

## 4.6.0 - 2027-01-01

- **`lens`: tables joined in one query (4.6 step B).** `lens_open {paths: {invoices: "erp/invoices.csv", payments: "bank/*.csv"}}`
  opens two to eight named tables (each a file or a pattern) as one handle, and a query names the join in a `from`
  clause anywhere in it: `sum(payments.amount) from invoices left join payments on payments.invoice_id = invoices.id where ...`.
  Inner and left equi-joins, one or more `=` keys (`and`), several joins in a row; columns as `table.column` (a bare name
  when one table of the clause has it). Without a `from` clause, a query that names one table's columns runs on that table.
  - **Every join answer has a `join` block:** rows on each side, matched and unmatched on both sides, rows out,
    duplicate keys on each side with examples, null keys (never matched, as in SQL) and key types that differ
    (`"007"` is text and never matches `7`; mixed types are reported). Row references name each table's file and line:
    `{"invoices": "erp/invoices.csv:2", "payments": "bank/payments.csv:3"}` (`null` for a left join's missing side).
  - **Fan-out is never `passed`:** a sum, average or median over a table whose rows repeat in the join (an invoice
    matching two payments) is `not checked: fan-out (...)`. Summing the many side (payments) is checked as usual;
    `count distinct(invoices.id)` counts the invoices. The reconciliation fixture (design §7) answers billed 140,
    matched payments 50, the orphan payment 7 from its own line, and refuses 240 (an invoice counted twice).
  - **The join is recounted:** for every key, the rows it gives must equal left × right (inner) or left × max(1, right)
    (left), counted in a second pass over the inputs; a difference makes the answer `mismatch: join recount`.
  - **Limits inside the match loop:** the joined rows may use half of `--max-memory-mb`, and `--query-timeout-seconds`
    and the client's cancel are checked every 4,096 rows, also while one key matches many rows. Tables are read into
    memory (a table that does not fit is refused with its name). `table.column is missing` means no value there,
    as for a union's missing columns. Ops other than `query`, `describe` and `release` are refused on these handles.
  - **`describe` and the card name likely join keys** (same column name, or `customer_id` against `customers.id`, with
    how many values match). A file changed after opening makes answers refuse, as for patterns.
  - `lens_open`'s schema grows by 85 tokens (483 to 568). `tests/lens-join.test.js`: the fixture, composite and null keys,
    leading zeroes, a table over many files, incomplete input, each limit, and 200 random seeds against a nested loop
    (counts, unmatched rows, exact sums; fan-out never `passed`). The round 19 replay is unchanged (8/8 in 9 calls).
- **`lens`: reconciliation over joined tables (4.6 step C).**
  - **`totals(table [where ...])` after `join`** sums a table per key before the join: one row per key, every column
    whose values are all numbers summed exactly, `_rows` with how many rows the key has, and 0 (not null) for a key
    with no rows. So `sum(invoices.amount - payments.amount) from invoices left join totals(payments) on
    payments.invoice_id = invoices.id` is the outstanding balance (90 on the design's fixture, `passed`), per invoice
    or per customer with `group by`; `where payments._rows = 0` finds unpaid invoices. Each total cites its source
    rows; the `join` block reports the rows summed, keys made and rows left out for a null key. A fan-out answer
    now says to join `totals(...)` instead.
  - **`unmatched payments vs invoices on payments.invoice_id = invoices.id [where ...]`**: the rows of the first table
    with no match (a null key counts as no match), their count, exact totals of number columns and up to 20 rows with
    file and line; recounted against the second table's keys as a set.
  - **`duplicates payments on id[, other] [where ...]`**: keys that occur more than once, with counts and source rows
    (up to 20 keys, 10 rows each), null keys apart; recounted by sorting the keys. Two payments on one invoice is a
    repeated `invoice_id`, not a repeated payment: the fixture tests both.
  - **Money over a join is `passed` only after a per-key check:** sums and averages of columns added or subtracted
    (optionally grouped by one column, with a where) are recomputed from the source rows, each operand read from its
    own table's row and each total summed again from its rows, as exact decimals, and compared exactly with the
    answer and its groups. Other money over a join (median, multiplication, several group columns) is `not checked`,
    never `passed`. The redistribution test moves a payment to another invoice (same rows, same grand total):
    balances per invoice change and are checked, and the same answer with two balances swapped is a `mismatch`.
  - **The join recount also compares every joined pair's keys** value by value (type and value).
  - **DuckDB as an oracle in CI** (`tests/oracle/duckdb_joins.py`, job "Joins vs DuckDB", `duckdb==2.0.1` in its own
    virtual environment, never a dependency): 200 seeds of customers, invoices and payments with orphans, null keys,
    repeated payment IDs and several payments per invoice, 11 questions each (counts, sums with where, balances
    overall and per customer, totals with where, unpaid invoices, unmatched, duplicates, three-table group by):
    2,200 answers, all `passed`, 0 disagreements. It found two gaps, fixed: a `totals(... where ...)` keeping no rows
    lost its number columns, and arithmetic over a join with no rows did not parse.
- **`lens`: joins at scale (4.6 step E, performance).** `scripts/benchmark-lens-join.js`, results in
  `scripts/benchmark-lens-join.md`.
  - **Joins giving more rows than one query holds (1,000,000) are aggregated part by part** (count, sum, avg, min,
    max, count distinct, group by), never held all at once; before, they failed with "Dataset exceeds maximum limit".
    Sums of columns added or subtracted work the same way; other arithmetic over such a join asks to filter first.
  - **Faster joins and exact sums.** One-column keys are their own map keys, key rows and row numbers are compact,
    and decimal sums are added as scaled integers. At 1M invoices (1.5M payments) every question is correct and
    `passed`: three-table balances by region in 23.8 s (was 40.9 s), `unmatched` in 4.1 s (was 10.9 s), and the
    1:n join in 10.9 s (was an error).
  - **Against the design's targets:** the time targets hold at 10k, 100k and 1M invoices, for `unmatched` and
    `duplicates` at 1M rows, and for 3M log lines in 30 files (19.1 s, read from disk). Memory: joined tables take
    about 35× their CSV size (2.9 GB for 82 MiB at 1M invoices). The first target, 2×, assumed columnar storage, so it
    was restated as ≤ 40× (met); columnar storage is later work.
  - **`--max-memory-mb` bounds joins.** Opening tables to join needs 1.25 × their estimated size plus 32 MB. Each
    join query, `unmatched` and `duplicates` is charged about 300 bytes per row of its tables before it runs, and one
    that does not fit is refused at once with the memory it needs ("Raise --max-memory-mb to about 1652"). Joined
    rows that do not fit what is left are aggregated part by part. `totals()` keeps its source rows as row numbers.
    Checked with Node's heap capped at the limit: 100k invoices answer from 192 MB and 1M from 1,536 MB, and below
    that the questions are refused, never run out of memory.
- **`lens`: what models did over joins in round 22 (2026-12-31 to 2027-01-01).** Each change comes from a run's
  trace, where a model wrote something the lens refused, or checked a right answer again.
  - **Before the first call.** When the files hold several tables, the server's instructions give the join grammar
    (`paths`, `left join totals(...)` and `_rows`, `unmatched ... vs ...`, `duplicates ... on ...`, `having`), with
    example names that are not the files', and say that an answer marked `passed` was recounted from the source
    rows and needs no second query. Files in one folder with the same columns are named once, as a pattern
    (`invoices/*.csv (12 files, 1014 KB)`), with their columns once: twelve monthly files were named with their
    columns twelve times, in the description and the instructions (5,400 characters, now 4,150 with the join
    grammar). `lens_open`'s `query` parameter points to `lens_open` for more queries when it is the only tool.
  - **The tables card** lists date ranges (`Dates: issued 2026-01-01..2026-12-31`) for columns whose every value is
    an ISO date or time, and its likely join keys leave out columns of decimals (`invoices.amount =
    payments.amount` was offered because amounts coincide).
  - **The `join` block:** the `fan_out` note names only a table the answer counts or sums (the tables a sum, average
    or median reads, and for a plain `count` the from table); before, a `passed` sum over invoices joined to
    customers carried "customers rows appear more than once". `duplicate_keys_left`/`_right` gain `matched`, the
    duplicated keys that found a row on the other side: customers listed twice with no invoices (`matched: 0`) do
    not change a sum over invoices. The `fan-out` verdict itself is unchanged.
  - **More money is checked:** a where comparing two columns (`... where payments.amount > invoices.amount`) goes
    through the per-key check, evaluated over derived columns as the answer is; it was `not checked`, and models
    summed each side again.
  - **Spellings:** several aggregates in one query work over joins (`sum(invoices.amount), count from ... join ...`,
    each its own query, the join block kept); SQL's `having count > 1` is read as `with count ... having > 1`; a bare
    `count` on several tables answers each table's rows. `sum(a) - sum(b)` and a group by with `count distinct`
    (neither has a form in the grammar) are errors that say what to write instead, over a join `totals(...)`.
  - **Tie answers are shorter:** a `top N` whose cut falls in a tie names the places left and 5 more tied groups,
    not up to 200 (`top 20 group by customer_id with count` over 2,000 customers, 4 listed twice, was about 4,400
    tokens for 4 groups). Every group ahead of the tie is still listed, `tied_at_cutoff_count` counts them all, and
    `tie_hint` says how to ask for only the groups ahead (`having > 1`).
  - `tests/lens-join.test.js` has a block for each; `tests/adaptive.test.js` expects the shorter tie (10 groups of
    85). The DuckDB oracle (2,200 answers, 0 disagreements) and the round 19 replay (8/8 in 9 calls) are unchanged.
- **Measured against each agent's own tools (round 22, customers, invoices and payments with planted orphans,
  duplicates and fan-out traps; answers from DuckDB; 8 questions, 3 repeats):** on a test set no run had seen, with
  the build fixed before it ran, cost per correct answer against the CLI's shell tools was −64% with Claude Haiku
  (24/24 right against 22/24), −53% with Claude Sonnet and −16% with Gemini (agy) (24/24 each), at 1.2 to 2.2 lens
  calls per question against 4.2 to 12.6; no wrong answer was marked `passed`. On the first test set, before the
  changes above, the lens was −30%, −40% and +5%; the changes were found on that set and two more, which are
  therefore not unseen data. Gemini costs count its thinking tokens once (corrected on 1 January 2027; first published
  as −6% and +14%, which counted them twice). Details: the hub's
  `scripts/bench/jdogo_4_0_live/results/rounds/round22/README.md`.

- **MCP tool annotations on the proxy's own tools.** `jdogo_ctx`, `lens_list` and `lens_open` declare `readOnlyHint: true`,
  `destructiveHint: false`, `idempotentHint: true` and `openWorldHint: false`. Every op reads the proxy's copy of a result
  or files under lens's roots, and `release` only drops that copy, so no source data ever changes. The `jdogo_ctx` the
  proxy offers with `--refresh-tools` says `openWorldHint: true`, because it may call the source tool again (only
  tools the operator confirmed read-only). Before, these tools had no annotations, so clients and registries had to
  assume the MCP defaults (may write, may destroy, open world), and a third-party registry scan flagged them as missing. The
  annotations add 27 tokens to `jdogo_ctx`'s schema (295 to 322), read once with the tool list. A wrapped server's
  own annotations are passed on unchanged. `tests/annotations.test.js` checks the definitions, what the proxy injects
  (with and without refresh) and what the lens server lists.

## 4.5.0 - 2026-12-29

- **`lens`: many files as one table (4.5A).** `lens_open {path: "logs/*.jsonl"}` opens every file the pattern matches (`*`, `**`, `?`, `[...]`, under the `--root` folders only) as one handle. Each row has `_file` and `_line` (its source line; for JSON its array position), renamed `_source_file`/`_source_line` if a file already uses those names. The card lists the files with row counts and reports columns missing from some files and columns whose type differs between files. An unreadable file, skipped JSONL lines or ragged CSV rows make answers `incomplete: ...`, never `passed`. Files are read in path order and once per real file (aliases and symlinks deduplicated; links out of the roots left out). A file changed or removed after opening makes `jdogo_ctx` refuse with the file names until the pattern is opened again (the same files keep the same handle). Limits: `--max-files` (default 200) counts distinct permitted files, `--max-file-mb` per file. One-file behaviour is unchanged.
  - **Discovery never silently drops files:** a path naming an existing file opens that file even with pattern characters in its name; folders the pattern cannot reach are not searched; a folder that could hold a match but is more than 16 levels deep or cannot be listed, or a matching entry that cannot be read, makes every answer `incomplete`; more than 100,000 folder entries looked at is refused.
  - **Read from disk when the files do not fit in `--max-memory-mb`:** one index per file (row offsets and source lines) within one memory budget; every op but `diff`, with the same answers as in memory (tested on the same files both ways, exact arithmetic included). A JSON file in such a pattern is refused by name.
  - **Group by several columns is checked** (`top 50 group by service, _file with count where ...`): the same one-pass count and independent recount as one column, ties reported, in memory and from disk. Groups are keyed exactly (`1` and `"1"`, `null` and `"null"` stay apart). The answer now has the one-column shape: `value` is the group's values (`{"service": "payments", "_file": "app/2026-12-24.jsonl"}`), `groups` lists them with their values, `group_columns` names the columns; it replaces the unchecked `columns` / `value[].score` shape. `top N` lists up to N groups with their values (at most 50), for every group by. A tie at the cut gives the same answer in memory and from disk (it used to differ in order and in number vs text group values); with refresh off the in-memory answer is unchanged from 4.3.1, and it now says `complete: false` and why when files are missing.
  - **Time buckets:** `hour(ts)`, `day(ts)`, `month(ts)`, optionally in a named offset (`hour(ts, "+02:00")`), in group by (one or more columns), where and count distinct, in memory and from disk with the same answers. ISO 8601 values with calendar checks; offsets converted; values without a zone read as UTC; anything else makes the answer incomplete. `time_buckets` in the answer reports the zone and the values converted, without zone, missing or not times. Round 19 replay: the peak-hour question answers in one call, 8/8 in 9 calls. Buckets are in UTC unless the query names a fixed offset; the zone is never taken from the data (a column's offsets are known only after reading every row, and mixed offsets have no single local time). Fixed offsets do not follow daylight saving; zone names are not supported. Answers rename generated columns only where they are structure (`group_columns`, tuple keys, messages), never inside data: a service named `__hour_ts` stays `__hour_ts`, and `hour(ts)` with `hour(ts, "+02:00")` keep their own names (independent review finding, fixed before merge).
  - **Cancellation and progress in the lens server:** the files live in a worker thread, so the server keeps reading requests while a call runs. `notifications/cancelled` stops the running call at its next run of rows or file and sends no answer (tested: a 3 s query stopped, the server answering again in about 150 ms), or drops a call still waiting; `_meta.progressToken` gets `notifications/progress`; `ping` is answered at once. Answers keep the order asked. The worker gets the process's heap limit.
  - **`--query-timeout-seconds` (default 30):** a query on data read from disk stops between runs of rows and answers nothing; reading a pattern's files stops between files.
- **Spellings models wrote in the first round 21 runs (2026-12-28), each refused and followed by raw-row reads:** `hour(ts) = 14` (now the hour of the day, 0-23, in the call's zone; `day()` and `month()` compared with a number are an error that says what to write), `ts like "2026-12-24T14:%"` (a prefix, read as the exact range of text it matches; any other `like` pattern is an error with the alternative), `in (500, 503)` (as `in [...]`), `count where ... group by a, b` and `top N where ... group by a, b`. From disk, a spelling the one-pass grammar could not parse also skipped its normalized form; each is now tried in turn. `tests/query-spellings.test.js` checks every answer against the rows, in memory and from disk.
- **Two more round 21 spellings:** several aggregates in one query (`min(ts), max(ts) [where ...]`, each run and checked as its own query, listed in `values`) and `order by` at the end (by the value: no change, or `asc` turning `top` into `bottom`; otherwise dropped with an `ignored` note). From disk, `count where ... group by service` (one column, the aggregate first) was read as a count whose filter held `group by service` and answered with a tie no group had; it is now the group by it is in memory. The lens server's instructions now lead with the one-call answer (`lens_open` with `path` and `query`).
- **Every group when there are few (round 21, Haiku):** a group-by without `top N` lists every group up to 50 instead of the 10 largest, in the proxy and the lens, in memory and from disk; `top N` keeps its listing. In 6 services x 5 days (30 groups, 10 listed) Haiku asked for each service on its own, up to 23 calls. With two group columns and every group listed, the lens server's answer gives them as a table (`table_by_<first column>`) instead of the list.
- **One tool, and a plain answer line (round 21, Gemini):** `lens_open` takes a `handle` from an earlier call instead of `path`, for another query on the same files without reading them again (no query gives the columns). When the files are named, the lens offers only `lens_open`, and its card, errors and instructions point to it (`jdogo_ctx` still answers if called). An answer that passed, is complete and has no tie also gets a plain line such as `Answer: payments (213), search (71) (exact, checked)`. When the answer is JSON, that line is a second content block, so the first stays the JSON clients parse.
- **Instructions that are enough alone, and a short card for an answered query (round 21, Gemini):** the server's instructions now give `lens_open`'s parameters, the files, their columns and the query grammar, since agy saves each tool's schema as a file and Gemini opened `lens_open`'s in 0.6 of its runs. When `lens_open` answers its query and the answer passed and is complete, the card the server sends drops the sample row, the per-file list and the notes (over half of what the model read before answering); ties, incomplete answers and notes about the data keep the whole card.
- **Answer in the first call (round 21, Gemini opened the files without a query in 13 of 16 runs, to learn the columns):** when `lens_open` names the files, its description also gives their columns, read from each file's first 64 KB (once when every file has the same ones; left out when they cannot be read cheaply or run past 1,500 characters), and says the first call should carry the query.
- **Less for a model to read and work out in the lens (round 21, Gemini spent about twice shell's thinking tokens):** `lens_open`'s `query` parameter carries a one-line grammar, and cards add example queries built from the file's own columns and sample row. Answers the server sends drop `handle` and `version` (the model has them), give plain UTC buckets as one `time_zone`, and tell a tie once (in `groups`, `tied` and `tied_at_cutoff`). `Lens.call` keeps the full answer.
- **Fewer model turns in the lens (round 21 analysis):** when `lens_open`'s description names every file (at most 40), `lens_list` is no longer offered, since models called it first in 50-90% of runs for a list they already had (it still answers if called), and the instructions match. Previews written as a query (`head 5`, `first 5 rows`, `sample`, `schema`, `columns`, `describe`) return rows or the columns instead of a parse error. Lens answers list three row references (`row_refs_total` still counts them all; they were 24% of an answer's text); the proxy keeps 20.
- Arithmetic between columns on a file read from disk (`count where price * qty > total`) returned a parse error since 4.4.1; it now runs the exact in-memory arithmetic over the columns it names, and says why when they do not fit.
- Offline replay of the round 19 log questions (`scripts/replay-round19.js`, against the hub's generated week of logs): 8 of 8 answered, 0 wrong, 9 calls in all, in memory and from disk, against 15.8 calls per question for one-file lens in round 19.
- **Measured against each agent's own tools (round 21, the round 19 week of logs and a held-out twin, 24 runs per set):** cost per correct answer against the CLI's shell tools was −62% and −54% with Claude Haiku, −55% and −43% with Claude Sonnet and −9% and −17% with Gemini (agy; corrected on 1 January 2027 from −4% and −10%, which counted Gemini's thinking tokens twice), every lens answer right (144/144). Codex was not measured (account usage limit). The held-out twin was used while tuning this release, so it is not unseen data. Claude lens runs waited for MCP servers to connect before the first turn. Details: the hub's `scripts/bench/jdogo_4_0_live/results/rounds/round21/README.md`.
- Tests: `tests/lens-union.test.js` (answers against values computed from the generated rows, provenance including blank lines and quoted CSV newlines, mixed files, aliases, limits, changed files).

## 4.4.1 - 2026-12-27

- **Arithmetic between columns is exact, and so is its check.** 4.4.0 computed derived columns (`price * qty`, `errors / requests`) in floating point and checked the answer against those same values, so `sum(price * qty)` over prices 0.1 and 0.2 with quantity 3 returned `0.90000000000000014`, and `count where price * qty > total` counted rows whose total was exactly right, both marked `verified: "passed"`. Now:
  - Derived values are exact fractions of the values as written (a number by its shortest text, so 0.1 is one tenth); `+`, `-`, `*` and `/` are exact, so 0.1 * 3 = 0.3, 1/3 = 2/6 and 10 / 3 * 3 = 10.
  - Comparisons are exact whether the other side is a column or a number: `a / b > c` and `a / b > 0.3333333333333333` always agree.
  - `sum`, `avg`, `min`, `max` and `median` of derived values, alone or in `top|bottom N group by G with sum|avg`, are recounted on the exact fractions when any value is a repeating decimal (the matched rows come from compute's own reading of the filter), so 1/3 + 2/3 is exactly 1. Such answers carry `exact_recount: true`; a value whose decimal repeats is written to 30 places with `value_fraction` (`"1/3"`). A group that ranks above, or ties with, the last group picked in the exact recount makes the answer a mismatch. The recount's row index uses a column name no row has, and it must select as many rows as compute matched.
  - With more than 200 distinct denominators (error rates over many different request counts, for example) an exact sum would grow too large to be fast, so it is taken in fixed point at 40 decimal places (each denominator's share rounded once), shown to 30 places and labelled: `value_rounding`, `value_error_bound` (the largest possible distance from the exact value, `1e-30` in practice), `exact_recount: false` and `arithmetic: "bounded precision ..."`; groups too close to rank at that precision count as tied. Up to 200 distinct denominators the recount is exact. 4,000 distinct denominators take about 0.15 s.
  - Known limitation: `sum(x) group by g` (and other group-by spellings than `top|bottom N group by g with sum|avg(x)`) is not recounted. Over repeating decimals such an answer is `not checked`, never `passed`; write it as `top N group by g with sum(x)` for an exact answer.
  - What `verified: "passed"` means for arithmetic between columns: the value agrees with an independent recount to the precision the answer states. That precision is exact unless the answer carries `value_error_bound` (the fixed-point case above), in which case the value is within that bound. Never `passed` otherwise: a plain floating-point recount that disagrees beyond rounding gives `verified: "mismatch: ..."`; another query shape over repeating decimals, a value with more than 17 significant digits (`rounded_rows`), or a value beyond the number range (`overflow_rows`; the answer is also `complete: false`, with `incomplete_reason`) gives `verified: "not checked: ..."`.
  - Answers carry `arithmetic: "exact ..."`. Found by two external reviews; `tests/arith-exact.test.js` covers prices, tax rates, percentages, thresholds, literals, repeating decimals, groups, ties, long numbers and overflow, and checks 150 random queries against a separate exact implementation. Cost: about 1.5 to 3 times the 4.4.0 time on these queries (measured in the PR).
- **`lens_open` with a `query` that fails is a tool error.** The file still opens and the handle stays usable, but the result now has `isError: true`, a line naming the handle to retry with, and a parseable `Query status: {"opened": true, "handle": ..., "handle_open": true, "query_ok": false, "error": ...}`. Before, an unknown column produced an error inside a successful result, which automated recovery could mistake for an answer.

## 4.4.0 - 2026-12-27

- **Fresh answers in long sessions (experimental, off by default).** `--freshness-info` makes every `jdogo_ctx` answer say which version it used, when the source returned it, how old it is and that it is not live. `--refresh-tools <a,b>` lets the agent ask for `freshness: "latest"`, `"max_age"` (with `max_age_seconds`) or `"snapshot"`; the proxy then repeats the agent's own call to that tool and answers from the new data, labelled `refreshed`, or `refresh_failed` with the reason (`--refresh-timeout-seconds`, default 30). `--refresh-policy <tool=max_age:S,...>` makes the proxy refresh on its own when the data is older than S seconds, before any answer from that tool's handle (describe included), with a per-tool rate limit (`--refresh-rate-limit`, default 6 a minute) and one shared call for concurrent asks. A query that names a `version` is never refreshed and is labelled `historical`. In two long-session benchmarks (Claude Haiku, simulated changing data, six seeds) handles with the policy answered 316/432 questions correctly against 182/432 with raw JSON, at about half the cost per correct answer; one pre-registered goal (stale answers pinned to old versions after compaction) was not met. With Codex (same harness, this release's code, 8 sessions) the policy answered 90/96 correctly against 76/96 with raw JSON, with no errors, but at about the same cost per correct answer ($0.046 vs $0.047; higher in three of four session pairs): Codex re-reads the list tools on its own, so it gains accuracy rather than cost. Not tested with Gemini.
- **Refresh only for tools the operator confirms as read-only.** Every tool in `--refresh-tools` must also be listed in `--refresh-read-only` (the operator's statement that repeating it is safe); the proxy, `init` and `doctor` refuse a configuration where it is not, and a server's `readOnlyHint: true` does not replace it. A confirmed tool is still refreshed only while the server's current tool list offers it and does not mark it `readOnlyHint: false` or `destructiveHint: true`; there is no override. `notifications/tools/list_changed` or a new `initialize` suspends refresh until the server's tool list has been checked again; the calls the proxy may repeat are kept across a reconnect of its one client.
- **Contradictory freshness requests are refused.** A `version` (or `diff` `toVersion`) together with `freshness: "latest"`/`"max_age"` returns `CONFLICTING_FRESHNESS_REQUEST` instead of silently answering current data.
- **No source call for a query that cannot run.** A query or lookup with a parse error or a missing parameter is answered with the error before any refresh. Unknown columns still refresh. An error reply that follows a refresh (or a failed one) starts with a `Freshness:` line naming the version, source and trigger.
- **Refresh events.** Every refresh decision is one metadata-only event (tool, handle, trigger, rule, status, versions, changed, duration, reply size; no rows or argument values), written to `--record` as `"t": "refresh"` and summed in `--insights-json` (`freshness.events`, `freshness.readOnlyGate`), so the counters agree with the versions kept. Replies that arrive after a timeout are logged as `late`.
- **A clock that moves back** no longer keeps future-dated data fresh: such data counts as too old.
- **`init --server <one> --refresh-tools ... --refresh-read-only ... [--refresh-policy] [--refresh-rate-limit]`** writes refresh options for one server, checked before the config is written. **`doctor`** checks them and warns about `--clock-file` (tests and benchmarks only; the proxy warns at start-up too) and about refresh options without `--adaptive`. **`lens`** refuses refresh options and `freshness` requests with an `Unsupported operation` error: file handles are not refreshed in this release.
- **`jdogo_ctx query`: list the rows that match a filter.** `order_id where status = "refunded"`, `select name, cpu_m where cpu_m > 1500`, `all where errors / requests > 0.01` and a bare condition (`status != "Running"`) now return the matching rows. One column comes back as a plain list (`values`); several come back as `columns` plus `rows` of values. Paging: 100 rows by default, at most 200 per call, with `limit N` / `offset N` in the query or the call's `offset`/`limit`; `next_offset` is given when more rows match. Before, every query needed an aggregate, and `lookup` matched only one exact value, so in the long-session benchmark agents asked for the rows behind a condition fetched the whole table instead. The filter is evaluated by `jdogo/compute` itself, and the number of rows found is checked against its own count with the same filter (`verified`). Aggregate queries are unchanged.
- **`jdogo_ctx query`: arithmetic between columns.** `count where errors / requests > 0.01`, `avg(price * qty)`, `count where errors * 100 > requests` and comparisons between two columns (`count where errors > threshold`) now get an exact answer. `jdogo/compute`'s grammar has none of these, and before, they returned a parse error. In the long-session benchmark, an agent asked for an error rate fetched the whole table with `op=snapshot` instead (up to 18 times in a 24-turn session). The proxy computes each expression per row as a derived column, then runs the rewritten query through the normal path, so the independent check still applies. The answer keeps the query as asked and adds `rewritten_expr` and `derived_columns`. A derived value is empty when an operand is missing or not a number, or a divisor is 0. Queries the grammar already parses are unchanged, and so is the `jdogo_ctx` tool description.
- **Delta sync never turns a missing property into `null`.** When a row lost a property between two calls (`{"id": 1, "tag": "x"}` then `{"id": 1}`), the patch sent the change as `tag` with no value, which the encoder writes as `null`, so the model's copy of the row was wrong for every later turn. Missing and `null` are different JSON (in REST PATCH, configuration and Kubernetes they mean different things), and a patch has no way to say "removed". Such a change now gets a full result (a new handle card with `--lazy-threshold`), the same fallback used when too many rows changed; `jdogo_ctx diff` between two such versions says to use `op=snapshot` in place of a lossy patch. Patches are otherwise unchanged, so no client or SDK change is needed. Found by the long-session benchmark's offline replay (against 4.3.1, every mismatch it found was this one case); the new `tests/delta-roundtrip.test.js` checks that a client applying every result ends with exactly the server's rows, property presence included, across 14 edge cases, the 4.3.1 fixture, a restart and 1,920 randomized steps.
- **Listed in the official MCP registry** as `io.github.jdogo-dev/mcp-proxy` (the `lens` server), from this release on. `server.json` is the entry; `package.json` gains the `mcpName` the registry checks; the release workflow publishes the entry with GitHub OIDC after npm.
- **The bundled tokenizer's licence names its copyright holders.** `dist/vendor/js-tiktoken/LICENSE` now includes "Copyright (c) 2022 OpenAI, Shantanu Jain", as the MIT licence requires.
- **`lens`: fewer model round trips.** `lens_open` takes an optional `query` and answers it in the same call (the same exact, checked answer as `jdogo_ctx`); with up to 40 table files its description names them, so the agent does not need `lens_list` first. In the agent benchmark every call is a full model round trip that resends the context (about 12,000 tokens a request on Codex), and a lens question took five requests.
- **Codex: the model finds the tools on a cold start.** Codex 0.160 can give the model its tool list before a starting MCP server's tools are in it; the model then says it has no tools. Measured on `lens` with a question that only asks whether a lens tool is there: found in 14 of 100 cold starts, and in 100 of 100 with `required = true` (about 0.65 s slower to start) (Codex waits for a required server). `init --client codex` now adds `required = true` (with a marker comment) to each server it wraps, unless the table already sets `required`; `unwrap` removes only that line. `doctor` warns about wrapped Codex servers that are not required. A required server that fails to start stops Codex from starting, which the README says.
- **`--version`** (also `-v`, `version`) prints the proxy version and the `jdogo` version it loads, e.g. `@jdogo/mcp-proxy 4.4.0 (jdogo 3.1.1)`. Before, `npx @jdogo/mcp-proxy --version` started the proxy and waited for a server. Only the first argument counts: a `--version` after `--` still goes to the wrapped server.

## 4.3.1 - 2026-12-25

Every spelling of a query that `jdogo/compute` accepts now gets the same answer, group values and check. Works with `jdogo` 3.1.0 or later, as 4.3.0 does.

- **Group-by answers list every group's value and are checked, however the query is written.** Only `[top N] group by <col> with count` got the `groups` list and a `passed` check; `count()`, `count(*)`, `count group by ns` and `count() where ... group by ns` got the winner alone and "not checked: group-by". In the agent benchmark (round 15) Claude Haiku then checked the winner itself, once with a 26,533-token snapshot and 20 calls. The query is now also read in its normalized form, the same one the fallbacks already used, when the written form is not one the group values or the checker read.
- **On large files these spellings stream.** A streamed file answered them with "needs all its rows in memory" (even `count() where ...`); they now take the same one-pass route as the canonical spelling.
- **Plain aggregates written with `count()`** are checked through the normalized form too, when compute gives the same answer for both.

## 4.3.0 - 2026-12-24

Needs `jdogo` 3.1.0 (exact group-by and decimal checks); the dependency is now `^3.1.0`.

Tells you, from your own traffic, whether the proxy helps and what to change. Without `--record` the proxy works exactly as 4.2.0.

- **`--record [path]`: a local usage record, off by default.** One JSON line per tool call (and per `jdogo_ctx` call) in `~/.jdogo/mcp-proxy-record.jsonl`, `$JDOGO_PROXY_RECORD` or the given path: the server's name (`--name`, else taken from the command), tool names, token counts as JSON, as sent and as format-only JDogo would have sent them, routes, results left unchanged because they were not exact, `jdogo_ctx` operation names and check outcomes. No arguments, results, query text, handle ids or command lines; never sent anywhere. The file is 0600 in a 0700 folder, shared safely by several proxies (one append per line), and moved to `<file>.1` past 64 MiB. A write failure stops recording with one message and never affects the session.
- **`report`.** Per server and per tool: calls, rewritten results, tokens before and after, savings, results that were not exact, `jdogo_ctx` answers by outcome (`passed`, `mismatch`, `incomplete`, `not checked`), and for adaptive mode the tokens it sent (handles, deltas, every `jdogo_ctx` call and answer) against format-only JDogo for the same results, judged after 20 calls (`saves`, `costs`, `even` within 5%). Filters: `--since`/`--until` (`24h`, `7d` or a date), `--session <id|last>`, `--server`. Text or `--json`.
- **`doctor`.** Checks Node (18+), the Claude Desktop, Cursor and Codex configs (which servers run through the proxy, version pins, `--session-id` without `--context-dir`, recorded servers sharing a name), `lens --max-memory-mb` against Node's heap limit, `--context-dir` folders and the record; with `--start` it starts each server, checks `initialize` and `tools/list`, and stops it. Then it advises per server from the record, such as "Turn adaptive mode off for sqlite: it cost 18.0% more tokens than format-only JDogo over 864 calls", "Try --adaptive" for servers that return large tables, servers the proxy changes nothing for, and `jdogo_ctx` mismatches (reported as an error). Text or `--json`; exit code 1 on an error.
- **`init --record [path]`** adds `--record` and `--name <server>` to every server it wraps.

`lens` on large files, measured: a reproducible benchmark (`scripts/benchmark-lens-large.js`: generated CSV and JSONL with a fixed seed, the real server over stdio, peak memory of the process, optional DuckDB comparison) found the problems below at 500,000 rows with `--max-memory-mb 200`. With the fixes, 500,000 and 1,000,000 rows answer all eleven benchmark questions correctly, `complete: true` and `verified: "passed"`, below 200 MiB of peak memory. Results are in the pull request and `scripts/benchmark-lens-large.md`.

- **Opening a file no longer parses it whole to find out it does not fit.** A 41 MB CSV opened with `--max-memory-mb 200` peaked at 1,443 MiB (an 87 MB JSONL at 547 MiB) while it was parsed, before being streamed anyway. Whether the rows fit is now judged from the first MiB of the file before it is read, and counts what an in-memory handle really takes at its peak: about five times the estimate of its rows (measured: 100,000 rows estimated at 42 MB peaked at 256 MiB over eleven queries). So a file opens in memory only when its size plus five times that estimate fits in `--max-memory-mb`; a larger one is streamed (every op but `diff`). With the default 512 MB, a CSV shaped like the benchmark's (10 short columns) now streams above about 19 MB, where 4.2 held it in memory up to about 100 MB.
- **Streamed `query` answers group by and count distinct at any size, in one pass.** `count`, `sum`, `avg`, `min`, `max`, `count distinct` and `group by` one column (`count`/`sum`/`avg`, with `top`, `bottom`, `rank`, `having`), each with `where`, read the file once in parts of 10,000 rows instead of holding the named columns for every row, and work past 1,000,000 rows. Each part goes through `jdogo/compute` and its independent recount. A group-by with more than 1,000 groups in one part is added up in one pass instead and says `verified: "not checked: ..."`. A tie where a group-by answer cuts lists the tied groups, as in memory.
- **Sums and averages added in parts are exact, so they are checked.** Part totals are added as exact decimals: the value is the one a single pass gives, and it says `verified: "passed"` instead of `"not checked: summed in N parts"`.
- **`min` and `max` over more than about 125,000 rows no longer fail** with "Maximum call stack size exceeded" (in memory and streamed); they are taken over parts of 50,000 rows.
- **Group-by results are verified at any size.** The recount split the rows once per group and stopped past 500,000 groups × rows, so every group-by over a large table said `"not checked"`. One pass now splits the rows by group and each group is recounted; up to 1,000 groups are all checked.
- **Smaller and faster `lens`.** The tokenizer tables (about 13 MB) load on first use; files over 200,000 characters get an estimated token count on `lens_open` instead of an exact one (a 2 MB CSV took 5 s and about 200 MB more to count); column typing skips the long-number check for short numbers.

`lens` fixes from an external review:

- **A CSV reads like the same data in JSON.** A number too long to keep exactly (such as `9007199254740993`) made its whole CSV column text, so `sum(v)` over `9007199254740993` and `2` failed with "Non-numeric value" where the same JSON gave `"9007199254740995"`. Now only that cell stays text, the column stays numbers, and the sum is added exactly, in memory and streamed. A column of nothing but such numbers sums too.
- **Rows with the wrong number of fields make answers incomplete.** A CSV or TSV row with fewer or more fields than the header was noted when the file opened, but queries still said `complete: true, verified: "passed"`. Every answer over such a file now says `complete: false` and `verified: "incomplete: N rows had a different number of fields than the header ..."`, as a bad JSONL line already did.
- **Group-by winners and decimal checks** (`top group by team with sum(v)` naming the wrong group; a correct `0.001` reported as `mismatch`) are fixed in `jdogo` 3.1.0, which this release requires.

## 4.2.0 - 2026-12-24

Query results never call an incomplete or wrong answer verified, and `lens` opens files bigger than memory. Needs `jdogo` 3.0.3 (exact sums); the dependency is now `^3.0.3`.

- **`complete` on every query result.** `jdogo_ctx` `query` results carry `complete: true|false`. When the input is not the whole source, a check that passed is reported as `verified: "incomplete: <why>"` instead of `"passed"`. That happens for a paged upstream call (`page=1`), for JSONL lines that could not be read on `lens_open`, and for values that are not numbers and were left out of an aggregate. Before, all three said `"passed"`.
- **Long integers kept as text are added exactly.** A `sum` over a column that holds a number kept as text since 4.1.1 (such as `9007199254740993`) adds it exactly with BigInt instead of leaving it out (`added_exactly_from_text`). Other aggregates leave it out and say so.
- **Exact totals.** Sums past 2^53 are exact and come back as a digit string (`"10999999999999989"`), from `jdogo`'s exact `sum`.
- **`lens`: out-of-range numbers stay text.** `1e400` (which reads as Infinity) and `1e-400` (which reads as 0) are kept as written in CSV, JSON and JSONL, like numbers with more than 15 digits, so they cannot turn into a wrong total.
- **Files bigger than `--max-memory-mb` open.** Since 4.1.1 a CSV, TSV or JSONL file that did not fit in memory (on disk or once parsed) was refused. It now opens as a streamed handle: one pass records where each row starts and each column's type, only that index stays in memory (8 bytes a row), and the rows are read from the file when an operation needs them. Rows read this way are the same values as in memory (types, long numbers kept as text, renamed repeated headers). `slice` and `snapshot` read only their rows; `lookup` scans the file; `describe` comes from the index; `query` runs as in memory when the columns it names fit in half of `--max-memory-mb` and the file has at most 1,000,000 rows, and otherwise answers `count`, `sum`, `avg`, `min` and `max` (with `where`) over runs of rows that fit. `diff`, and other queries that do not fit, return an error that names the limit. A JSON array file that does not fit is refused with a hint to save it as JSONL. A file that changes after it is opened is not read with the old index.
- **CSV parsing is faster and lighter.** Fields are sliced from the text instead of built a character at a time: the same rows (checked against the old parser on 600,000 generated inputs), and a 54 MB file now indexes in about 0.7 s and answers a query in under a second.

## 4.1.1 - 2026-12-23

Fixes in `lens`; the proxy itself is unchanged.

- **Numbers stay exact.** A number with more than 15 significant digits (such as the id `9007199254740993`) was rounded on import (to `9007199254740992`) in CSV, JSON and JSONL files. Such values are now kept as text, exactly as written, and the handle card says which columns or how many values.
- **Repeated column names no longer overwrite a column.** Headers `a,a,a_2` became `a,a_2` and lost the second value; a repeated name now gets the first free `<name>_<n>` that is not already a header (`a,a_3,a_2`).
- **No handle that cannot answer.** A file bigger than `--max-memory-mb` returned a handle that was already gone. Such a file is now refused with a message, memory is charged by an estimate of the parsed rows (often several times the file size) rather than the file size, and a handle is returned only after it is confirmed available.

## 4.1.0 - 2026-12-23

Without the `lens` subcommand the proxy works exactly as 4.0.3.

- **`lens`: data files as handles.** `npx @jdogo/mcp-proxy lens --root <folder>` is a read-only MCP server that opens CSV, TSV, JSON and JSONL files as handles (`lens_list`, `lens_open`, `jdogo_ctx`). CSV follows RFC 4180 (quoted fields, doubled quotes, line breaks inside quotes, CRLF, a BOM); a column becomes numbers only when every non-empty cell is a plain number, so codes like `00123` stay text, and empty cells are null. Only files under `--root` open; `..`, outside absolute paths and symlinks that lead out are refused. Limits: `--max-file-mb` (256) and `--max-memory-mb` (512).
- Measured against each agent's own file tools on eight questions (round 14): Claude Code with Haiku 4.5 24/24 at $0.0404 per correct answer against 23/24 at $0.0836; Codex 24/24 at $0.0094 against 24/24 at $0.0124.

## 4.0.3 - 2026-12-23

Fixes for a context folder (`--context-dir`) shared by several proxies. Without `--context-dir` the proxy works exactly as 4.0.2.

- **Handles in use stay on disk.** A handle that was read but not rewritten for the TTL (30 minutes) was deleted by another proxy pruning the folder, so restarting with the same `--session-id` could not recover it. Reads now keep the file alive.
- **`--context-max-mb` is per proxy.** A proxy over its quota evicted any client's handles; it now evicts only its own. Expired handles are still removed for everyone.
- **An existing folder is made private.** A folder that already existed with a looser mode (such as 0755) is narrowed to 0700; handle files were already 0600.

Measured with the agent benchmark on 4.0.2 (round 13): delta sync stays on by default in `--adaptive` (Codex $0.185 per correct answer with it, 9 of 9, against $0.294 and 6 of 9 without; Claude Haiku the same 6 of 9 either way).

## 4.0.2 - 2026-12-22

Without `--adaptive` the proxy works exactly as 4.0.1.

- **The handle's schema line reads every row.** It was built from the first row only, so a column that is null there was shown as always `null`, and a key missing there was left out. On the official SQLite server, `paid_at` is set in 120 of 150 orders and the handle said `paid_at:null`. Now each column gets the types seen in any row: `str?` for a column null or missing in some rows, `num|str` for mixed types, `null` only when it is never set.

## 4.0.1 - 2026-12-22

The first release from this repository. Without `--adaptive` the proxy works exactly as 4.0.0.

- **Group-by results list the group values.** A `group by` query on a handle now returns `groups` (up to 10 leading groups with their exact values, in the asked order) and `total_groups`, next to the answer. Before, it returned only the winning group's name, and in the agent benchmark Codex then fetched the whole 1,500-row table as JSON on every run to check it (about 94,000 tokens per run on one task).
- **Group-by answers are checked.** Each listed value is recounted by the independent checker. When groups × rows is at most 500,000, every group is recounted and the answer reads `verified: "passed"` only if the recounted leaders are exactly the reported ones; on bigger tables it stays `not checked` and says how many groups were recounted. Before, every group-by answer was `not checked`.

## 4.0.0 - 2026-12-22

The first 4.0 release, published under the npm tag `latest`. The code is 4.0.0-rc.2 unchanged; only the version, the README and the `init` fallback spec (`^4.0.0`) differ. Without the new flags the proxy works exactly as 3.2.0. Adaptive mode, `jdogo_ctx`, delta sync, `--context-dir` / `--session-id` / `--context-max-mb` and `init` / `unwrap` are described under 4.0.0-rc.1 and 4.0.0-rc.2 below.

Benchmarked on three local agent CLIs (Codex, Claude Haiku, Gemini), 20 tasks, three repeats per arm: adaptive mode cost 40% to 90% less per correct task than sending the same data as TOON or raw JSON, and tied or beat a JSON version of the same handles and deltas. On Codex and Gemini its only misses were one ambiguously worded task; on Haiku it answered 37 of 40 against 15 to 32 for the other arms.

## 4.0.0-rc.2 - 2026-12-22

A second release candidate, published under the npm tag `next`; `latest` stays 3.2.0. The adaptive engine is the same as rc.1 apart from the `maxRows` schema entry.


- **`init` / `unwrap`**: wrap or restore the stdio servers in a Claude Desktop, Cursor or Codex config. Reads Codex TOML exactly (multi-line arrays, comments, `#` inside strings, quoted table names, literal strings and escapes, CRLF), skips with a reason what it cannot read, checks the edited file before writing, writes it atomically through symlinks with the same permissions, and keeps a backup. The wrapped command pins `@jdogo/mcp-proxy@^<this version>`, never the bare `latest` tag.
- **Fix: `--context-dir` could not reload a handle after a restart** (each process had a new random session). New **`--session-id <id>`**: give the same id to reload persisted handles.
- **Persisted handles are private** (folder 0700, files 0600), written atomically, limited by **`--context-max-mb`** (default 128): the least recently written files go first, never the one just written, and an entry larger than the limit stays in memory only. Temp files of another proxy sharing the folder are no longer deleted (only ones older than 10 minutes).
- `jdogo_ctx` lists the `maxRows` argument of `snapshot`.

## 4.0.0-rc.1 - 2026-12-09

A release candidate, published under the npm tag `next`; `latest` stays 3.2.0. Without the new flags the proxy works exactly as 3.2.0.

- **Adaptive mode** (`--adaptive`, or `--lazy-threshold` / `--lazy-min-rows` / `--delta-sync` on their own): large tabular results become lazy context handles, and repeated calls return `UNCHANGED` or a row patch with earlier versions kept.
- **`jdogo_ctx`**, one virtual tool for exact operations on a handle: query, lookup, slice, diff, describe, snapshot, release. The query language accepts `count distinct(col)`, aggregate-first and `<agg> by <col>` forms, `group by … where … with …`, multi-column `group by`, returns ties as ties (leaders above a `top N` cut-off kept, never marked verified), and skips non-numeric values in numeric aggregates (`skipped_non_numeric`).
- **`--context-dir`** writes handles to disk (reloading them after a restart did not work; fixed in rc.2); **`--insights-json`** and **`--price-per-m`** write a savings summary.
- Row keys prefer `sku` / `id` / `code` / `key` columns over `name`.

## 3.2.0 - 2026-12-08

- **Spec 2.4 rules 3.9 to 3.12 and 5.1** (74 recorded sessions, byte for byte with the Java proxy): rewrites the copy of a block in `structuredContent` with it (3.9); turns a part of a JSON array (a `head` or a page) into a table that says it is a part (3.10); `--end-mark` (3.11) and `--max-result-chars` (3.12), both off by default; and a session note in the `initialize` response (5.1, `--no-session-note`).
- **`--min-chars` now defaults to 2,000** (was 400).
- The readable instruction wording above.

## 3.1.0 - 2026-12-06

- **`@jdogo/mcp-proxy` 3.1.0** (spec 2.4.1): reads blocks that are the `str()` of Python values (rule 3.7) and keeps up to three lines of text before JSON (rule 3.8); both then follow the same exactness and token rules, and `_meta.jdogo` adds `source`. 47 of 47 shared sessions byte for byte with the Java proxy. On five official MCP servers it saves 33.2% of all tool output instead of 15.7% (SQLite 0% to 53.5%, fetch 0% to 28.9%), every rewrite exact.
