# Changelog

Changes to `@jdogo/mcp-proxy`. Until 4.0.0 the proxy lived in [jdogo-js](https://github.com/jdogo-dev/jdogo-js) (`mcp-proxy/`); this repository keeps that history. Releases are tagged `vX.Y.Z` here (earlier tags were `mcp-proxy-vX.Y.Z` in jdogo-js).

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
