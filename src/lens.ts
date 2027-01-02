// `jdogo-mcp-proxy lens`: an MCP server (stdio) that opens table files as JDogo handles, so an agent can ask exact
// questions about a CSV, TSV, JSON or JSONL file through `jdogo_ctx` without the rows entering its context.
// Read-only, and only under the folders given with --root.
import { createHash } from "crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "path";
import { createInterface } from "readline";
import { Worker, isMainThread, parentPort, workerData } from "worker_threads";
import { getHeapStatistics } from "v8";
import { compactForModel, toContent } from "./lens-compact";
import { type FileGroup, columnsLine, fileGroups, groupColumnsLine } from "./lens-columns";
import { ContextStore, REFS_ARG, VIRTUAL_TOOLS, VIRTUAL_TOOL_NAMES, compactFieldTypes, executeVirtualTool, extractRows, formatLazyHandle } from "./context";
import { JoinTable, TABLE_NAME, joinQuery, likelyKeys } from "./lens-join";
import { runSpelled } from "./spellings";
import { countTokens } from "./tokens";
import { EXACT_DIGITS, estimateRowBytes, longNote, parseDelimited, raggedNote, quoteLongNumbers, typedRows } from "./table";
import { IndexLimitError, STREAMED_OPS, StreamKind, StreamedTable, indexTable, readRows, rowLines, streamedOp } from "./stream";
import { encodeVerbatim } from "jdogo/prompt";
import { DEFAULT_MAX_FILES, UnionFile, changedFiles, expandPattern, filesLines, isPattern, readUnion, streamedUnion } from "./lens-union";
import { readColumns } from "./lens-read";
import type { ColumnTable } from "./lens-table";

export { parseDelimited, significantDigits, quoteLongNumbers, typedRows, estimateRowBytes } from "./table";

export const LENS_EXTENSIONS = [".csv", ".tsv", ".json", ".jsonl", ".ndjson"];
const DEFAULT_MAX_FILE_MB = 256;
const DEFAULT_MAX_MEMORY_MB = 512;
const LIST_LIMIT = 500;
const DEFAULT_QUERY_TIMEOUT_SECONDS = 30;
/** Bytes read from the start of a large file to tell whether its rows fit in memory before it is parsed. */
const SAMPLE_BYTES = 1024 * 1024;
/** Peak memory of an in-memory handle (parsing, then queries) as a multiple of its estimated rows. */
const IN_MEMORY_PEAK = 5;
/** Files up to this many characters get an exact token count on lens_open; longer ones an estimate. */
const EXACT_TOKEN_CHARS = 200_000;

/** A running call's hooks: cancelled() is true once the client cancelled it; progress() reports work done. */
export interface LensCallHooks {
  cancelled?: () => boolean;
  progress?: (done: number, total: number, unit: string) => void;
}

export interface LensConfig {
  roots: string[];
  maxFileBytes: number;
  maxMemoryBytes: number;
  contextDir?: string;
  sessionId?: string;
  /** Most files one pattern may open (--max-files, default 200). */
  maxFiles?: number;
  /** Discovery bounds for patterns (tests): folder depth (16) and folder entries looked at (100,000). */
  discovery?: { maxDepth?: number; maxEntries?: number };
  /** Longest a query on a handle read from disk, or the reading of a pattern's files, may run (--query-timeout-seconds, default 30). */
  queryTimeoutSeconds?: number;
  /** Read every pattern from disk even when it fits in memory (tests compare the two paths). */
  streamUnions?: boolean;
}

// ------------------------------------------------------------------ parsing

export function rowsFromFile(path: string, text: string): { rows: Record<string, unknown>[]; note: string; incomplete?: string } {
  const ext = extname(path).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") {
    const { rows, ragged, asText } = typedRows(parseDelimited(text, ext === ".tsv" ? "\t" : ","));
    const notes = [];
    const misread = ragged ? raggedNote(ragged) : "";
    if (misread) notes.push(misread);
    if (asText.length) notes.push(`kept as text to stay exact (numbers with more than ${EXACT_DIGITS} significant digits or outside the 64-bit range): ${asText.join(", ")}`);
    return { rows, note: notes.join("; "), ...(misread ? { incomplete: misread } : {}) };
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    const rows: Record<string, unknown>[] = [];
    let bad = 0, long = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const q = quoteLongNumbers(line);
        long += q.count;
        const v = JSON.parse(q.text);
        if (v && typeof v === "object" && !Array.isArray(v)) rows.push(v); else bad++;
      } catch { bad++; }
    }
    const notes = [];
    const skipped = bad ? `${bad} line${bad === 1 ? " was" : "s were"} not JSON objects and ${bad === 1 ? "was" : "were"} skipped` : "";
    if (skipped) notes.push(skipped);
    if (long) notes.push(longNote(long));
    return { rows, note: notes.join("; "), ...(skipped ? { incomplete: skipped } : {}) };
  }
  if (ext === ".json") {
    const q = quoteLongNumbers(text);
    const got = extractRows(JSON.parse(q.text));
    if (!got) throw new Error("the JSON is not an array of objects (or an object holding one)");
    const notes = [];
    if (got.wrapperKey) notes.push(`rows are the "${got.wrapperKey}" array`);
    if (q.count) notes.push(longNote(q.count));
    return { rows: got.rows, note: notes.join("; ") };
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

/** The query grammar in one line, for lens_open's `query` and the server's instructions. */
const QUERY_GRAMMAR = 'Grammar: [top N group by col[, col] with] count | count distinct(col) | sum/avg/min/max/median(col), then where col = "text" and col >= 5 and col in ["a","b"] (also !=, <, <=, >, or, is missing); time as hour(ts), day(ts), month(ts): day(ts) = "2026-12-23", hour(ts) = 14 (hour of the day).';
/** Joins, said before the first call when the files hold several tables (round 22: Gemini learned totals(), unmatched,
 *  duplicates and having from the card after opening, and thought about 2.5x as long as with a shell). */
const JOIN_GRAMMAR = "Joins: `paths` names the tables ({\"orders\": \"orders/*.csv\", \"refunds\": \"refunds.jsonl\"}), then " +
  "'sum(orders.total) from orders join accounts on orders.account_id = accounts.id where accounts.country = \"FR\"' " +
  "(left join keeps unmatched rows; columns as table.column); 'left join totals(refunds) on refunds.order_id = orders.id' joins one " +
  "row per key with its numbers summed and _rows (0 when none), so 'sum(orders.total - refunds.total)' over it is a net per order; " +
  "'unmatched refunds vs orders on refunds.order_id = orders.id'; 'duplicates accounts on id'; 'group by k with count having > 1'. " +
  "An answer marked passed was recounted independently from the source rows (and says if rows repeat in a join): it needs no second query.";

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

/**
 * What a joined handle (paths) keeps in --context-dir to be reopened by another lens process (4.8): each table's
 * name and source (a file or a pattern, as given), and each file's real path, size and time at lens_open. No rows.
 */
interface TablesRecord {
  tables: Array<{ table: string; source: string }>;
  files: Array<[string, number, number]>;
}

/** Folders with at most this many table files list them in lens_open's description, so no lens_list call is needed. */
const FILES_IN_DESCRIPTION = 40;
/** Tables one lens_open `paths` may name. */
const MAX_TABLES = 8;
/**
 * Reading tables to join peaks at this many times what their columns hold, plus OPEN_PEAK_FIXED: the row index
 * (12 bytes a row) and one part of rows are held beside the columns while a file is read (4.7, measured).
 */
const OPEN_PEAK_FACTOR = 1.25;
const OPEN_PEAK_FIXED = 32 * 1048576;

/** lens only reads files under its roots: read-only, never destructive, the same answer again, nothing outside them. */
const LENS_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const LENS_TOOLS = [
  {
    name: "lens_list",
    description: `Lists the table files (${LENS_EXTENSIONS.join(", ")}) you can open, with their sizes.`,
    inputSchema: { type: "object", properties: {} },
    annotations: LENS_ANNOTATIONS,
  },
  {
    name: "lens_open",
    description:
      "Opens a table file as a JDogo handle: you get its columns, row count and one sample row, not the rows. Then answer with jdogo_ctx " +
      "(exact counts, sums, averages, group by, where, lookups, slices). Opening the file again reads it again. " +
      "A pattern such as logs/*.jsonl opens every matching file as one table, with _file and _line on each row: " +
      "ask about all of them in one query instead of opening each. Group by several columns and by time: " +
      "'top 3 group by service, day(ts) with count' (hour(ts), day(ts), month(ts) in UTC; hour(ts, \"+02:00\") for another offset). " +
      "Tables to join: `paths` names them, then 'sum(payments.amount) from invoices left join payments on payments.invoice_id = invoices.id'. " +
      "Pass `query` to open and answer in one call: your first call should carry the query (open without one only to explore).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "A path from lens_list, or a pattern over several files: * (any name), ** (any folders), ? and [abc], e.g. 'app/*.jsonl' or 'exports/**/*.csv'." },
        paths: { type: "object", additionalProperties: { type: "string" }, description: "Instead of path: tables to join, name to path or pattern, e.g. {\"invoices\": \"erp/invoices.csv\", \"payments\": \"bank/*.csv\"}." },
        handle: { type: "string", description: "Instead of path: a handle (ctx_...) an earlier lens_open returned, to ask another query about the same files without reading them again." },
        query: { type: "string", description: 'Optional: a jdogo_ctx query answered right after opening, e.g. \'sum(amount) where status = "paid"\' or \'top 3 group by region with count\'. The answer (exact, checked) follows the handle card; the handle stays open for more jdogo_ctx calls. ' + QUERY_GRAMMAR },
      },
      required: [],
    },
    annotations: LENS_ANNOTATIONS,
  },
  ...VIRTUAL_TOOLS,
];

/** Answers list three row references in the lens (the rest are a lookup away; round 21: refs were 24% of answers). */
const LENS_REFS = 3;
function lensArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  return name === "jdogo_ctx" && args.op === "query" && args[REFS_ARG] === undefined ? { ...args, [REFS_ARG]: LENS_REFS } : args;
}

/** lens_open's path hint without lens_list, for when that tool is not offered. */
/** With lens_open the only tool, its query parameter points to lens_open for more queries, not jdogo_ctx. */
function oneToolSchema(schema: unknown): unknown {
  const s = schema as { properties?: Record<string, { description?: string }> };
  const q = s.properties?.query;
  if (!q?.description) return schema;
  const d = q.description.replace("Optional: a jdogo_ctx query", "Optional: a query").replace("the handle stays open for more jdogo_ctx calls", "for more queries call lens_open with the handle");
  return { ...s, properties: { ...s.properties, query: { ...q, description: d } } };
}

function renamePathHint(schema: unknown): unknown {
  const s = schema as { properties?: Record<string, { description?: string }> };
  const path = s.properties?.path;
  if (!path?.description) return schema;
  return { ...s, properties: { ...s.properties, path: { ...path, description: path.description.replace("A path from lens_list", "A file named above") } } };
}

/**
 * A preview written as a query ("head 5", "first 5 rows", "sample", "schema", "columns", "describe"; round 21: Gemini
 * opened with these and lost a turn to the parse error) as the op that answers it: slice of N rows (5 by default, at
 * most 50) or describe. Any other query is left as it is.
 */
export function previewArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "jdogo_ctx" || args.op !== "query" || typeof args.expr !== "string") return args;
  const e = args.expr.trim().replace(/;$/, "").trim();
  if (/^(?:schema|columns|describe|fields)$/i.test(e)) return { ...args, op: "describe", expr: undefined };
  const m = /^(?:(?:head|first|top|sample|preview|show)(?:\s+(\d{1,3}))?(?:\s+rows?)?|(?:limit|rows)\s+(\d{1,3}))$/i.exec(e);
  if (!m) return args;
  if (/^top\b/i.test(e) && !/\brows?$/i.test(e)) return args; // "top 5" without "rows" is the grammar's own
  const n = Math.min(50, Math.max(1, Number(m[1] ?? m[2] ?? 5)));
  return { ...args, op: "slice", offset: 0, limit: n, expr: undefined };
}

/** The kind of streamed handle a file can have when it does not fit in memory, or null (JSON cannot be streamed). */
function streamKind(path: string): StreamKind | null {
  const ext = extname(path).toLowerCase();
  return ext === ".csv" ? "csv" : ext === ".tsv" ? "tsv" : ext === ".jsonl" || ext === ".ndjson" ? "jsonl" : null;
}

export class Lens {
  readonly store: ContextStore;
  /** Handles whose rows stay in the file (bigger than --max-memory-mb); the store holds their index's place. */
  private readonly streams = new Map<string, StreamedTable>();
  /** Handles over several files (4.5A): the files and their size and modification time when they were read. */
  private readonly unions = new Map<string, UnionFile[]>();
  /** The card of each union read from disk, shown again when the same unchanged files are opened again. */
  private readonly unionCards = new Map<string, string>();
  /** 4.8: while a pattern or streamed handle kept as a record is opened again, the handle it must keep. */
  private reopening: string | undefined;
  /** Handles over several named tables (4.6 joins): each table's rows, with their file and line. */
  private readonly multis = new Map<string, Map<string, JoinTable>>();
  /** The memory charged for each tables handle's rows (their estimated size). */
  private readonly multiBytes = new Map<string, number>();
  constructor(readonly cfg: LensConfig) {
    this.store = new ContextStore({
      maxBytes: cfg.maxMemoryBytes, persistDir: cfg.contextDir, sessionId: cfg.sessionId,
      maxVersionsPerHandle: 4,
    });
  }

  private get timeoutSeconds(): number {
    return this.cfg.queryTimeoutSeconds ?? DEFAULT_QUERY_TIMEOUT_SECONDS;
  }

  /** Bytes read from a file at a time when indexing or scanning it. */
  private get readBytes(): number {
    return Math.max(64 * 1024, Math.min(1024 * 1024, Math.floor(this.cfg.maxMemoryBytes / 16)));
  }

  /**
   * The tools, with the files to open named in lens_open's description when there are few: the agent then opens one
   * directly instead of calling lens_list first (one model round trip fewer).
   */
  tools(): Array<{ name: string; description: string; inputSchema: unknown; annotations?: unknown }> {
    const files = listFiles(this.cfg.roots);
    if (!files.length || files.length > FILES_IN_DESCRIPTION) return LENS_TOOLS;
    const kb = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
    // the files are named here, so lens_list is not offered: in round 21 models called it first in 50-90% of runs,
    // a model turn for a list they already had (it still answers if called)
    // the columns too, so the first call can carry the query (round 21: Gemini opened to learn them in 13 of 16 runs)
    const cols = groupColumnsLine(this.groups(files));
    // and lens_open is the only tool: it takes a handle for more queries, so a model reads one schema and picks no tool
    // (round 21: Gemini read jdogo_ctx's schema file in 38-50% of runs); jdogo_ctx still answers if called
    const groups = this.groups(files);
    const named = groups.map((g) => g.files > 1 ? `${g.label} (${g.files} files, ${kb(g.bytes)})` : `${g.label} (${kb(g.bytes)})`).join(", ");
    return LENS_TOOLS.filter((t) => t.name === "lens_open").map((t) => ({
      ...t,
      description: `${t.description.replace("Then answer with jdogo_ctx", "Then ask more with lens_open's `handle` and `query`")} Files: ${named}.${cols ? ` ${cols}` : ""}`,
      inputSchema: oneToolSchema(renamePathHint(t.inputSchema)),
    }));
  }

  /** Whether the server offers only lens_open (the files are named), so its texts point to lens_open, not jdogo_ctx. */
  oneTool(): boolean {
    const n = listFiles(this.cfg.roots).length;
    return n > 0 && n <= FILES_IN_DESCRIPTION;
  }

  private columns(files: { path: string }[]): string | null {
    return columnsLine(files.map((f) => {
      const at = resolveInRoots(this.cfg.roots, f.path);
      return { path: f.path, full: "path" in at ? at.path : f.path };
    }));
  }

  private groups(files: { path: string; bytes: number }[]): FileGroup[] {
    return fileGroups(files.map((f) => {
      const at = resolveInRoots(this.cfg.roots, f.path);
      return { path: f.path, bytes: f.bytes, full: "path" in at ? at.path : f.path };
    }));
  }

  /** The server's instructions: lens_list is named only when it is offered. */
  instructions(): string {
    const files = listFiles(this.cfg.roots);
    const listed = files.length > 0 && files.length <= FILES_IN_DESCRIPTION;
    // round 21: agy saves each tool's schema as a file and Gemini read lens_open's in 0.6 of its runs, a model step;
    // with the call's parameters, the files, their columns and the grammar here, the instructions are enough alone
    const base = "Answer in one call: lens_open with `path` (a file or a pattern) and `query`, e.g. {\"path\": \"app/*.jsonl\", \"query\": \"count where status >= 500\"}. "
      + "A pattern opens every matching file as one table with a _file column. The files are reachable only through these tools. "
      + (listed
        ? "For more queries on the same files, call lens_open again with the handle it returned: {\"handle\": \"ctx_...\", \"query\": \"...\"}."
        : "For more queries on the same files, use jdogo_ctx (handle, op \"query\", expr) on the handle lens_open returns; lens_list lists the files.");
    if (!listed) return `${base} ${QUERY_GRAMMAR}`;
    const groups = this.groups(files);
    const cols = groupColumnsLine(groups);
    const named = groups.map((g) => g.files > 1 ? `${g.label} (${g.files} files)` : g.label).join(", ");
    return `${base} Files: ${named}.${cols ? ` ${cols}` : ""} ${QUERY_GRAMMAR}${groups.length > 1 ? ` ${JOIN_GRAMMAR}` : ""}`;
  }

  /** Whether the handle reads its rows from disk (for tests and diagnostics). */
  isStreamed(handle: string): boolean {
    return this.streams.has(handle);
  }

  /** The running request's cancel and progress hooks (set by call, read by the long loops). */
  private hooks: LensCallHooks = {};

  /**
   * Answers one tool call. hooks lets a client stop a long call (MCP notifications/cancelled) and follow it (MCP
   * progress): both are checked between runs of rows and between files, where the query timeout is checked.
   */
  call(name: string, args: Record<string, unknown>, hooks?: LensCallHooks): { text: string; isError?: boolean } {
    const outer = this.hooks;
    if (hooks) this.hooks = hooks;
    try { return this.callNow(name, lensArgs(name, previewArgs(name, args))); } finally { this.hooks = outer; }
  }

  private callNow(name: string, args: Record<string, unknown>): { text: string; isError?: boolean } {
    // a streamed handle the store dropped (budget, release) frees its index too
    for (const h of this.streams.keys()) if (!this.store.has(h)) this.streams.delete(h);
    for (const h of this.unions.keys()) if (!this.store.has(h)) { this.unions.delete(h); this.unionCards.delete(h); }
    for (const h of this.multis.keys()) if (!this.store.has(h)) { this.multis.delete(h); this.multiBytes.delete(h); }
    if (name === "lens_list") {
      const files = listFiles(this.cfg.roots);
      if (!files.length) return { text: "No table files under the allowed folders." };
      return { text: files.map((f) => `${f.path}\t${f.bytes} bytes`).join("\n") + (files.length >= LIST_LIMIT ? `\n(first ${LIST_LIMIT} files)` : "") };
    }
    if (name === "lens_open" && typeof args.handle === "string" && args.handle.trim() && !(typeof args.path === "string" && args.path.trim())) {
      // a follow-up on an open handle: the query, or the columns without one (as jdogo_ctx would answer)
      const query = typeof args.query === "string" ? args.query.trim() : "";
      return this.call("jdogo_ctx", query ? { op: "query", handle: args.handle.trim(), expr: query } : { op: "describe", handle: args.handle.trim() });
    }
    if (name === "lens_open") {
      const tablesArg = args.paths !== undefined && args.paths !== null && !(typeof args.path === "string" && args.path.trim());
      const path = String(args.path ?? "");
      // a file whose name holds pattern characters (order[1].csv) opens as that file: the name wins over the pattern
      const opened = tablesArg ? this.openTables(args.paths)
        : isPattern(path) && "error" in resolveInRoots(this.cfg.roots, path) ? this.openUnion(path) : this.open(path);
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const handle = /ctx_[0-9a-f]{16}/.exec(opened.text)?.[0];
      if (opened.isError || !query || !handle) return opened;
      // open and answer in one call: every call is a model round trip, and the agent benchmark showed most of an
      // agent's tokens go to resending its context on each one
      const answer = this.call("jdogo_ctx", { op: "query", handle, expr: query });  // previews too (head 5, schema)
      if (!answer.isError) return { text: `${opened.text}\n\nQuery: ${query}\n${answer.text}` };
      // 4.4.1: the file opened but the query failed. Say so at the tool level (isError) and in a status line a
      // client can parse, so automated recovery does not mistake the card for an answer; the handle stays open.
      const status = JSON.stringify({ opened: true, handle, handle_open: true, query_ok: false, error: answer.text });
      return { isError: true, text: `${opened.text}\n\nQuery: ${query}\nError: ${answer.text}\nThe file is open: retry with jdogo_ctx on ${handle}.\nQuery status: ${status}` };
    }
    if (VIRTUAL_TOOL_NAMES.has(name)) {
      if (args.freshness === "latest" || args.freshness === "max_age") {
        return { isError: true, text: `Unsupported operation: freshness "${String(args.freshness)}" on a lens file handle. Lens file handles are not refreshed in 4.4; call lens_open again for the file's current contents.` };
      }
      const handle = typeof args.handle === "string" ? args.handle.trim() : "";
      const op0 = name === "jdogo_ctx" ? (typeof args.op === "string" ? args.op.trim().toLowerCase() : "") : name.slice("jdogo_".length);
      const record = this.store.has(handle) || this.multis.has(handle) ? undefined : this.reopenRecord(handle, op0);
      if (record && "error" in record) return { isError: true, text: record.error };
      if (record && "released" in record) return { text: JSON.stringify({ released: true, handle }) };
      const files = this.unions.get(handle);
      if (files) {
        const op = name === "jdogo_ctx" ? (typeof args.op === "string" ? args.op.trim().toLowerCase() : "") : name.slice("jdogo_".length);
        if (op === "release") this.unions.delete(handle);
        else {
          // the answer would be about files as they were: say so instead of answering
          const changed = changedFiles(files);
          if (changed.length) {
            return { isError: true, text: `Files changed since lens_open: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` and ${changed.length - 10} more` : ""}. Open the pattern again with lens_open for their current contents.` };
          }
        }
      }
      const reopened = this.multis.has(handle) ? undefined : this.reopenTables(handle);
      if (reopened && "error" in reopened) return { isError: true, text: reopened.error };
      const tables = this.multis.get(handle);
      if (tables) {
        const op = name === "jdogo_ctx" ? (typeof args.op === "string" ? args.op.trim().toLowerCase() : "") : name.slice("jdogo_".length);
        const entry = this.store.get(handle);
        if (op === "release") { this.multis.delete(handle); this.multiBytes.delete(handle); this.unions.delete(handle); return executeVirtualTool(this.store, "jdogo_release", { handle }, "readable"); }
        if (!entry) { this.multis.delete(handle); this.multiBytes.delete(handle); return { isError: true, text: `Context handle "${handle}" not found or expired.` }; }
        if (op === "describe") return { text: JSON.stringify(this.describeTables(handle, tables)) };
        if (op !== "query") {
          return { isError: true, text: `op ${op || "(none)"} is not offered on a handle of several tables: ask with op "query", naming the table ('count from ${[...tables.keys()][0]}') or a join; describe lists the tables and likely keys.` };
        }
        const tablesBytes = this.multiBytes.get(handle) ?? 0;
        const deadline = Date.now() + this.timeoutSeconds * 1000;
        const ask = (a: Record<string, unknown>) => joinQuery({ handle, version: entry.version, tool: entry.tool }, tables, a, {
          maxBytes: Math.max(0, this.cfg.maxMemoryBytes - tablesBytes), tablesBytes, deadline,
          timeoutSeconds: this.timeoutSeconds, cancelled: this.hooks.cancelled,
        });
        // several aggregates in one query, order by (spellings.ts), as on one table: each part a query of its own
        return runSpelled(args, ask) ?? ask(args);
      }
      const t = this.streams.get(handle);
      if (t) {
        const op = name === "jdogo_ctx" ? (typeof args.op === "string" ? args.op.trim().toLowerCase() : "") : name.slice("jdogo_".length);
        if (op === "release") this.streams.delete(handle);
        else if (!this.store.get(handle)) this.streams.delete(handle); // expired: the store answers "not found"
        else {
          return streamedOp(t, {
            handle, tool: this.store.get(handle)!.tool, workBytes: Math.floor(this.cfg.maxMemoryBytes / 2),
            readBytes: this.readBytes, ttlSeconds: Math.round(this.store.ttlMillis / 1000), mode: "readable",
            deadline: Date.now() + this.timeoutSeconds * 1000, timeoutSeconds: this.timeoutSeconds,
            cancelled: this.hooks.cancelled, progress: this.hooks.progress,
          }, op, args);
        }
      }
      const out = executeVirtualTool(this.store, name, args, "readable");
      // the store's hint is for a proxied tool; a lens handle comes back by opening its files again
      return out.isError ? { ...out, text: out.text.replace(" Re-run the original tool to refresh the dataset.", ` Open the files again with lens_open.${this.cfg.contextDir ? "" : " To keep handles between lens processes (a client that starts one per call), start lens with --context-dir and --session-id."}`) } : out;
    }
    return { isError: true, text: `Unknown tool: ${name}` };
  }

  /**
   * 4.8: a joined handle (paths) opened by another lens process of this session, kept in --context-dir as a record
   * (table names, sources, and each file's size and time): opens the same tables again under the same handle.
   * Undefined when there is no such record; an error when the files changed since, or the tables no longer open.
   */
  /** What a pattern or streamed handle keeps in --context-dir (persist "record"), when lens runs with it (4.8). */
  private recordOpts(source: { pattern: string } | { path: string }, files: Array<{ real: string; size: number; mtimeMs: number }>) {
    if (!this.cfg.contextDir) return { persist: false as const };
    return { persist: "record" as const, reopen: { ...source, files: files.map((f) => [f.real, f.size, f.mtimeMs]) }, handle: this.reopening };
  }

  /**
   * 4.8: a pattern or streamed handle from another lens process of this session, kept in --context-dir as a record:
   * opened again from the same files under the same handle, or refused if a file changed (or a pattern now matches
   * other files). undefined when the handle has no record.
   */
  private reopenRecord(handle: string, op: string): { ok: true } | { released: true } | { error: string } | undefined {
    if (!this.cfg.contextDir || !/^ctx_[0-9a-f]{16}$/.test(handle)) return undefined;
    const rec = this.store.record(handle);
    if (!rec) return undefined;
    if (op === "release") { this.store.release(handle); return { released: true }; }
    const r = rec.reopen as { pattern?: unknown; path?: unknown; files?: unknown } | null;
    const gone = (why: string) => { this.forget(handle); return { error: `Context handle "${handle}" ${why} Open the files again with lens_open.` }; };
    const files = Array.isArray(r?.files) ? (r!.files as unknown[]).filter(Array.isArray) as unknown[][] : [];
    const source: { pattern: string } | { path: string } | undefined =
      typeof r?.pattern === "string" ? { pattern: r.pattern as string } : typeof r?.path === "string" ? { path: r.path as string } : undefined;
    if (!source || !files.length) return gone("cannot be reopened (its record names no files).");
    const changed: string[] = [];
    for (const [real, size, mtime] of files) {
      try {
        const st = statSync(String(real));
        if (st.size !== size || st.mtimeMs !== mtime) changed.push(String(real));
      } catch { changed.push(String(real)); }
    }
    if (changed.length) return gone(`was opened on files that changed since (${changed.length} of them), so it is not answered from them.`);
    this.reopening = handle;
    let opened: { text: string; isError?: boolean };
    try {
      opened = "pattern" in source ? this.openUnion(source.pattern) : this.open(source.path);
    } finally {
      this.reopening = undefined;
    }
    if (opened.isError) return gone(`could not be reopened: ${opened.text}`);
    const other = /ctx_[0-9a-f]{16}/.exec(opened.text)?.[0];
    const now = "pattern" in source ? (this.unions.get(handle) ?? []).map((f) => [f.real, f.size, f.mtimeMs]) : undefined;
    const same = other === handle && this.store.has(handle) &&
      (!now || (now.length === files.length && now.every((f, i) => f[0] === files[i][0] && f[1] === files[i][1] && f[2] === files[i][2])));
    if (!same) {
      // read again, the files did not give the same table (a pattern that matches other files now)
      if (other && other !== handle) this.forget(other);
      return gone("was opened on files that changed since, so it is not answered from them.");
    }
    return { ok: true };
  }

  /** Drops a handle from the store (and --context-dir) and from every index lens keeps for it. */
  private forget(handle: string): void {
    this.store.release(handle);
    this.streams.delete(handle); this.unions.delete(handle); this.unionCards.delete(handle);
    this.multis.delete(handle); this.multiBytes.delete(handle);
  }

  private reopenTables(handle: string): { ok: true } | { error: string } | undefined {
    if (!this.cfg.contextDir || !/^ctx_[0-9a-f]{16}$/.test(handle)) return undefined;
    const entry = this.store.get(handle);
    if (!entry || !entry.tool.startsWith("lens_open tables ")) return undefined;
    const record = entry.data as Partial<TablesRecord> | null;
    const paths: Record<string, string> = {};
    for (const t of Array.isArray(record?.tables) ? record!.tables : []) {
      if (typeof t?.table === "string" && typeof t?.source === "string") paths[t.table] = t.source;
    }
    const gone = (why: string) => { this.store.release(handle); return { error: `Context handle "${handle}" ${why} Open the tables again with lens_open (paths).` }; };
    if (Object.keys(paths).length < 2) return gone("cannot be reopened (its record names no tables).");
    // the files as they were at lens_open: size and time, the same check as on a handle kept in memory
    const changed: string[] = [];
    for (const f of Array.isArray(record?.files) ? record!.files : []) {
      const [real, size, mtime] = Array.isArray(f) ? f : [];
      try {
        const st = statSync(String(real));
        if (st.size !== size || st.mtimeMs !== mtime) changed.push(String(real));
      } catch { changed.push(String(real)); }
    }
    if (!Array.isArray(record?.files) || !record!.files.length) return gone("cannot be reopened (its record names no files).");
    if (changed.length) return gone(`was opened on files that changed since (${changed.length} of them), so it is not answered from them.`);
    const recorded = entry.fingerprint;
    const opened = this.openTables(paths);
    if (opened.isError) return gone(`could not be reopened: ${opened.text}`);
    const other = /ctx_[0-9a-f]{16}/.exec(opened.text)?.[0];
    if (other !== handle || this.store.get(handle)?.fingerprint !== recorded) {
      // read again, the files did not give the same tables (a pattern that matches other files now)
      for (const h of new Set([handle, other].filter((x): x is string => !!x))) {
        this.store.release(h); this.multis.delete(h); this.multiBytes.delete(h); this.unions.delete(h);
      }
      return { error: `Context handle "${handle}" was opened on files that changed since, so it is not answered from them. Open the tables again with lens_open (paths).` };
    }
    return { ok: true };
  }

  /**
   * 4.6: two or more named tables (each a file or a pattern) as one handle, read into memory, joined by the queries.
   * Each table keeps its rows' file and line, and every table's files are checked for changes before each answer.
   */
  private openTables(paths: unknown): { text: string; isError?: boolean } {
    if (!paths || typeof paths !== "object" || Array.isArray(paths)) {
      return { isError: true, text: `paths must be an object of table names and paths, e.g. {"invoices": "erp/invoices.csv", "payments": "bank/payments.csv"}.` };
    }
    const entries = Object.entries(paths as Record<string, unknown>);
    if (entries.length < 2) return { isError: true, text: `paths names ${entries.length} table${entries.length === 1 ? "" : "s"}: give two or more to join, or open one file with path.` };
    if (entries.length > MAX_TABLES) return { isError: true, text: `paths names ${entries.length} tables, more than ${MAX_TABLES}: join fewer at a time.` };
    for (const [n, p] of entries) {
      if (!TABLE_NAME.test(n)) return { isError: true, text: `Table name ${JSON.stringify(n)} is not usable in queries: use letters, digits and _, starting with a letter or _.` };
      if (typeof p !== "string" || !p.trim()) return { isError: true, text: `paths.${n} must be a path or a pattern.` };
    }
    const max = this.cfg.maxFiles ?? DEFAULT_MAX_FILES;
    const tables = new Map<string, JoinTable>();
    const all: UnionFile[] = [];
    let used = 0;
    for (const [name, raw] of entries) {
      const p = (raw as string).trim();
      let files: UnionFile[];
      const extra: string[] = [];
      if (isPattern(p) && "error" in resolveInRoots(this.cfg.roots, p)) {
        const found = expandPattern(this.cfg.roots, p, Math.max(1, max - all.length), LENS_EXTENSIONS, (q) => resolveInRoots(this.cfg.roots, q), this.cfg.discovery);
        if ("error" in found) return { isError: true, text: `${name}: ${found.error}` };
        files = found.files;
        extra.push(...found.incomplete);
      } else {
        const r = resolveInRoots(this.cfg.roots, p);
        if ("error" in r) return { isError: true, text: `${name}: ${r.error}` };
        const st = statSync(r.path);
        const shown = relative(this.cfg.roots.find((root) => !relative(root, r.path).startsWith("..")) ?? "", r.path).split(sep).join("/");
        files = [{ real: r.path, shown, size: st.size, mtimeMs: st.mtimeMs }];
      }
      const big = files.find((f) => f.size > this.cfg.maxFileBytes);
      if (big) return { isError: true, text: `${name}: ${big.shown} is ${big.size} bytes, above the limit of ${this.cfg.maxFileBytes} (--max-file-mb).` };
      const u = readColumns(name, files, {
        budgetBytes: this.cfg.maxMemoryBytes - used, readBytes: this.readBytes,
        stop: () => (this.hooks.cancelled?.() ? `Cancelled by the client while reading ${name}; nothing was opened.` : undefined),
      });
      if ("error" in u) {
        return { isError: true, text: u.stopped ? u.error : `The tables need more than --max-memory-mb once parsed (joins read their tables into memory): ${name} did not fit. Raise --max-memory-mb, or open fewer or smaller files.` };
      }
      if (!u.table.length) return { isError: true, text: `${name} (${p}) has no rows${u.incomplete ? ` (${u.incomplete})` : ""}.` };
      used += u.bytes;
      if (used * OPEN_PEAK_FACTOR + OPEN_PEAK_FIXED > this.cfg.maxMemoryBytes) return { isError: true, text: `The tables need more than --max-memory-mb once parsed (joins read their tables into memory): ${name} did not fit. Raise --max-memory-mb, or open fewer or smaller files.` };
      const incomplete = [...extra, ...(u.incomplete ? [u.incomplete] : [])].join("; ") || undefined;
      tables.set(name, { name, source: p, data: u.table, columns: u.columns, fileColumn: u.fileColumn, lineColumn: u.lineColumn, perFile: u.perFile, notes: u.notes, ...(incomplete ? { incomplete } : {}) });
      all.push(...files);
    }
    const names = [...tables.keys()];
    const key = createHash("sha256").update(entries.map(([n]) => `${n}\0${tables.get(n)!.perFile.map((f) => f.shown).join("\0")}`).join("\n")).digest("hex").slice(0, 16);
    const tool = `lens_open tables ${names.join(", ")}`;
    const fingerprint = all.map((f) => `${f.real}\0${f.size}\0${f.mtimeMs}`).join("\n");
    const summary = [...tables.values()].map((t) => ({ table: t.name, source: t.source, rows: t.data.length, columns: t.columns.length }));
    const incomplete = [...tables.values()].filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`).join("; ") || undefined;
    this.dropPrevious(tool, key, false);
    // 4.8: with --context-dir the entry is kept on disk as a record to reopen from (table names and sources, files'
    // sizes and times, no rows), so another lens process in the same session can answer on the handle
    const record: TablesRecord = { tables: summary.map((t) => ({ table: t.table, source: t.source })), files: all.map((f) => [f.real, f.size, f.mtimeMs]) };
    const { entry } = this.store.put(tool, key, record, summary, undefined, fingerprint, 0, undefined, used, incomplete ? { incomplete } : {});
    if (!this.store.get(entry.handle)) return { isError: true, text: `The tables could not be kept open within --max-memory-mb; raise it or open smaller files.` };
    this.multis.set(entry.handle, tables);
    this.multiBytes.set(entry.handle, used);
    this.unions.set(entry.handle, all);
    const lines = [`JDogo tables handle: ${entry.handle} (v${entry.version}, ${names.length} tables: ${names.join(", ")})`];
    for (const t of tables.values()) {
      const files = t.perFile.length === 1 ? t.perFile[0].shown : `${t.perFile.length} files matching ${t.source}`;
      lines.push(`${t.name}: ${files}, ${t.data.length} rows. Schema: ${compactFieldTypes(t.data.rows(0, 200))}`);
      if (t.incomplete) lines.push(`  Incomplete: ${t.incomplete}. Answers say so instead of "passed".`);
      if (t.notes.length) lines.push(`  Note: ${t.notes.join("; ")}.`);
      const dates = dateRangesOf(t.data);
      if (dates) lines.push(`  Dates: ${dates}.`);
    }
    const keys = likelyKeys([...tables.values()], 4);
    if (keys.length) lines.push(`Likely join keys: ${keys.map((k) => `${k.left} = ${k.right} (${k.matching})`).join("; ")}.`);
    const k = keys[0];
    const example = k ? `count from ${k.left.split(".")[0]} join ${k.right.split(".")[0]} on ${k.right} = ${k.left}` : `count from ${names[0]} join ${names[1]} on ${names[1]}.<key> = ${names[0]}.<key>`;
    lines.push(`Ask with a query naming the join, e.g. '${example}' (left join keeps unmatched rows; columns as table.column). Answers count unmatched rows, duplicate and null keys.`);
    lines.push(`To sum a table per key before joining (balances): '... left join totals(payments) on payments.invoice_id = invoices.id' (one row per key, number columns summed, _rows; 0 when none). Also 'unmatched payments vs invoices on payments.invoice_id = invoices.id' and 'duplicates payments on id'.`);
    return { text: lines.join("\n") };
  }

  private describeTables(handle: string, tables: Map<string, JoinTable>): Record<string, unknown> {
    return {
      protocol: "jcp/1.0", handle, kind: "tables",
      tables: [...tables.values()].map((t) => ({
        name: t.name, source: t.source, rows: t.data.length, files: t.perFile, columns: t.columns,
        schema: compactFieldTypes(t.data.rows(0, 200)), ...(t.incomplete ? { incomplete: t.incomplete } : {}),
      })),
      likely_keys: likelyKeys([...tables.values()]),
      capabilities: ["query", "describe", "release"],
      query: "count | sum(t.col) | top N group by t.col with ... then from a [left] join b on b.key = a.key [and ...], then where ...",
    };
  }

  /** 4.5A: every file matching a pattern, read into one in-memory handle with each row's file and line. */
  private openUnion(pattern: string): { text: string; isError?: boolean } {
    const max = this.cfg.maxFiles ?? DEFAULT_MAX_FILES;
    const found = expandPattern(this.cfg.roots, pattern, max, LENS_EXTENSIONS, (p) => resolveInRoots(this.cfg.roots, p), this.cfg.discovery);
    if ("error" in found) return { isError: true, text: found.error };
    const big = found.files.find((f) => f.size > this.cfg.maxFileBytes);
    if (big) return { isError: true, text: `${big.shown} is ${big.size} bytes, above the limit of ${this.cfg.maxFileBytes} (--max-file-mb).` };
    // in memory when the rows fit (as for one file), else read from disk: one index per file, one memory budget
    const total = found.files.reduce((n, f) => n + f.size, 0);
    const predicted = found.files.reduce((n, f) => n + (streamKind(f.real) ? this.predictParsedBytes(f.real, f.size) : f.size), 0);
    if (this.cfg.streamUnions || total > this.cfg.maxMemoryBytes || predicted > this.cfg.maxMemoryBytes) {
      return this.openStreamedUnion(pattern, found, `the files (${total} bytes) need more than --max-memory-mb once parsed`);
    }
    const u = readUnion(found.files, this.cfg.maxMemoryBytes, estimateRowBytes, (done, n) => {
      if (this.hooks.cancelled?.()) return `Cancelled by the client after reading ${done} of ${n} files matching ${pattern}; nothing was opened.`;
      this.hooks.progress?.(done, n, "files");
      return undefined;
    });
    if ("error" in u && u.stopped) return { isError: true, text: u.error };
    if ("error" in u) return this.openStreamedUnion(pattern, found, "the files' rows need more than --max-memory-mb once parsed");
    // a search that may have missed files: every answer says incomplete
    if (found.incomplete.length) u.incomplete = [...found.incomplete, ...(u.incomplete ? [u.incomplete] : [])].join("; ");
    if (!u.rows.length) return { isError: true, text: `The files matching ${pattern} have no rows${u.incomplete ? ` (${u.incomplete})` : ""}.` };
    const memBytes = Math.max(u.textBytes, estimateRowBytes(u.rows));
    if (memBytes > this.cfg.maxMemoryBytes) {
      return this.openStreamedUnion(pattern, found, "the files' rows need more than --max-memory-mb once parsed");
    }
    const key = createHash("sha256").update(found.files.map((f) => f.real).join("\0")).digest("hex").slice(0, 16);
    const tool = `lens_open ${pattern}`;
    const fingerprint = found.files.map((f) => `${f.real}\0${f.size}\0${f.mtimeMs}`).join("\n");
    // opening the same pattern again keeps its handle (a new version), as opening the same file does
    this.dropPrevious(tool, key, false);
    const { entry } = this.store.put(tool, key, u.rows, u.rows, undefined, fingerprint, Math.round(u.textBytes / 4), undefined, memBytes,
      { ...this.recordOpts({ pattern }, found.files), incomplete: u.incomplete });
    if (!this.store.get(entry.handle)) {
      return { isError: true, text: `The files matching ${pattern} could not be kept open within --max-memory-mb; raise it or use a narrower pattern.` };
    }
    this.unions.set(entry.handle, found.files);
    const lines = [formatLazyHandle(entry, "readable"), ...filesLines(u)];
    const notes = [...found.notes, ...u.notes];
    if (u.incomplete) lines.push(`Incomplete: ${u.incomplete}. Answers say so instead of "passed".`);
    if (notes.length) lines.push(`Note: ${notes.join("; ")}.`);
    return { text: lines.join("\n") };
  }

  /** A pattern whose files do not fit in memory: each file indexed (row offsets and lines), rows read from disk. */
  private openStreamedUnion(pattern: string, found: { files: UnionFile[]; notes: string[]; incomplete: string[] }, why: string): { text: string; isError?: boolean } {
    const json = found.files.find((f) => !streamKind(f.real));
    if (json) {
      return { isError: true, text: `The files matching ${pattern} need more than --max-memory-mb, so they are read from disk, and ${json.shown} is JSON, which cannot be read row by row. Save it as JSONL, leave it out of the pattern, or raise --max-memory-mb.` };
    }
    const key = createHash("sha256").update(found.files.map((f) => f.real).join("\0")).digest("hex").slice(0, 16);
    const tool = `lens_open ${pattern}`;
    // the same files, none changed, already open from disk: the same handle, without reading them again
    const prev = this.store.getByCall(tool, key);
    const prevFiles = prev && this.streams.has(prev.handle) ? this.unions.get(prev.handle) : undefined;
    const card = prev && this.unionCards.get(prev.handle);
    if (prev && prevFiles && card && this.store.get(prev.handle) && !changedFiles(prevFiles).length &&
        prevFiles.length === found.files.length && prevFiles.every((f, i) => f.real === found.files[i].real && f.size === found.files[i].size && f.mtimeMs === found.files[i].mtimeMs)) {
      return { text: card };
    }
    const budget = this.cfg.maxMemoryBytes;
    const deadline = Date.now() + this.timeoutSeconds * 1000;
    let used = 0, done = 0;
    const members: { t: StreamedTable; shown: string; lines: Uint32Array }[] = [];
    const failed: { shown: string; error: string }[] = [];
    for (const f of found.files) {
      // checked between files: indexing one file is a single pass that is not interrupted
      if (this.hooks.cancelled?.()) {
        return { isError: true, text: `Cancelled by the client after indexing ${done} of ${found.files.length} files matching ${pattern}; nothing was opened.` };
      }
      this.hooks.progress?.(done, found.files.length, "files");
      if (Date.now() > deadline) {
        return { isError: true, text: `Stopped reading the files matching ${pattern} after ${this.timeoutSeconds} s (--query-timeout-seconds), ${done} of ${found.files.length} files indexed; nothing was opened. Use a narrower pattern or raise --query-timeout-seconds.` };
      }
      done++;
      let t: StreamedTable;
      try {
        t = indexTable(f.real, streamKind(f.real)!, { maxIndexBytes: Math.max(8, budget - used), readBytes: this.readBytes });
      } catch (e) {
        if (e instanceof IndexLimitError) {
          return { isError: true, text: `The files matching ${pattern} have too many rows to read from disk within --max-memory-mb (the row index of all of them, 12 bytes a row, must fit). Use a narrower pattern or raise --max-memory-mb.` };
        }
        failed.push({ shown: f.shown, error: (e as Error).message });
        continue;
      }
      const lines = rowLines(t, this.readBytes);
      used += t.indexBytes + lines.byteLength;
      if (used > budget) {
        return { isError: true, text: `The files matching ${pattern} have too many rows to read from disk within --max-memory-mb (the row index of all of them, 12 bytes a row, must fit). Use a narrower pattern or raise --max-memory-mb.` };
      }
      members.push({ t, shown: f.shown, lines });
    }
    const su = streamedUnion(pattern, members, failed);
    const incomplete = [...found.incomplete, ...(su.incomplete ? [su.incomplete] : [])].join("; ") || undefined;
    if (incomplete) su.table.incomplete = incomplete; else delete su.table.incomplete;
    if (!su.table.rowCount) return { isError: true, text: `The files matching ${pattern} have no rows${incomplete ? ` (${incomplete})` : ""}.` };
    this.dropPrevious(tool, key, true);
    const sample = readRows(su.table, 0, 1);
    const memBytes = su.table.indexBytes + estimateRowBytes(sample) + 1024;
    const fingerprint = found.files.map((f) => `${f.real}\0${f.size}\0${f.mtimeMs}`).join("\n");
    const { entry } = this.store.put(tool, key, sample, sample, undefined, fingerprint, Math.round(su.table.size / 4), undefined, memBytes, { ...this.recordOpts({ pattern }, found.files), incomplete });
    if (!this.store.get(entry.handle)) {
      return { isError: true, text: `The files matching ${pattern} could not be kept open within --max-memory-mb; raise it or use a narrower pattern.` };
    }
    this.streams.set(entry.handle, su.table);
    this.unions.set(entry.handle, found.files);
    let sampleText: string;
    try { sampleText = encodeVerbatim(sample); } catch { sampleText = JSON.stringify(sample); }
    const lines = [
      `JDogo Lazy Context Handle: ${entry.handle} (jcp/1.0 v1 tool=${tool} rows=${su.table.rowCount} streamed)`,
      `Schema: ${su.table.fieldTypes}`,
      `Sample(1/${su.table.rowCount}): ${sampleText}`,
      `Streamed from disk because ${why}: every op except diff works, reading the rows it needs.`,
      `Use \`jdogo_ctx\` (handle="${entry.handle}", op=${STREAMED_OPS.join("|")}).`,
      ...filesLines(su),
    ];
    if (incomplete) lines.push(`Incomplete: ${incomplete}. Answers say so instead of "passed".`);
    const notes = [...found.notes, ...su.notes];
    if (notes.length) lines.push(`Note: ${notes.join("; ")}.`);
    this.unionCards.set(entry.handle, lines.join("\n"));
    return { text: lines.join("\n") };
  }

  /** Drops an earlier handle of the same file when it is of the other kind (streamed or in memory) or streamed. */
  private dropPrevious(tool: string, key: string, streamedNext: boolean): void {
    const prev = this.store.getByCall(tool, key);
    if (prev && (streamedNext || this.streams.has(prev.handle))) {
      this.store.release(prev.handle);
      this.streams.delete(prev.handle);
      this.unions.delete(prev.handle);
      this.unionCards.delete(prev.handle);
      this.multis.delete(prev.handle); this.multiBytes.delete(prev.handle);
    }
  }

  private open(p: string): { text: string; isError?: boolean } {
    const r = resolveInRoots(this.cfg.roots, p);
    if ("error" in r) return { isError: true, text: r.error };
    const size = statSync(r.path).size;
    if (size > this.cfg.maxFileBytes) {
      return { isError: true, text: `File is ${size} bytes, above the limit of ${this.cfg.maxFileBytes} (--max-file-mb).` };
    }
    const shown = relative(this.cfg.roots.find((root) => !relative(root, r.path).startsWith("..")) ?? "", r.path).split(sep).join("/");
    const key = createHash("sha256").update(r.path).digest("hex").slice(0, 16);
    const tool = `lens_open ${shown}`;
    const kind = streamKind(r.path);
    if (size > this.cfg.maxMemoryBytes) {
      if (!kind) {
        return { isError: true, text: `${p} is ${size} bytes, more than the memory for open files (${this.cfg.maxMemoryBytes} bytes, --max-memory-mb), and a JSON file cannot be read from disk row by row. Save it as JSONL (one object per line) or raise --max-memory-mb.` };
      }
      return this.openStreamed(r.path, p, tool, key, kind, `the file (${size} bytes) is bigger than --max-memory-mb`);
    }
    // a CSV, TSV or JSONL file whose rows would not fit once parsed goes to disk before it is read whole: parsing
    // holds the text, the cells and the rows at once, so a file that does not fit must not be parsed to find out
    if (kind && this.predictParsedBytes(r.path, size) > this.cfg.maxMemoryBytes) {
      return this.openStreamed(r.path, p, tool, key, kind, `its rows need more than --max-memory-mb once parsed`);
    }
    const inMemory = this.openInMemory(r.path, p, tool, key, size);
    if (inMemory !== "too big") return inMemory;
    if (!kind) {
      return { isError: true, text: `${p} needs more than ${this.cfg.maxMemoryBytes} bytes once parsed, more than the memory for open files (--max-memory-mb), and a JSON file cannot be read from disk row by row. Save it as JSONL or raise --max-memory-mb.` };
    }
    return this.openStreamed(r.path, p, tool, key, kind, `its rows need more than --max-memory-mb once parsed`);
  }

  /**
   * The memory an in-memory handle of the whole file would take at its peak, from its first MiB: the text, plus five
   * times the estimate of the parsed rows. Measured (scripts/benchmark-lens-large.js, 100,000 rows): rows estimated at
   * 42 MB peaked at 150 MB more than an idle process while parsed and 210 MB more once queried. 0 for a file of at
   * most a MiB, which is parsed.
   */
  private predictParsedBytes(path: string, size: number): number {
    if (size <= SAMPLE_BYTES) return 0;
    const fd = openSync(path, "r");
    let text: string;
    try {
      const buf = Buffer.alloc(SAMPLE_BYTES);
      const n = readSync(fd, buf, 0, SAMPLE_BYTES, 0);
      const cut = buf.lastIndexOf(10, n - 1);
      if (cut <= 0) return 0;
      text = buf.toString("utf8", 0, cut + 1);
    } finally {
      closeSync(fd);
    }
    let rows;
    try { rows = rowsFromFile(path, text).rows; } catch { return 0; } // a quoted newline at the cut: parse the file
    if (!rows.length) return 0;
    const perByte = estimateRowBytes(rows) / Buffer.byteLength(text);
    return size + IN_MEMORY_PEAK * perByte * size;
  }

  /** The 4.1 path: the whole file parsed into the store. "too big" when the parsed rows do not fit. */
  private openInMemory(path: string, p: string, tool: string, key: string, size: number): { text: string; isError?: boolean } | "too big" {
    let parsed;
    const text = readFileSync(path, "utf8");
    try {
      parsed = rowsFromFile(path, text);
    } catch (e) {
      return { isError: true, text: `Cannot read ${p} as a table: ${(e as Error).message}` };
    }
    if (!parsed.rows.length) return { isError: true, text: `${p} has no rows.` };
    const memBytes = Math.max(size, estimateRowBytes(parsed.rows));
    if (memBytes > this.cfg.maxMemoryBytes) return "too big";
    // counting tokens is slow and memory-hungry (a 2 MB CSV took 5 s and 200 MB more); past 200,000 characters an
    // estimate (4 characters per token) is enough for the report
    const tokens = text.length <= EXACT_TOKEN_CHARS ? countTokens(text) : Math.round(text.length / 4);
    this.dropPrevious(tool, key, false);
    const { entry } = this.store.put(tool, key, parsed.rows, parsed.rows, undefined, text, tokens, undefined, memBytes, { incomplete: parsed.incomplete, handle: this.reopening });
    // never hand out a handle that cannot answer: the store may have had to drop it to stay within its budget
    if (!this.store.get(entry.handle)) {
      return { isError: true, text: `${p} could not be kept open within --max-memory-mb; raise it or open a smaller file.` };
    }
    const lines = [formatLazyHandle(entry, "readable")];
    if (parsed.note) lines.push(`Note: ${parsed.note}.`);
    return { text: lines.join("\n") };
  }

  /** A handle whose rows stay in the file: one pass indexes it, operations read the rows they need. */
  private openStreamed(path: string, p: string, tool: string, key: string, kind: StreamKind, why: string): { text: string; isError?: boolean } {
    this.dropPrevious(tool, key, true);
    let t: StreamedTable;
    try {
      t = indexTable(path, kind, { maxIndexBytes: this.cfg.maxMemoryBytes, readBytes: this.readBytes });
    } catch (e) {
      if (e instanceof IndexLimitError) {
        return { isError: true, text: `${p} has too many rows to stream within --max-memory-mb: ${e.message} (8 bytes a row). Raise --max-memory-mb.` };
      }
      return { isError: true, text: `Cannot read ${p} as a table: ${(e as Error).message}` };
    }
    if (!t.rowCount) return { isError: true, text: `${p} has no rows.` };
    const sample = readRows(t, 0, 1);
    const memBytes = t.indexBytes + estimateRowBytes(sample) + 1024;
    const fingerprint = `${path}\0${t.size}\0${t.mtimeMs}`;
    const { entry } = this.store.put(tool, key, sample, sample, undefined, fingerprint, Math.round(t.size / 4), undefined, memBytes, this.recordOpts({ path: p }, [{ real: path, size: t.size, mtimeMs: t.mtimeMs }]));
    if (!this.store.get(entry.handle)) {
      return { isError: true, text: `${p} could not be kept open within --max-memory-mb; raise it or open a smaller file.` };
    }
    this.streams.set(entry.handle, t);
    let sampleText: string;
    try { sampleText = encodeVerbatim(sample); } catch { sampleText = JSON.stringify(sample); }
    const ops = STREAMED_OPS.join("|");
    const lines = [
      `JDogo Lazy Context Handle: ${entry.handle} (jcp/1.0 v1 tool=${tool} rows=${t.rowCount} streamed)`,
      `Schema: ${t.fieldTypes}`,
      `Sample(1/${t.rowCount}): ${sampleText}`,
      `Streamed from disk because ${why}: every op except diff works, reading the rows it needs.`,
      `Use \`jdogo_ctx\` (handle="${entry.handle}", op=${ops}).`,
    ];
    if (t.notes.length) lines.push(`Note: ${t.notes.join("; ")}.`);
    return { text: lines.join("\n") };
  }
}

export function parseLensArgs(args: string[]): LensConfig | string {
  const roots: string[] = [];
  let maxFileMb = DEFAULT_MAX_FILE_MB, maxMemMb = DEFAULT_MAX_MEMORY_MB, contextDir: string | undefined, sessionId: string | undefined;
  let maxFiles = DEFAULT_MAX_FILES, queryTimeoutSeconds = DEFAULT_QUERY_TIMEOUT_SECONDS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i], v = args[i + 1];
    if (a === "--root" && v) { roots.push(v); i++; }
    else if (a === "--max-file-mb" && v && Number(v) > 0) { maxFileMb = Number(v); i++; }
    else if (a === "--max-memory-mb" && v && Number(v) > 0) { maxMemMb = Number(v); i++; }
    else if (a === "--context-dir" && v) { contextDir = v; i++; }
    else if (a === "--max-files" && v && Number.isInteger(Number(v)) && Number(v) > 0) { maxFiles = Number(v); i++; }
    else if (a === "--query-timeout-seconds" && v && Number(v) > 0) { queryTimeoutSeconds = Number(v); i++; }
    else if (a === "--session-id" && v && /^[A-Za-z0-9_.-]{1,64}$/.test(v)) { sessionId = v; i++; }
    else if (/^--(refresh-(tools|policy|read-only|rate-limit|timeout-seconds)|freshness-info|clock-file)(=|$)/.test(a)) {
      // 4.4: refreshing file-backed handles (replaced or half-written files, schema changes, moved links) needs its
      // own design; lens handles are not refreshed in this release.
      return `Unsupported operation: ${a.split("=")[0]} does not apply to lens. Lens file handles are not refreshed in 4.4; open the file again with lens_open for current contents.`;
    }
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
  return { roots: real, maxFileBytes: maxFileMb * 1024 * 1024, maxMemoryBytes: maxMemMb * 1024 * 1024, contextDir, sessionId, maxFiles, queryTimeoutSeconds };
}

export const LENS_USAGE = `Usage: jdogo-mcp-proxy lens --root <folder> [--root <folder> ...] [options]

An MCP server (stdio) that opens CSV, TSV, JSON and JSONL files as JDogo handles: the agent sees the columns and one
sample row and asks exact questions with jdogo_ctx. Read-only; only files under the --root folders.

  --root <folder>        A folder the agent may read from (repeatable)
  --max-file-mb <N>      Largest file to open (default: ${DEFAULT_MAX_FILE_MB})
  --max-memory-mb <N>    Memory for open files (default: ${DEFAULT_MAX_MEMORY_MB}); the least recently used are closed first.
                         A CSV, TSV or JSONL file that does not fit is read from disk instead (every op but diff)
  --max-files <N>        Most files one pattern (path: "logs/*.jsonl") may open as one table (default: ${DEFAULT_MAX_FILES})
  --query-timeout-seconds <N>  Longest a query on a file read from disk may run, and the reading of a pattern's
                         files (default: ${DEFAULT_QUERY_TIMEOUT_SECONDS}); past it nothing is answered
  --context-dir <path>   Keep handles on disk; --session-id <id> to reuse them after a restart
`;

/** Progress notifications at most this often per request (the first one is sent at once). */
const PROGRESS_EVERY_MS = 250;

type Id = string | number;
interface Pending { seq: number; id: Id; method: string; params: Record<string, unknown>; progressToken?: string | number; cancelled?: boolean; last?: number }
type FromWorker = { seq: number; progress: number; total: number; unit: string } | { seq: number; result?: unknown; error?: { code: number; message: string } };

/**
 * Runs the server on stdin/stdout until stdin closes.
 *
 * The files and handles live in a worker thread, so this thread keeps reading requests while a long query runs: it
 * answers ping, drops a queued call the client cancelled, sets the cancel flag the running call checks between runs
 * of rows (MCP notifications/cancelled), and forwards progress (MCP notifications/progress). Calls run one at a time,
 * in the order they came.
 */
export function runLens(args: string[]): number {
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(LENS_USAGE); return 0; }
  const cfg = parseLensArgs(args);
  if (typeof cfg === "string") { process.stderr.write(`Error: ${cfg}\n\n${LENS_USAGE}`); return 1; }
  const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
  // the seq of the call the client cancelled; the worker compares it with the call it is running
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const queue: Pending[] = [];
  let running: Pending | null = null;
  let seq = 0;
  let closing = false;
  let worker: Worker;

  const start = () => {
    // the worker gets this process's heap limit, so --max-old-space-size bounds the files it holds
    const heapMb = Math.floor(getHeapStatistics().heap_size_limit / (1024 * 1024));
    worker = new Worker(__filename, { workerData: { jdogoLens: true, args, flag: flag.buffer }, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
    worker.on("message", (m: FromWorker) => {
      const r = running;
      if (!r || m.seq !== r.seq) return;
      if ("progress" in m) {
        // MCP: progress only for a request that asked for it, and always increasing
        if (r.progressToken === undefined || r.cancelled || (r.last !== undefined && m.progress <= r.last)) return;
        r.last = m.progress;
        send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: r.progressToken, progress: m.progress, total: m.total, message: `read ${m.progress} of ${m.total} ${m.unit}` } });
        return;
      }
      running = null;
      // MCP: no response to a cancelled request
      if (!r.cancelled) send(m.error ? { jsonrpc: "2.0", id: r.id, error: m.error } : { jsonrpc: "2.0", id: r.id, result: m.result });
      next();
    });
    worker.on("error", (e) => stopped(`lens stopped: ${e.message}`));
    worker.on("exit", (code) => { if (!closing) stopped(`lens stopped (exit ${code})`); });
  };
  // the worker died: say so to every waiting request, then start a new one (open handles are gone)
  const stopped = (why: string) => {
    for (const r of [running, ...queue.splice(0)]) {
      if (r && !r.cancelled) send({ jsonrpc: "2.0", id: r.id, error: { code: -32603, message: `${why}; open files again with lens_open` } });
    }
    running = null;
    if (!closing) start();
  };
  const next = () => {
    if (!running && queue.length) {
      running = queue.shift()!;
      worker.postMessage({ seq: running.seq, method: running.method, params: running.params, progress: running.progressToken !== undefined });
    }
    if (closing && !running && !queue.length) void worker.terminate();
  };
  const sameId = (a: unknown, b: unknown) => typeof a === typeof b && a === b;

  start();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let m: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try { m = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    if (m === null || typeof m !== "object") return;
    if (m.method === "notifications/cancelled") {
      const target = m.params?.requestId;
      const i = queue.findIndex((q) => sameId(q.id, target));
      if (i >= 0) queue.splice(i, 1);
      else if (running && sameId(running.id, target)) { running.cancelled = true; Atomics.store(flag, 0, running.seq); }
      return;
    }
    if (m.id === undefined || m.id === null) return; // other notifications
    const id = m.id as Id;
    switch (m.method) {
      case "initialize":
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: (m.params?.protocolVersion as string) || "2025-06-18", capabilities: { tools: {} },
          serverInfo: { name: "jdogo-lens", version: require("../package.json").version },
          // round 21: agy has the model read this before any call; one-call answers save it a turn per question
          instructions: new Lens(cfg).instructions(),
        } });
        return;
      // answered at once, even while a call runs: the client can tell the server is alive
      case "ping": send({ jsonrpc: "2.0", id, result: {} }); return;
      default: {
        // in order with the calls before it, so answers come back in the order asked
        const params = m.params ?? {};
        const meta = params._meta as { progressToken?: unknown } | undefined;
        const token = meta && (typeof meta.progressToken === "string" || typeof meta.progressToken === "number") ? meta.progressToken : undefined;
        queue.push({ seq: ++seq, id, method: String(m.method), params, progressToken: token });
        next();
      }
    }
  });
  rl.on("close", () => { closing = true; next(); });
  return 0;
}

/** The worker thread of runLens: one Lens, one call at a time. */
function lensWorker(): void {
  const cfg = parseLensArgs(workerData.args as string[]) as LensConfig;
  const lens = new Lens(cfg);
  const flag = new Int32Array(workerData.flag as SharedArrayBuffer);
  parentPort!.on("message", (m: { seq: number; method: string; params: Record<string, unknown>; progress: boolean }) => {
    if (m.method === "tools/list") { parentPort!.postMessage({ seq: m.seq, result: { tools: lens.tools() } }); return; }
    if (m.method !== "tools/call") { parentPort!.postMessage({ seq: m.seq, error: { code: -32601, message: `Method not found: ${m.method}` } }); return; }
    let last = 0;
    const hooks: LensCallHooks = {
      cancelled: () => Atomics.load(flag, 0) === m.seq,
      progress: m.progress ? (done, total, unit) => {
        const now = Date.now();
        if (last && now - last < PROGRESS_EVERY_MS) return;
        last = now;
        parentPort!.postMessage({ seq: m.seq, progress: done, total, unit });
      } : undefined,
    };
    let r: { text: string; isError?: boolean };
    try { r = lens.call(String(m.params.name ?? ""), (m.params.arguments as Record<string, unknown>) ?? {}, hooks); }
    catch (e) { r = { isError: true, text: `lens error: ${(e as Error).message}` }; }
    const text = compactForModel(String(m.params.name ?? ""), r.text, r.isError, lens.oneTool());  // shorter for a model to read (lens-compact.ts)
    parentPort!.postMessage({ seq: m.seq, result: { content: toContent(text), ...(r.isError ? { isError: true } : {}) } });
  });
}

if (!isMainThread && workerData && (workerData as { jdogoLens?: boolean }).jdogoLens) lensWorker();

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** "issued 2026-01-01..2026-12-31, paid_at ..." for the columns whose every value is an ISO date or time; "" when none. */
/** dateRanges over a column table, a column at a time: the same text as over its rows. */
export function dateRangesOf(t: ColumnTable): string {
  const out: string[] = [];
  for (const c of t.allColumns) {
    if (c.startsWith("_")) continue;
    const read = t.column(c);
    let lo: string | undefined, hi = "", ok = true;
    for (let r = 0; r < t.length && ok; r++) {
      const v = read(r);
      if (v === null || v === undefined || v === "") continue;
      if (typeof v !== "string" || !ISO_DATE.test(v)) { ok = false; break; }
      if (lo === undefined) { lo = hi = v; } else { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (ok && lo !== undefined) out.push(`${c} ${lo}..${hi}`);
  }
  return out.join(", ");
}

export function dateRanges(rows: Record<string, unknown>[]): string {
  const cols = new Map<string, { lo: string; hi: string } | null>();
  for (const r of rows) {
    for (const [c, v] of Object.entries(r)) {
      if (c.startsWith("_") || v === null || v === undefined || v === "") continue;
      const cur = cols.get(c);
      if (cur === null) continue;
      if (typeof v !== "string" || !ISO_DATE.test(v)) { cols.set(c, null); continue; }
      if (!cur) cols.set(c, { lo: v, hi: v });
      else { if (v < cur.lo) cur.lo = v; if (v > cur.hi) cur.hi = v; }
    }
  }
  return [...cols].filter(([, r]) => r).map(([c, r]) => `${c} ${r!.lo}..${r!.hi}`).join(", ");
}
