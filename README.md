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
```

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
- **Delta sync:** when a tool is called again, the model gets `UNCHANGED` or a patch of added, changed and removed
  rows, and earlier versions stay available to `diff`.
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

`--client` is `claude-desktop`, `cursor` or `codex`; `--file <path>` picks a file directly. `init` saves a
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

Tools: `lens_list` (the table files under the roots), `lens_open {path}` and `jdogo_ctx`. It is read-only and opens
only files under the `--root` folders (no `..`, no absolute paths outside them, no symlinks that lead out).

| Option | Default | What it does |
|---|---|---|
| `--root <folder>` | required | A folder the agent may read from (repeatable) |
| `--max-file-mb <N>` | `256` | Largest file to open |
| `--max-memory-mb <N>` | `512` | Memory for open files; the least recently used close first. A CSV, TSV or JSONL file that does not fit is read from disk (below) |
| `--context-dir <path>` | none | Keep handles on disk; with `--session-id <id>` they survive a restart |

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
| `query` | `count`, `sum`, `avg`, `min`, `max`, `count distinct` and `group by` one column (with `count`, `sum` or `avg`, `top`/`bottom`/`rank`/`having`), each with `where`, run in one pass over the file, 10,000 rows at a time, at any size: each part goes through the same evaluator and its independent recount, and the parts add up exactly. Other queries (`median`, `ratio`, group by several columns) run as in memory when the columns they name fit in half of `--max-memory-mb` and the file has at most 1,000,000 rows, and otherwise return an error naming the limit |
| `diff` | Not available: it needs two versions of every row in memory |

Totals of parts are added as exact decimals, so a streamed `sum` or `avg` is the value one pass gives and is checked
(`verified: "passed"`). A group-by with more than 1,000 groups in a part is added up in one pass instead of group by
group and says `verified: "not checked: ..."`. A JSON file (one array) cannot be read row by row: one bigger than the memory
limit is refused with a hint to save it as JSONL. A streamed handle is not written to `--context-dir`; open the file
again after a restart, or after it changes (a handle whose file changed refuses to read it).

Measured on eight questions over four exported files (44,000 to 171,000 tokens each), 3 repeats per arm, against the
agent's own tools on the same files:

| Agent | Own tools: correct, cost per correct answer | `lens`: correct, cost per correct answer |
|---|---|---|
| Claude Code (Haiku 4.5): Read, Grep, Glob, read-only Bash | 23/24, $0.0836 | 24/24, $0.0404 (−52%) |
| Codex: its own shell | 24/24, $0.0124 | 24/24, $0.0094 (−24%) |

`lens` saves most when the agent would otherwise print a file into the conversation; when it writes a good `awk` or
`python` one-liner, its own shell is about as cheap. Codex 0.160 sometimes does not offer a local MCP server's tools to
the model (7 of 24 first attempts in this test); counting those attempts the Codex gain is 13%. Evidence:
[round 14](https://github.com/jdogo-dev/jdogo/tree/main/scripts/bench/jdogo_4_0_live/results/rounds).

---

## Safety guarantees

- **Strictly cheaper only:** Rewrites a `tools/call` block only when JDogo + its one-line instruction uses fewer tokens than the original payload.
- **100% lossless verification:** Every rewritten block is verified to round-trip back to the exact original values. Non-JSON Python values (`tuple`, `Decimal`, `datetime`, `nan`), duplicate keys, or imprecise decimals pass through untouched.
- **Handles real-world server quirks:** Python `str()` lists/dicts and up to 3 leading text lines before JSON (3.1.0+); truncated array windows (`head`/`tail`/`max_length`) and the `structuredContent` copies Claude Code reads (3.2.0+).
- **Bounded memory & time:** Never parses frames > 8 MiB, skips blocks > 1,000,000 chars, and expires pending call IDs after 10 minutes / 1,024 calls.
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
