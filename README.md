# @jdogo/mcp-proxy

Put [JDogo](https://jdogo.dev) in front of any MCP server. Large JSON tool results become compact JDogo, but only when that is lossless and costs fewer tokens; everything else passes through byte for byte.

```bash
npx @jdogo/mcp-proxy -- <server command> [args...]
```

For example, in an MCP client's configuration, wrap the command that starts the server:

```json
{ "command": "npx", "args": ["-y", "@jdogo/mcp-proxy", "--", "npx", "-y", "@modelcontextprotocol/server-everything"] }
```

## What it changes, and what it never changes

- A `tools/call` result's text block that holds a JSON object or array of at least 2,000 characters is rewritten as an instruction line and a JDogo document, when that has fewer o200k tokens. The block gains `_meta.jdogo` with the token counts.
- Since 3.1.0 it also reads what many servers send instead of plain JSON: the `str()` of Python values (`[{'id': 1, 'paid': True}]`, as the SQLite server sends), and up to three lines of text before the JSON (`Contents of https://...:`, as the fetch server sends; the lines are kept as they are). `_meta.jdogo.source` says `python` or `lines`.
- When the server also sends that text as a string in `structuredContent` (the filesystem server does), the copy is rewritten too. Claude Code shows the model only that copy, so without this the model still read the raw JSON.
- When the session opens, it adds a short note to the server's `instructions`: results may arrive as JDogo tables, a table holds every value of the original, so there is no reason to fetch it again. In the agent benchmark, Codex read the same file up to three times without it.
- Every other byte stays as the server sent it: errors, other messages, other blocks, number spellings, escapes.
- It never rewrites: a whole JSON value with text after it, Python values JSON cannot hold exactly (tuples, `Decimal`, `datetime`, `nan`), decimals no double holds exactly, keys JavaScript would reorder, duplicate keys, or results from tools you exclude.
- It never parses a message larger than 8 MiB, and it forgets calls after 10 minutes or 1,024 waiting calls.
- Parts of an array: a server that cuts its output by lines or characters (the filesystem server's `head` and `tail`, the fetch server's `max_length` and `start_index`) sends some whole rows with a cut row before and after. The whole rows are rewritten as a table whose instruction says it is one part of a larger result; the cut rows and any notice from the server stay as they came. `_meta.jdogo.source` says `part`. A next `start_index` still counts characters of the original JSON, as the server's own notice says.
- A whole result's instruction says so: "all 200 rows (the complete result; nothing was left out)". Without that line, models in the agent benchmark took the table for a cut-off page and fetched again.

The rules are spec 2.4 ([SPEC_2.4.md](https://github.com/jdogo-dev/jdogo-spec)). This package and the Java proxy (`java -jar jdogo-cli.jar mcp proxy`) pass the same 74 recorded sessions byte for byte.

## Options

| Option | Default | |
|---|---|---|
| `--min-chars <N>` | 2000 | Smallest JSON text to consider |
| `--exclude <a,b>` | | Tool names never rewritten |
| `--encoding <o200k_base\|cl100k_base>` | o200k_base | Tokenizer for the savings decision |
| `--report` | | Print the savings per tool to stderr when the session ends |
| `--dry-run` | | Measure and report, but forward everything unchanged |
| `--no-session-note` | | Do not add the note about JDogo to the server's instructions |
| `--end-mark` | | End each table with a line that gives its row count, such as `(end of the table: 200 rows)` |
| `--max-result-chars <N>` | 0 (no limit) | Longest text sent for one result. A longer table is cut to its first rows, and its first sentence gives the rows that are missing. For Claude Code, which refuses results above about 50,000 characters, use 45000 |
| `--max-frame-bytes <N>` | 8388608 | Larger messages pass through unparsed |
| `--max-block-chars <N>` | 1000000 | Larger text blocks are never rewritten |
| `--max-pending <N>` | 1024 | Most tool calls awaiting a response |
| `--pending-ttl-seconds <N>` | 600 | Later responses pass through unchanged |

Start with `--dry-run --report` to see what it would save on your own servers.

## Development

```bash
npm ci && npm run build && npm test     # replays spec/fixtures/mcp_proxy_vectors.json, then a real session
JDOGO_JAVA_CLI=path/to/jdogo-cli-3.0.1.jar npm test   # also checks the Java proxy gives identical bytes
```

In this repository the proxy depends on the `jdogo` package beside it (`"jdogo": "file:.."`), so its tests always run against the current code: build the root package first (`npm ci && npm run build` at the repository root).

## Releasing

Set the version in `mcp-proxy/package.json`, merge, then push the tag `mcp-proxy-vX.Y.Z`. The workflow `release-mcp-proxy.yml` tests the proxy, points its dependency at the released `jdogo` (`^` the root package's version, which must already be on npm), tests again against it and publishes through npm trusted publishing. `prepublishOnly` refuses to publish while the dependency is still `file:..`.

Apache 2.0.

