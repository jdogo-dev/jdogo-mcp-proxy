<p align="center">
  <a href="https://jdogo.dev/docs/mcp">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://jdogo.dev/assets/readme/agents-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://jdogo.dev/assets/readme/agents-light.svg">
      <img alt="Chat benchmark in coding agents, JDogo against minified JSON: Claude Code -29.0% cost, Codex -18.6% and Antigravity -12.1% input tokens; every format solved every question" src="https://jdogo.dev/assets/readme/agents.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jdogo/mcp-proxy"><img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/badges/npm-mcp.svg" alt="npm"></a>
  <a href="https://nodejs.org"><img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/badges/node-ver.svg" alt="Node 18+"></a>
  <a href="https://github.com/jdogo-dev/jdogo-spec/blob/main/SPEC_2.4.md"><img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/badges/spec-24.svg" alt="MCP Spec 2.4"></a>
  <a href="https://github.com/jdogo-dev/jdogo-mcp-proxy/blob/main/LICENSE"><img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/badges/license.svg" alt="Apache-2.0"></a>
  <a href="https://youtu.be/r4_eN3yPzdk"><img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/badges/youtube.svg" alt="Watch Official Film"></a>
</p>

<p align="center">
  <strong>Cut MCP tool-result tokens in half—without changing a line of code.</strong><br>
  Drop <code>@jdogo/mcp-proxy</code> in front of any MCP server. Large JSON tool results shrink automatically when lossless and cheaper; everything else passes through byte for byte.
</p>

<p align="center">
  <a href="https://jdogo.dev/docs/mcp"><strong>MCP Docs</strong></a> ·
  <a href="https://jdogo.dev/benchmarks">Benchmarks</a> ·
  <a href="https://jdogo.dev/playground">Playground</a>
</p>


<p align="center">
  <a href="https://youtu.be/r4_eN3yPzdk">
    <img src="https://raw.githubusercontent.com/jdogo-dev/jdogo/main/docs/images/readme/launch-film-thumb.jpg" alt="Watch JDogo 3.0 Official Launch Film on YouTube (−53.6% tokens, smaller than Avro, zero code changes)" width="85%">
  </a><br>
  <sub><a href="https://youtu.be/r4_eN3yPzdk">▶ Watch the official JDogo 3.0 launch film on YouTube (1:47)</a></sub>
</p>

---

## Quick start (one command)

<p align="center">
  <img src="https://jdogo.dev/assets/readme/demo-mcp-proxy.gif" alt="Animated demo: @jdogo/mcp-proxy rewriting MCP tool results into JDogo with live savings report" width="100%">
</p>

```bash
npx -y @jdogo/mcp-proxy -- <your MCP server command>
```

Want to measure savings first without rewriting anything?

```bash
npx -y @jdogo/mcp-proxy --dry-run --report -- <your MCP server command>
```

### Client configurations

**Claude Code**
```bash
claude mcp add filesystem -- npx -y @jdogo/mcp-proxy -- npx -y @modelcontextprotocol/server-filesystem /workspace
```

**Cursor** (`.cursor/mcp.json`) / **Claude Desktop** (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@jdogo/mcp-proxy", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)
```toml
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@jdogo/mcp-proxy", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
required = true
```

`required = true` makes Codex wait for the server before the first turn. Without it, Codex 0.160 can hand the model
its tool list before a starting MCP server's tools are in it, and the model answers that it has no tools: in our test
the tools were found in 14 of 100 cold starts without it and in 100 of 100 with it (about 0.65 s slower to start). The cost is that Codex does not
start when the server fails to. `init --client codex` adds the line (marked, so `unwrap` removes it), and `doctor`
warns about wrapped Codex servers without it.

### Agent frameworks (since 4.8.0)

Frameworks that connect to MCP servers over stdio take the proxy as the command, like the clients above. For each
of the frameworks below, [examples/frameworks](examples/frameworks) has an agent over a wrapped server and `lens`,
and tests that run it in CI without a model. The tests check that:
- the tools are listed;
- results reach the model byte for byte as the proxy sent them;
- a `lens` join gives the exact balance;
- timeouts behave as described below;
- closing leaves no processes.

```python
# LangChain / LangGraph (langchain-mcp-adapters)
client = MultiServerMCPClient({"orders": {"transport": "stdio", "command": "npx",
    "args": ["-y", "@jdogo/mcp-proxy", "--", "node", "orders_server.js"]}})
async with client.session("orders") as session:
    tools = await load_mcp_tools(session)
```

| Framework | Tested with | Change from the defaults |
|---|---|---|
| LangChain / LangGraph, Python | `langchain-mcp-adapters` 0.3.2 | Use `client.session(...)`: `get_tools()` starts a new server process for every call |
| LangChain.js / LangGraph.js | `@langchain/mcp-adapters` 2.0.3 | `defaultToolTimeout` (60 s by default); tool names get the server's name in front unless `prefixToolNameWithServerName: false` |
| Vercel AI SDK | `@ai-sdk/mcp` 2.0.122 | None (no default timeout); 4.8.0 exits when the SDK closes it (see the changelog) |
| OpenAI Agents SDK, Python | `openai-agents` 0.30.0 | `client_session_timeout_seconds` (5 s by default). Keep `use_structured_content` off: it gives the model `structuredContent`, which the proxy leaves as it is |
| LlamaIndex | `llama-index-tools-mcp` 0.7.0 | Pass an open `ClientSession` to `McpToolSpec`, and return the results' text: by default the model reads the `CallToolResult`'s Python repr. [`mcp_text.py`](examples/frameworks/llamaindex-python/mcp_text.py) does both |

**Long `lens` joins:** a join over 5 million invoices took up to 100 s on a busy machine, so allow for it in any
timeout. **Clients that start a process per call** (`get_tools()`, `BasicMCPClient`) keep `lens` handles between
calls only with `--context-dir <folder> --session-id <id>`. This covers every kind of `lens` handle: one file,
a pattern, several joined tables (`paths`), and files streamed from disk (pattern and streamed handles unreleased, on main).

---

## Measured savings on official MCP servers

Tested on five official MCP servers with identical tool calls ([full methodology & data](https://github.com/jdogo-dev/jdogo/tree/main/benchmarks/mcp-dogfood)):

| MCP Server | Tokens saved | Notes |
|---|---:|---|
| **Memory** (knowledge graph) | **−58%** | Every graph result is structured JSON |
| **SQLite** (row queries) | **−53%** | Parses Python-style row output (`[{'id': 1, 'paid': True}]`) since 3.1.0 |
| **Filesystem** (directory trees, JSON files) | **−51%** | Rewrites JSON payloads; leaves plain source files untouched |
| **Fetch** (JSON downloads) | **−29%** | Preserves leading header lines, shrinks JSON body since 3.1.0 |
| **Git** (logs, diffs) | **0%** | Plain text—passes through unchanged byte for byte |

Percentages are for the results the proxy rewrote; everything else passed through. Across all 30 calls to the five servers, 3.0.1 saved 15.7%; the SQLite and fetch forms 3.1.0 added take that to about 33%.

---

## Adaptive mode (4.0)

4.0.0 adds an opt-in adaptive mode and the `init` / `unwrap` installer. Without these flags the proxy behaves exactly as 3.2.0.

Measured in three coding agents on real MCP tools that return large tables (20 tasks, three repeats; cost per correct answer, runs 2 and 3):

| Agent (model) | Adaptive mode | Whole table as TOON | Whole table as JSON |
|---|---|---|---|
| Codex (`gpt-6.1-terra`) | $0.037, 38/40 correct | $0.061, 40/40 | $0.068, 38/40 |
| Claude Code (`claude-haiku-4-5`) | $0.052, 37/40 | $0.391, 17/40 | $0.506, 15/40 |
| Antigravity (`gemini-4-hydrogen-medium`) | $0.259, 38/40 | $0.685, 39/40 | $0.966, 37/40 |

On Codex and Gemini every miss of adaptive mode was one ambiguously worded question. Method and all runs: [jdogo.dev/docs/benchmarks](https://jdogo.dev/docs/benchmarks#mcp-proxy-adaptive-mode-in-agent-clis-december-2026).

```bash
npx -y @jdogo/mcp-proxy --adaptive -- <your MCP server command>
```

- **Lazy context handles:** a tabular result of at least 4,000 tokens and 20 rows is kept by the proxy, and the
  model gets a short handle (`ctx_…`) with the schema and a sample instead of the whole table.
- **`jdogo_ctx`:** one virtual tool the model calls to work on a handle, with exact results computed by the proxy:
  `query` (count, `count distinct(col)`, sum, avg, min, max, median, `where`, `group by`, `top N`), `lookup`,
  `slice`, `diff`, `describe`, `snapshot` and `release`. A `group by` answer lists the leading groups with their values (`groups`, `total_groups`) and is recounted by an independent check (4.0.1). Ties in a `group by` are returned as ties; non-numeric
  values are skipped by numeric aggregates and counted in `skipped_non_numeric`.
  A query may also do arithmetic between columns (`count where errors / requests > 0.01`, `avg(price * qty)`) or
  compare two columns (`count where errors > threshold`): the proxy computes each such expression per row as a
  derived column and runs the query over it, so the usual checks still apply. Derived values are exact fractions of the
  values as written, compared exactly with columns and numbers, and sums or averages of repeating decimals (1/3) are
  recounted exactly (since 4.4.1; 4.4.0 used floating point, so `sum(price * qty)` could end in `...00000014` and a
  `price * qty > total` comparison could match rows that are exactly right). An answer that cannot be exact (a value
  with more than 17 significant digits, one beyond the number range, or a query shape that cannot be recounted) is
  `not checked`, never `passed`. With more than 200 distinct denominators a sum is taken at 40 decimal places and
  labelled `value_rounding`, with `value_error_bound` (`passed` then means correct within that bound). `sum(x) group by g` over repeating decimals is `not checked`; write
  `top N group by g with sum(x)` for an exact answer. The answer keeps the query as asked and
  adds `rewritten_expr` and `derived_columns` (each formula, and how many rows have no value because an operand is
  missing or not a number, or a divisor is 0; those rows match no comparison and are left out of aggregates).
  A query without an aggregate lists the matching rows: `order_id where status = "refunded"`, `select name, cpu_m
  where cpu_m > 1500`, `all where errors / requests > 0.01`, or a bare condition. One column comes back as `values`,
  several as `columns` plus `rows`. You get 100 rows by default and at most 200 a call (`limit N`, `offset N`,
  `next_offset`), and the number of rows found is checked against the grammar's own count with the same filter.
- **Delta sync:** when a tool is called again, the model gets `UNCHANGED` or a patch of added, changed and removed
  rows, and earlier versions stay available to `diff`. A change a patch cannot express exactly (a row losing a
  property, or too many rows changed) gets a full result instead.
- **`--context-dir`** keeps handles on disk (folder and files readable only by you; each proxy removes its own oldest
  handles past `--context-max-mb`, and any handle unused for 30 minutes). Handles belong to one session, and each proxy process starts a new one, so to use a handle
  again after a restart, give the same `--session-id` as well. Every client that uses that id can then read those
  handles; give each client its own id.

### Wrap the servers in a client's config: `init` and `unwrap`

```bash
npx -y @jdogo/mcp-proxy init --client codex --dry-run   # show what would change
npx -y @jdogo/mcp-proxy init --client codex             # wrap every stdio server
npx -y @jdogo/mcp-proxy unwrap --client codex           # put the original commands back
```

`--client` is `claude-desktop`, `cursor` or `codex`; `--file <path>` picks a file directly; `--record` also turns on
the usage record for every wrapped server (see `report` and `doctor` below). `init` saves a
timestamped backup next to the file, replaces the file in one step, keeps comments and every other setting, and
skips (saying why) any server it cannot read exactly, such as an inline table. Running it twice changes nothing.
The wrapped command pins this major version (`@jdogo/mcp-proxy@^4…`), so a cached or older 3.x install, which does
not know `--adaptive`, is never picked.

| Option | Default | Description |
|---|---|---|
| `--adaptive` | off | Lazy handles (4,000 tokens, 20 rows) plus delta sync |
| `--lazy-threshold <N>` | `0` (off) | Offload tabular results of at least N JSON tokens to a handle |
| `--lazy-min-rows <N>` | `20` | Fewest rows for a handle |
| `--delta-sync` | off | Delta sync on its own |
| `--context-dir <path>` | none | Keep handles on disk |
| `--session-id <id>` | random per process | Session for handles; repeat it to reload handles after a restart |
| `--context-max-mb <N>` | `128` | Most disk space for handles in `--context-dir` |
| `--insights-json <path>` | none | Write a JSON summary of what the session saved on exit |
| `--price-per-m <N>` | `3.00` | USD per million input tokens for that summary |

## Fresh answers in long sessions (experimental, 4.4)

A handle is a snapshot. In a long session an agent tends to keep querying the handle it already has, even after the
data behind it changed, and answers from old data. These options make the age of every answer visible and let the
proxy, or you, decide when the source is called again. **All of them are off by default**; without them the proxy
answers byte for byte as before (checked by a recorded transcript in the test suite). To turn refresh off again,
remove the options: no reinstall, nothing else changes.

```bash
npx -y @jdogo/mcp-proxy --adaptive \
  --refresh-tools pods_list,events_list \
  --refresh-read-only pods_list,events_list \
  --refresh-policy pods_list=max_age:30 \
  -- <your MCP server command>
```

- **`--freshness-info`:** every `jdogo_ctx` answer says which version it used, when the source returned that data,
  how old it is, and that it is not live (`"freshness": {"status": "unverified", "observed_at": ..., "age_seconds": ...}`,
  or a first `Freshness:` line for text answers). The handle card says it is a snapshot.
- **`--refresh-tools <a,b>`** (implies `--freshness-info`): tools the proxy may call **again, with the agent's own
  arguments**. The agent can then pass `freshness: "latest"` (call the source now), `"max_age"` with
  `max_age_seconds` (only if the data is older), or `"snapshot"` (never). The answer says `refreshed`, or
  `refresh_failed` with the reason (error reply, timeout after `--refresh-timeout-seconds`, default 30, rate limit,
  tool not allowed); it is never labelled current when it is not.
- **`--refresh-policy <tool=max_age:S,...>`:** the proxy refreshes on its own before answering from such a tool's
  handle when the last source observation is older than S seconds, whatever the agent asked (`describe` too, so new
  columns are seen). At most `--refresh-rate-limit` refreshes per tool per minute (default 6); asks for the same
  source while a refresh is on its way share it.
- **Historical questions stay historical.** A query that names a `version` (or a `diff` with `toVersion`) is never
  refreshed and is labelled `historical`. Asking for a version **and** `freshness: "latest"` is a contradiction and
  gets the error `CONFLICTING_FRESHNESS_REQUEST`, so the agent chooses.
- **No call for a query that cannot work.** A query with a parse error or a missing parameter is answered with the
  error before any refresh; the source is not contacted. An unknown column still refreshes (new data may add it).
  An error reply after a refresh starts with a `Freshness:` line that says so.

**Which tools may be refreshed.** A refresh repeats a call the agent made, without asking the agent, so it needs two
things from you: `--refresh-tools <a,b>` gives permission to refresh those tools, and `--refresh-read-only <a,b>` is
your statement that repeating each of them is safe because it only reads data. Every tool in `--refresh-tools` must
also be in `--refresh-read-only`; the proxy, `init` and `doctor` refuse a configuration where it is not. A server that
marks a tool `readOnlyHint: true` does not replace your confirmation. The proxy also checks the server's own tool
list: a listed tool is refreshed only while the server offers it and does not declare it as writing
(`readOnlyHint: false`) or destructive (`destructiveHint: true`); there is no option to override that. Server
annotations can take permission away, never grant it. When the server says its tools changed (`notifications/tools/list_changed`) or a new session
starts (the client reconnected; some CLIs reconnect every turn), refresh waits until the server's tool list has been
checked again. The calls the proxy may repeat are kept across such a reconnect: a stdio proxy has only one client.
Refresh never crosses clients: a proxy repeats only calls its own client made, through its own server connection
(and so with that server's credentials). Clients that share handles through `--context-dir` and `--session-id` still
refresh separately; one client's call is never repeated for another.

**Paged and windowed results.** A refresh sends exactly the original arguments again, so it refreshes exactly what
that call returned:
- a **page** (`limit`/`offset`, `page`, `per_page`, `first`/`last`, `top`, `max_results`): the same page again. When
  rows are added or removed, other rows can move into or out of that page. Such a handle and every answer from it are
  marked `partial` (with `paging_args`), and it is never a copy of the whole dataset;
- a **cursor** continuation: the same cursor again. The proxy does not follow cursors itself; if the server no longer
  accepts the cursor, the answer is `refresh_failed`;
- a **time window**: an absolute window (`since: "2026-12-01T00:00Z"`) gives the same window with any late data; a
  relative one (`last: "1h"`) moves with the clock, so the refreshed rows cover a later period;
- the **whole table** (no paging arguments): the whole table again.
To keep a whole dataset fresh, list a tool call that returns all of it.

**What the operator sees.** Each refresh decision is one event, metadata only (no rows, no argument values, no
response text): tool, handle, trigger (`agent`, `policy`, `schema`), the policy rule, `status` (`success`, `failed`,
`timeout`, `late`, `joined`, `rate_limited`, `rejected`, `invalid_query`), previous and new version, whether the data
changed, duration and reply size. Events go to the `--record` file (`"t": "refresh"`) and are summed in
`--insights-json`, so the counters always agree with the versions the proxy kept. Example:

```json
{"t":"refresh","event":"refresh","tool":"pods_list","trigger":"policy","rule":"max_age:30s","status":"success","previousVersion":12,"newVersion":13,"changed":true,"durationMs":84,"replyChars":20481,"waiters":1}
```

`init --server <one server> --refresh-tools ... --refresh-read-only ... [--refresh-policy ...]` writes these
options for one server; `doctor` checks them. `lens` file handles are not refreshed in 4.4: `lens` refuses these
options, and `freshness: "latest"` on a lens handle is an `Unsupported operation` error (open the file again).

**Measured, with limits.** In two long-session benchmarks (Claude Haiku, 24 turns each, simulated Kubernetes, orders
and service-statistics data that change every turn, compaction at turn 16; three seeds each), handles with the
refresh policy answered 316 of 432 questions correctly against 182 of 432 with raw JSON, at about half the cost per
correct answer. That is one model on simulated workloads, not a production measurement. One pre-registered goal was
not met: after compaction, answers pinned to an old version stayed stale more often than the target. Reports:
[L2d](https://github.com/jdogo-dev/jdogo/blob/bench/long-session/scripts/bench/long_session/results/l2/L2D_REPORT.md),
[L2e](https://github.com/jdogo-dev/jdogo/blob/bench/long-session/scripts/bench/long_session/results/l2/L2E_REPORT.md).

With Codex (`gpt-6.1-terra`, the same harness on this release's code, k8s and orders, two seeds, 8 sessions), the
policy answered 90 of 96 questions correctly against 76 of 96 with raw JSON, with no errors and 30 refreshes all
checked correct. Cost per correct answer was about the same ($0.046 vs $0.047), not lower. It was higher in three of
the four session pairs and 42% lower in the fourth. Codex had no stale answers with raw JSON, because it calls the
list tools again on its own. When it relied on the handle instead (one list call, then the proxy refreshed), it was
much cheaper; when it both called the list tool again every turn and queried the handle, it paid for both. With such
agents, expect better answers rather than lower cost. Two seeds cannot separate a 5–15% cost difference from the
run-to-run variation (the same session cost $0.63 in one run and $0.95 in another). The refresh policy has not been
tested with Gemini.
[Report](https://github.com/jdogo-dev/jdogo/blob/bench/long-session/scripts/bench/long_session/results/l2/RC44_CODEX_REPORT.md).
`--clock-file` (data ages read from a file) exists for those benchmarks and tests only; the proxy warns when it is set.

## Data files as handles: `lens` (4.1)

`lens` is an MCP server of its own, for CSV, TSV, JSON and JSONL files on disk. Instead of reading a file into the
conversation, the agent opens it as a handle (columns with their types, the row count and one sample row, about 150
tokens) and asks exact questions with `jdogo_ctx` (filter, count, sum, group by, top rows).

```bash
npx @jdogo/mcp-proxy lens --root ./exports
```

```json
{ "mcpServers": { "files": { "command": "npx", "args": ["-y", "@jdogo/mcp-proxy", "lens", "--root", "/path/to/exports"] } } }
```

Tools: `lens_list` (the table files under the roots), `lens_open {path, query?}` and `jdogo_ctx`. With up to 40 table
files, `lens_open`'s description names them, so the agent can open one without calling `lens_list`. Pass `query` to
open and answer in one call; the handle stays open for more `jdogo_ctx` calls. It is read-only and opens only files
under the `--root` folders (no `..`, no absolute paths outside them, no symlinks that lead out).

**Many files as one table (since 4.5.0).** `path` can be a pattern: `lens_open {path: "app/*.jsonl"}` opens
every matching file (`*`, `**` for any folders, `?`, `[abc]`) as one handle, so a question over a week of daily logs
is one query instead of an open and a query per file. Every row gets `_file` (its file) and `_line` (its line there,
or its position in a JSON array); if a file already has those columns they become `_source_file` and `_source_line`.
The card lists the files with their row counts, and says which columns are missing from some files (null there) and
which have different types across files. A file that cannot be read, or has lines that could not be read, makes every
answer `incomplete: ...` instead of `passed`. Files are read once, in path order; two names for one file count once.
If a file changes after `lens_open`, `jdogo_ctx` refuses to answer from the old rows and asks to open the pattern
again (same files: same handle, new version). A path that names an existing file opens that file even if its name
holds pattern characters (`order[1].csv`). Discovery searches only folders the pattern can reach; a folder that could
hold a match but cannot be listed, or lies more than 16 folders deep, makes every answer `incomplete`, and a search
that looks at more than 100,000 folder entries is refused. Limits: at most `--max-files` (200) distinct files (links
to one file count once), each within `--max-file-mb`. When the files do not fit in `--max-memory-mb` they are read
from disk like one large file: one index per file (row offsets and lines, 12 bytes a row) within one memory budget,
the same answers as in memory, every op but `diff`. JSON files cannot be read row by row, so such a pattern must not
include one. A query on data read from disk stops after `--query-timeout-seconds` (30) with no answer; reading a
pattern's files stops between files at the same limit.

Time buckets: `hour(ts)`, `day(ts)` and `month(ts)` work wherever a column does (`top 1 group by hour(ts) with count
where service = "payments"`, `count where day(ts) = "2026-12-23"`, `group by service, day(ts)`), in memory and from
disk. Values are ISO 8601 text (`2026-12-23`, `2026-12-23T16:05:09.123Z`, `2026-12-23 16:05+02:00`); a value with an
offset is converted, one without is read as UTC, and buckets are in UTC unless the call names an offset
(`hour(ts, "+02:00")`). The zone is never guessed from the data. A named offset is fixed: it does not follow
daylight saving (`"+01:00"` is +01:00 in summer too), and zone names such as `Europe/Berlin` are not supported. Labels sort as text: `2026-12-23T16:00Z`, `2026-12-23`, `2026-12`. A value that is not such a
time (a number included: seconds and milliseconds cannot be told apart) has no bucket and makes the answer
`incomplete`; the answer's `time_buckets` says how many values were converted, had no zone, were missing or were not
times. `hour(ts)` compared with a number is the hour of the day, 0-23, in the call's zone (`count where hour(ts) = 14`,
`hour(ts) in (9, 10)`); `day(ts)` and `month(ts)` compare with text (`day(ts) = "2026-12-23"`).

Other spellings the lens accepts: `ts like "2026-12-24T14:%"` (a prefix ending in `%`, read as the range of text it
matches; other `like` patterns are an error that says what to write), `status in (500, 503)` as well as
`in [500, 503]`, and the aggregate or `where` before `group by` with several columns (`count where status >= 500 group
by service, _file`, `top 5 where status >= 500 group by service, day(ts)`), several aggregates in one query
(`min(ts), max(ts) where service = "payments"`: each value is checked on its own and listed in `values`), and
`order by` at the end (by the value it changes nothing, `asc` turns `top` into `bottom`; any other `order by` is
dropped and the answer says so in `ignored`).

**Tables joined in one query (since 4.6.0).** `paths` opens two to eight named tables, each a file or a
pattern, as one handle: `lens_open {paths: {"invoices": "erp/invoices/*.csv", "payments": "bank/payments.jsonl"}}`.
A query names the join in a `from` clause: `sum(payments.amount) from invoices left join payments on
payments.invoice_id = invoices.id where ...` (inner and left equi-joins, one or more `=` keys, several joins in a row,
columns as `table.column`). For reconciliation:

| Query | Answers |
|---|---|
| `sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id` | The outstanding balance: `totals(payments)` is one row per invoice with the payments summed and `_rows` (0 when none), so nothing is counted twice; with `group by invoices.customer_id`, per customer |
| `count from invoices left join totals(payments) on ... where payments._rows = 0` | Unpaid invoices |
| `unmatched payments vs invoices on payments.invoice_id = invoices.id` | Payments with no invoice: count, exact totals and up to 20 rows with file and line |
| `duplicates customers on customer_id` | Keys that occur more than once, with their source rows |

Every join answer has a `join` block: rows on each side, matched and unmatched both ways, duplicate keys (and how many
of them joined), null keys (never matched, as in SQL) and key types that differ (`"007"` never matches `7`). The join
is recounted key by key. A sum over a table whose rows repeat in the join (an invoice matched by two payments) is
`not checked: fan-out`, never `passed`, and says to join `totals(...)` instead; other money over a join is `passed`
only after a per-key check recomputes it from the source rows as exact decimals. `--max-memory-mb` refuses a join
that would not fit, with the memory it needs. In CI, 2,200 answers over 200 random seeds agree with DuckDB.

**Big tables (since 4.7.0).** Tables opened with `paths` are held by column (numbers in typed arrays, repeated text as
dictionary codes, mostly distinct text as UTF-8), about 44 bytes a row instead of 190, and join keys are hashed from
those columns instead of kept as strings. A join of more than 65,536 rows is aggregated 65,536 rows at a time, reading
only the columns the query names; its answer says `"streamed": "the N joined rows aggregated in K parts"` and gives
the same values, checks and `row_refs` as over whole rows. 1M invoices with 1.5M payments answer the reconciliation
questions with `--max-memory-mb 512`, and 5M invoices with 7.5M payments (419 MiB of CSV) with `--max-memory-mb 1024`
(4.6 needed 1,536 for 1M). Tables that do not fit the columns within `--max-memory-mb` are refused at open:
joins are not read from disk. Timings: [scripts/benchmark-lens-join.md](scripts/benchmark-lens-join.md).

The lens server keeps reading requests while a call runs: it answers `ping` at once, and a client's
`notifications/cancelled` stops the running call at its next run of rows or file (with no answer, as MCP asks) or
drops a call still waiting its turn. A call sent with `_meta.progressToken` gets `notifications/progress` (rows or
files read so far). Calls run one at a time and are answered in the order sent. Not interruptible: parsing one file
into memory, and a query over rows already in memory (both bounded by `--max-memory-mb`).

| Option | Default | What it does |
|---|---|---|
| `--root <folder>` | required | A folder the agent may read from (repeatable) |
| `--max-file-mb <N>` | `256` | Largest file to open |
| `--max-memory-mb <N>` | `512` | Memory for open files; the least recently used close first. A CSV, TSV or JSONL file that does not fit is read from disk (below) |
| `--max-files <N>` | `200` | Most files one pattern may open as one table (since 4.5.0) |
| `--query-timeout-seconds <N>` | `30` | Longest a query on data read from disk may run, and the reading of a pattern's files; past it nothing is answered (since 4.5.0) |
| `--context-dir <path>` | none | Keep handles on disk; with `--session-id <id>` they survive a restart and can be used by another lens process of the session: one-file handles with their rows, joined (`paths`) handles as a record of their tables and files that is opened again (since 4.8.0); pattern and streamed handles the same way (unreleased). A record holds no rows, and is refused if a file changed |

**Files bigger than `--max-memory-mb` (since 4.2).** A CSV, TSV or JSONL file that does not fit in memory (on disk,
or once parsed: its size plus five times the estimate of its rows, which is what an in-memory handle peaks at, judged
from its first MiB before the file is read whole) is opened as a streamed handle: one pass over the file records where each row starts
and the type of each column, and only that index stays in memory (8 bytes a row). The handle card says `streamed`.
Every row reads back exactly as an in-memory handle has it: the same column types, long numbers kept as text, repeated
headers renamed.

| `jdogo_ctx` op | On a streamed handle |
|---|---|
| `slice`, `snapshot` | Reads only the rows asked for |
| `lookup` | One pass over the file, a run of rows at a time |
| `describe` | From the index, no pass |
| `query` | `count`, `sum`, `avg`, `min`, `max`, `count distinct` and `group by` one or more columns (with `count`, `sum` or `avg`, `top`/`bottom`/`rank`/`having`), each with `where`, run in one pass over the file, 10,000 rows at a time, at any size: each part goes through the same evaluator and its independent recount, and the parts add up exactly. Other queries (`median`, `ratio`) run as in memory when the columns they name fit in half of `--max-memory-mb` and the file has at most 1,000,000 rows, and otherwise return an error naming the limit |
| `diff` | Not available: it needs two versions of every row in memory |

Totals of parts are added as exact decimals, so a streamed `sum` or `avg` is the value one pass gives and is checked
(`verified: "passed"`). A group-by with more than 1,000 groups in a part is added up in one pass instead of group by
group and says `verified: "not checked: ..."`. A JSON file (one array) cannot be read row by row: one bigger than the memory
limit is refused with a hint to save it as JSONL. With `--context-dir` and `--session-id`, a streamed handle is kept
as a record with no rows (the file's path, size and time), and another lens process of the session indexes the file
again under the same handle (unreleased). A handle whose file changed refuses to read it: open the file again.

Measured on eight questions over four exported files (44,000 to 171,000 tokens each), 3 repeats per arm, against the
agent's own tools on the same files:

| Agent | Own tools: correct, cost per correct answer | `lens`: correct, cost per correct answer |
|---|---|---|
| Claude Code (Haiku 4.5): Read, Grep, Glob, read-only Bash | 23/24, $0.0836 | 24/24, $0.0404 (−52%) |
| Codex: its own shell | 24/24, $0.0124 | 24/24, $0.0094 (−24%) |

`lens` saves most when the agent would otherwise print a file into the conversation; when it writes a good `awk` or
`python` one-liner, its own shell is about as cheap. Codex 0.160 sometimes does not offer a local MCP server's tools to
the model (7 of 24 first attempts in this test); counting those attempts the Codex gain is 13%. With 4.3.1 (rounds
17 and 18, costs including those attempts): Claude Code −43%, Codex +2%. The Codex attempts without tools are what
`required = true` fixes (above). Evidence:
[rounds 14, 17 and 18](https://github.com/jdogo-dev/jdogo/tree/main/scripts/bench/jdogo_4_0_live/results/rounds).

Joins and reconciliation (round 22, 4.6.0 build): customers, invoices in 12 monthly files and payments, with
planted orphans, duplicate customers and fan-out traps, 8 questions, 3 repeats, answers from DuckDB, on a test set no
run had seen:

| Agent | Own tools: correct, cost per correct answer | `lens`: correct, cost per correct answer | Calls per question, own tools / `lens` |
|---|---|---|---|
| Claude Code (Haiku 4.5) | 22/24, $0.1283 | 24/24, $0.0462 (−64%) | 12.6 / 2.2 |
| Claude Code (Sonnet 5) | 24/24, $0.2274 | 24/24, $0.1064 (−53%) | 6.8 / 1.2 |
| Gemini (agy) | 24/24, $0.0398 | 24/24, $0.0335 (−16%) | 4.2 / 1.9 |

No wrong answer was marked `passed`. The build was fixed on three earlier test sets, where Gemini was 5% dearer with
the lens before the changes. Gemini costs count its thinking tokens once; the figures first published counted them
twice (−6% here, +14% on the first set), corrected on 1 January 2027. Evidence:
[round 22](https://github.com/jdogo-dev/jdogo/tree/main/scripts/bench/jdogo_4_0_live/results/rounds/round22).

## Does it help you? `report` and `doctor` (4.3)

Whether the proxy pays off depends on the servers. Format-only JDogo is never more expensive (it rewrites a result
only when that is cheaper), but adaptive mode can be: on tools that return whole tables it saves a lot, while on
SQL-style servers, which already return just the rows asked for, the handle plus the model's `jdogo_ctx` questions
cost about 20% more in our SQLite runs. `report` and `doctor` tell you which case you are in, from your own traffic.

**1. Record.** Recording is off by default. Turn it on per server with `--record`, or for every server at once:

```bash
npx -y @jdogo/mcp-proxy init --client codex --record   # adds --record and --name <server> to each wrapped server
npx -y @jdogo/mcp-proxy --adaptive --record --name sqlite -- uvx mcp-server-sqlite --db-path shop.db
```

The record is one JSON line per tool call in `~/.jdogo/mcp-proxy-record.jsonl` (or `--record <path>`, or
`$JDOGO_PROXY_RECORD`), a private file (0600, folder 0700) that several proxies can share. It holds the server's
`--name`, tool names, token counts, the route each result took, `jdogo_ctx` operation names and check outcomes, and
how the proxy was set up. It never holds arguments, results, query text, handle ids or the server command, and it is
never sent anywhere. Past 64 MiB the file is moved to `<file>.1` and a new one is started.

**2. Report.** `report` adds the record up per server and per tool:

```bash
npx -y @jdogo/mcp-proxy report --since 7d            # or --session last, --server sqlite, --json
```

```text
Server sqlite: adaptive on, 4 sessions, proxy 4.3.0
  Tool        Calls  Rewritten  JSON tokens  Sent tokens  Saved  Not exact  jdogo_ctx
  read_query    240    230/236    1,212,000       71,000  94.1%          0        612
  list_tables    12      0/0              0            0   0.0%          0          0
  Total         252    230/236    1,212,000       71,000  94.1%          0        612
  jdogo_ctx answers: 548 passed, 0 mismatch, 6 incomplete, 41 not checked, 17 without a check
  With jdogo_ctx calls and answers counted (611,300 tokens): 682,300 tokens sent for 1,212,000 as JSON (43.7% saved)
  Adaptive: 230 handles, 0 deltas, 612 jdogo_ctx calls (2.7 per handle)
    682,300 tokens with adaptive mode against 578,000 with format-only JDogo (+18.0%) over 864 calls: adaptive mode cost more
```

(Numbers for illustration.) *Rewritten* counts the JSON results JDogo made smaller out of those the proxy measured
(text of at least `--min-chars`); every rewritten result reads back to exactly the original values. *Not exact* counts
the JSON results left unchanged because they would not have. The `jdogo_ctx` outcomes are those of each answer's
independent check: `passed`, `mismatch` (the recount disagreed), `incomplete` (the input was a page or had unreadable
rows), `not checked`.

The adaptive line compares what adaptive mode sent (handles, deltas, and every `jdogo_ctx` call and answer) with what
format-only JDogo would have sent for the same results. It is judged after 20 calls and 10,000 tokens; within ±5% it
counts as even. What the proxy cannot see is the model's side: each `jdogo_ctx` question is also a model turn that
re-reads the conversation, so the real cost of adaptive mode is somewhat higher than this line shows.

**3. Doctor.** `doctor` checks the setup and turns the report into advice:

```bash
npx -y @jdogo/mcp-proxy doctor                  # every Claude Desktop, Cursor and Codex config it finds
npx -y @jdogo/mcp-proxy doctor --client codex --start   # also start each server and list its tools
```

```text
Advice from recorded traffic
  warn   Turn adaptive mode off for sqlite: it cost 18.0% more tokens than format-only JDogo over 864 calls (230 handles, 612 jdogo_ctx calls).
         -> Remove --adaptive from sqlite's proxy options (or raise --lazy-threshold so only bigger tables become handles).
  info   Try --adaptive for memory: 31 results were tables of at least 4,000 tokens (largest 22,410). ...
  info   The proxy changed nothing on git over 88 calls: its results are plain text or shorter than --min-chars (2,000 characters).
```

| Check | What it looks at |
|---|---|
| Node | 18 or newer (18 warns: past its end of life) |
| Configs | Which stdio servers run through the proxy; a missing or older-major version pin (`@jdogo/mcp-proxy@^4…`); `--session-id` without `--context-dir`; recorded servers that share a name |
| Memory | `lens --max-memory-mb` against Node's heap limit and the machine's memory |
| Context folders | `--context-dir` exists, is a folder and is private |
| Servers (`--start`) | Each server starts, answers `initialize` and `tools/list` (time, name, tool count), and is stopped again; `doctor --start -- <command>` checks one command |
| Record | Present, private, how recent; then the advice: adaptive on or off per server, servers the proxy does nothing for, `jdogo_ctx` mismatches (an error: please report them), incomplete answers, results over `--max-block-chars`, late or dropped calls, dry runs |

`doctor` reads local files only and starts servers only with `--start`; environment values from a config are never
printed. Both commands take `--json`. `doctor` exits with 1 when a check finds an error.

---

## Safety guarantees

- **Strictly cheaper only:** Rewrites a `tools/call` block only when JDogo + its one-line instruction uses fewer tokens than the original payload.
- **100% lossless verification:** Every rewritten block is verified to round-trip back to the exact original values. Non-JSON Python values (`tuple`, `Decimal`, `datetime`, `nan`), duplicate keys, or imprecise decimals pass through untouched.
- **Handles real-world server quirks:** Python `str()` lists/dicts and up to 3 leading text lines before JSON (3.1.0+); truncated array windows (`head`/`tail`/`max_length`) and the `structuredContent` copies Claude Code reads (3.2.0+).
- **Bounded memory & time:** Never parses frames > 8 MiB, skips blocks > 1,000,000 chars, and expires pending call IDs after 10 minutes / 1,024 calls.
- **Refresh only when you allow it (4.4, off by default):** the proxy calls a source again only for tools you list and confirm as read-only, only when the server's tool list does not mark them as writing or destructive, never for a question about a past version, at most `--refresh-rate-limit` times a minute per tool, and never for a query that cannot run. Every refresh decision is logged as metadata only.
- **Spec 2.4 conformance:** Verified byte-for-byte against the Java proxy (`jdogo-cli mcp proxy`) on 74 recorded sessions.

---

## CLI options

| Option | Default | Description |
|---|---|---|
| `--dry-run` | off | Measure and report savings without modifying any messages |
| `--report` | off | Print per-tool token savings to `stderr` when the session ends |
| `--min-chars <N>` | `2000` | Minimum text length to consider for rewriting |
| `--exclude <a,b>` | none | Comma-separated tool names to never rewrite |
| `--encoding <name>` | `o200k_base` | Tokenizer for savings decisions (`o200k_base` or `cl100k_base`) |
| `--max-result-chars <N>` | `0` (unlimited) | Cap rewritten table length (use `45000` for Claude Code's ~50k limit) |
| `--end-mark` | off | Append `(end of the table: N rows)` after each table |
| `--no-session-note` | off | Skip adding the one-line JDogo note to server `instructions` |
| `--max-frame-bytes <N>` | `8388608` | Pass larger JSON-RPC frames through unparsed |
| `--max-block-chars <N>` | `1000000` | Skip rewriting larger text blocks |
| `--record [path]` | off | Append one line per tool call to a local usage record for `report` and `doctor` (counts only, no payloads; default `~/.jdogo/mcp-proxy-record.jsonl`) |
| `--name <label>` | from the command | The server's name in the record |
| `--adaptive` | off | Lazy context handles, `jdogo_ctx` and delta sync (4.0) |
| `--freshness-info` | off | Experimental: answers say which snapshot they use and how old it is |
| `--refresh-tools <a,b>` | none | Experimental: read-only tools the proxy may call again with the agent's own arguments |
| `--refresh-read-only <a,b>` | none | Your confirmation that each refreshed tool only reads data; required for every tool in `--refresh-tools` |
| `--refresh-policy <t=max_age:S,...>` | none | Experimental: refresh these tools before answering when their data is older than S seconds |
| `--refresh-rate-limit <N>` | `6` | Most refreshes per tool per minute |
| `--refresh-timeout-seconds <N>` | `30` | After this, answer from the retained snapshot (`refresh_failed`) |
| `--clock-file <path>` | none | Tests and benchmarks only: read data ages from a file |

---

<details>
<summary><strong>Development & testing</strong></summary>

```bash
npm ci && npm run build && npm test
```

Check byte-for-byte parity with the Java proxy:
```bash
JDOGO_JAVA_CLI=path/to/jdogo-cli-3.0.1.jar npm test
```

</details>

## License

[Apache-2.0](https://github.com/jdogo-dev/jdogo-mcp-proxy/blob/main/LICENSE)

The package bundles the tokenizer of [js-tiktoken](https://github.com/dqbd/tiktoken) 1.0.21 (MIT, Copyright (c) 2022
OpenAI, Shantanu Jain) in `dist/vendor/js-tiktoken`, with its licence.
