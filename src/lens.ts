// `jdogo-mcp-proxy lens`: an MCP server (stdio) that opens table files as JDogo handles, so an agent can ask exact
// questions about a CSV, TSV, JSON or JSONL file through `jdogo_ctx` without the rows entering its context.
// Read-only, and only under the folders given with --root.
import { createHash } from "crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "path";
import { createInterface } from "readline";
import { ContextStore, VIRTUAL_TOOLS, VIRTUAL_TOOL_NAMES, executeVirtualTool, extractRows, formatLazyHandle } from "./context";
import { countTokens } from "./tokens";

export const LENS_EXTENSIONS = [".csv", ".tsv", ".json", ".jsonl", ".ndjson"];
const DEFAULT_MAX_FILE_MB = 256;
const DEFAULT_MAX_MEMORY_MB = 512;
const LIST_LIMIT = 500;

export interface LensConfig {
  roots: string[];
  maxFileBytes: number;
  maxMemoryBytes: number;
  contextDir?: string;
  sessionId?: string;
}

// ------------------------------------------------------------------ parsing

/** RFC 4180 rows: quoted fields may hold the delimiter, quotes ("") and newlines. */
export function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let quoted = false;
  if (text.charCodeAt(0) === 0xfeff) i = 1; // BOM
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error("unterminated quoted field");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const NUM = /^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/;

/**
 * Rows from a header line and data lines. A column becomes numbers only when every non-empty cell is a plain number
 * (no leading zeros, so ids like 00123 stay text), booleans only when every non-empty cell is true or false; an
 * empty cell is null. Everything else stays the text it was.
 */
export function typedRows(table: string[][]): { rows: Record<string, unknown>[]; columns: string[]; ragged: number } {
  if (!table.length) return { rows: [], columns: [], ragged: 0 };
  const header = table[0].map((h, k) => h.trim() || `column_${k + 1}`);
  const seen = new Map<string, number>();
  const columns = header.map((h) => {
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return n > 1 ? `${h}_${n}` : h;
  });
  const data = table.slice(1);
  let ragged = 0;
  const kinds = columns.map((_, k) => {
    let num = true, bool = true, any = false;
    for (const r of data) {
      const v = r[k];
      if (v === undefined || v === "") continue;
      any = true;
      if (num && !NUM.test(v)) num = false;
      if (bool && v !== "true" && v !== "false") bool = false;
      if (!num && !bool) break;
    }
    return !any ? "text" : num ? "num" : bool ? "bool" : "text";
  });
  const rows = data.map((r) => {
    if (r.length !== columns.length) ragged++;
    const o: Record<string, unknown> = {};
    columns.forEach((c, k) => {
      const v = r[k];
      o[c] = v === undefined || v === "" ? null : kinds[k] === "num" ? Number(v) : kinds[k] === "bool" ? v === "true" : v;
    });
    return o;
  });
  return { rows, columns, ragged };
}

export function rowsFromFile(path: string, text: string): { rows: Record<string, unknown>[]; note: string } {
  const ext = extname(path).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") {
    const { rows, ragged } = typedRows(parseDelimited(text, ext === ".tsv" ? "\t" : ","));
    return { rows, note: ragged ? `${ragged} rows had a different number of fields than the header (missing fields are null)` : "" };
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    const rows: Record<string, unknown>[] = [];
    let bad = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line);
        if (v && typeof v === "object" && !Array.isArray(v)) rows.push(v); else bad++;
      } catch { bad++; }
    }
    return { rows, note: bad ? `${bad} lines were not JSON objects and were skipped` : "" };
  }
  if (ext === ".json") {
    const got = extractRows(JSON.parse(text));
    if (!got) throw new Error("the JSON is not an array of objects (or an object holding one)");
    return { rows: got.rows, note: got.wrapperKey ? `rows are the "${got.wrapperKey}" array` : "" };
  }
  throw new Error(`unsupported file type ${ext || "(none)"}; supported: ${LENS_EXTENSIONS.join(", ")}`);
}

// ------------------------------------------------------------------ files

/** The real path of `p` if it is a file inside one of the roots (symlinks resolved), else an error message. */
export function resolveInRoots(roots: string[], p: string): { path: string } | { error: string } {
  if (typeof p !== "string" || !p) return { error: 'Missing required parameter "path".' };
  const candidates = isAbsolute(p) ? [p] : roots.map((r) => join(r, p));
  for (const c of candidates) {
    let real: string;
    try { real = realpathSync(c); } catch { continue; }
    for (const r of roots) {
      const rel = relative(r, real);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        if (!statSync(real).isFile()) return { error: `Not a file: ${p}` };
        return { path: real };
      }
    }
    return { error: `Outside the allowed folders: ${p}` };
  }
  return { error: `No such file under the allowed folders: ${p}` };
}

export function listFiles(roots: string[]): { path: string; bytes: number }[] {
  const out: { path: string; bytes: number }[] = [];
  const walk = (root: string, dir: string, depth: number) => {
    if (depth > 6 || out.length >= LIST_LIMIT) return;
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const full = join(dir, n);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(root, full, depth + 1);
      else if (LENS_EXTENSIONS.includes(extname(n).toLowerCase())) {
        out.push({ path: roots.length > 1 ? full : relative(root, full).split(sep).join("/"), bytes: st.size });
        if (out.length >= LIST_LIMIT) return;
      }
    }
  };
  for (const r of roots) walk(r, r, 0);
  return out;
}

// ------------------------------------------------------------------ the server

export const LENS_TOOLS = [
  {
    name: "lens_list",
    description: `Lists the table files (${LENS_EXTENSIONS.join(", ")}) you can open, with their sizes.`,
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "lens_open",
    description:
      "Opens a table file as a JDogo handle: you get its columns, row count and one sample row, not the rows. Then answer with jdogo_ctx " +
      "(exact counts, sums, averages, group by, where, lookups, slices). Opening the file again reads it again.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "A path from lens_list." } }, required: ["path"] },
  },
  ...VIRTUAL_TOOLS,
];

export class Lens {
  readonly store: ContextStore;
  constructor(readonly cfg: LensConfig) {
    this.store = new ContextStore({
      maxBytes: cfg.maxMemoryBytes, persistDir: cfg.contextDir, sessionId: cfg.sessionId,
      maxVersionsPerHandle: 4,
    });
  }

  call(name: string, args: Record<string, unknown>): { text: string; isError?: boolean } {
    if (name === "lens_list") {
      const files = listFiles(this.cfg.roots);
      if (!files.length) return { text: "No table files under the allowed folders." };
      return { text: files.map((f) => `${f.path}\t${f.bytes} bytes`).join("\n") + (files.length >= LIST_LIMIT ? `\n(first ${LIST_LIMIT} files)` : "") };
    }
    if (name === "lens_open") return this.open(String(args.path ?? ""));
    if (VIRTUAL_TOOL_NAMES.has(name)) return executeVirtualTool(this.store, name, args, "readable");
    return { isError: true, text: `Unknown tool: ${name}` };
  }

  private open(p: string): { text: string; isError?: boolean } {
    const r = resolveInRoots(this.cfg.roots, p);
    if ("error" in r) return { isError: true, text: r.error };
    const size = statSync(r.path).size;
    if (size > this.cfg.maxFileBytes) {
      return { isError: true, text: `File is ${size} bytes, above the limit of ${this.cfg.maxFileBytes} (--max-file-mb).` };
    }
    let parsed;
    const text = readFileSync(r.path, "utf8");
    try {
      parsed = rowsFromFile(r.path, text);
    } catch (e) {
      return { isError: true, text: `Cannot read ${p} as a table: ${(e as Error).message}` };
    }
    if (!parsed.rows.length) return { isError: true, text: `${p} has no rows.` };
    // counting tokens of a large file is slow; past 2 MB an estimate (4 characters per token) is enough for the report
    const tokens = text.length <= 2_000_000 ? countTokens(text) : Math.round(text.length / 4);
    const shown = relative(this.cfg.roots.find((root) => !relative(root, r.path).startsWith("..")) ?? "", r.path).split(sep).join("/");
    const key = createHash("sha256").update(r.path).digest("hex").slice(0, 16);
    const { entry } = this.store.put(`lens_open ${shown}`, key, parsed.rows, parsed.rows, undefined, text, tokens);
    const lines = [formatLazyHandle(entry, "readable")];
    if (parsed.note) lines.push(`Note: ${parsed.note}.`);
    return { text: lines.join("\n") };
  }
}

export function parseLensArgs(args: string[]): LensConfig | string {
  const roots: string[] = [];
  let maxFileMb = DEFAULT_MAX_FILE_MB, maxMemMb = DEFAULT_MAX_MEMORY_MB, contextDir: string | undefined, sessionId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i], v = args[i + 1];
    if (a === "--root" && v) { roots.push(v); i++; }
    else if (a === "--max-file-mb" && v && Number(v) > 0) { maxFileMb = Number(v); i++; }
    else if (a === "--max-memory-mb" && v && Number(v) > 0) { maxMemMb = Number(v); i++; }
    else if (a === "--context-dir" && v) { contextDir = v; i++; }
    else if (a === "--session-id" && v && /^[A-Za-z0-9_.-]{1,64}$/.test(v)) { sessionId = v; i++; }
    else return `Unknown or incomplete option: ${a}`;
  }
  if (!roots.length) return "lens needs at least one --root <folder>";
  const real: string[] = [];
  for (const r of roots) {
    try {
      const p = realpathSync(resolve(r));
      if (!statSync(p).isDirectory()) return `--root is not a folder: ${r}`;
      real.push(p);
    } catch { return `--root does not exist: ${r}`; }
  }
  return { roots: real, maxFileBytes: maxFileMb * 1024 * 1024, maxMemoryBytes: maxMemMb * 1024 * 1024, contextDir, sessionId };
}

export const LENS_USAGE = `Usage: jdogo-mcp-proxy lens --root <folder> [--root <folder> ...] [options]

An MCP server (stdio) that opens CSV, TSV, JSON and JSONL files as JDogo handles: the agent sees the columns and one
sample row and asks exact questions with jdogo_ctx. Read-only; only files under the --root folders.

  --root <folder>        A folder the agent may read from (repeatable)
  --max-file-mb <N>      Largest file to open (default: ${DEFAULT_MAX_FILE_MB})
  --max-memory-mb <N>    Memory for open files (default: ${DEFAULT_MAX_MEMORY_MB}); the least recently used are closed first
  --context-dir <path>   Keep handles on disk; --session-id <id> to reuse them after a restart
`;

/** Runs the server on stdin/stdout until stdin closes. */
export function runLens(args: string[]): number {
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(LENS_USAGE); return 0; }
  const cfg = parseLensArgs(args);
  if (typeof cfg === "string") { process.stderr.write(`Error: ${cfg}\n\n${LENS_USAGE}`); return 1; }
  const lens = new Lens(cfg);
  const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let m: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try { m = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    if (m.id === undefined || m.id === null) return; // notifications
    const ok = (result: unknown) => send({ jsonrpc: "2.0", id: m.id, result });
    switch (m.method) {
      case "initialize":
        ok({ protocolVersion: (m.params?.protocolVersion as string) || "2025-06-18", capabilities: { tools: {} },
             serverInfo: { name: "jdogo-lens", version: require("../package.json").version },
             instructions: "Use lens_list to find table files, lens_open to open one, then jdogo_ctx to answer from it exactly." });
        return;
      case "ping": ok({}); return;
      case "tools/list": ok({ tools: LENS_TOOLS }); return;
      case "tools/call": {
        const p = m.params ?? {};
        let r;
        try { r = lens.call(String(p.name ?? ""), (p.arguments as Record<string, unknown>) ?? {}); }
        catch (e) { r = { isError: true, text: `lens error: ${(e as Error).message}` }; }
        ok({ content: [{ type: "text", text: r.text }], ...(r.isError ? { isError: true } : {}) });
        return;
      }
      default:
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  });
  return 0;
}
