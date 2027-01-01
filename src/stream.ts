// Lens handles for files bigger than --max-memory-mb: the rows stay in the file. One pass builds an index (the byte
// offset where each row starts, the column types, the schema), then a row or a run of rows is read from disk when
// an operation needs it. Rows read this way are the same values an in-memory handle holds (see table.ts).
import { addBuckets, bucketQuery, emptyStats, withBuckets } from "./buckets";
import { runSpelled } from "./spellings";
import { closeSync, fstatSync, openSync, readSync, statSync } from "fs";
import { encode } from "jdogo";
import { runCompute, verifyResult } from "jdogo/compute";
import { DistinctAccumulator, ExactTotal, GroupAccumulator, GroupSpec, UngroupableError, groupSpec, parses, pickGroups, tieAnswer } from "./aggregate";
import { encodeVerbatim } from "jdogo/prompt";
import { LONG_WHOLE_TEXT, VirtualToolResult, groupKey, groupsShown, incompleteReasons, multiGroup, normalizeQueryExpr, qualifyVerification, queryRows, withGroupTuples } from "./context";
import { ColumnKind, ColumnKinds, estimateOneRowBytes, longNote, parseDelimited, quoteLongNumbers, raggedNote, typeRow, typedCell, uniqueColumns, EXACT_DIGITS } from "./table";

export type StreamKind = "csv" | "tsv" | "jsonl";

export interface StreamedTable {
  path: string;
  kind: StreamKind;
  /** Size and modification time when indexed: a read refuses a file that changed since. */
  size: number;
  mtimeMs: number;
  /** offsets[i] is where row i starts; offsets[rowCount] is the end of the file. */
  offsets: Float64Array;
  rowCount: number;
  /** CSV: the header's (unique) column names; JSONL: every key seen, in first-seen order. */
  columns: string[];
  /** CSV only: each column's type. */
  kinds?: ColumnKind[];
  /** One field:type per column, as compactFieldTypes gives it for the same rows in memory. */
  fieldTypes: string;
  notes: string[];
  /** Why the rows are not the whole file (lines that could not be read); query results then say incomplete. */
  incomplete?: string;
  /** Memory the handle keeps (the offsets), charged against --max-memory-mb. */
  indexBytes: number;
  /** 4.5A: a table over several files, read from each in turn (offsets, kind and kinds are then unused). */
  union?: StreamedUnion;
  /** 4.5D: a view adding derived columns (time buckets) to the rows of another table as they are read. */
  derive?: StreamedDerive;
  /** 4.6: rows made as they are read (the rows of a join), never held all at once. */
  virtual?: { read(from: number, to: number, cols?: string[]): Record<string, unknown>[] };
}

export interface StreamedDerive {
  base: StreamedTable;
  /** The columns the view adds. */
  columns: string[];
  /** The base columns they are computed from: read whenever a derived column is asked for. */
  sources: string[];
  /** The rows with the derived columns added; start is the first row's number (0: a new pass over the rows). */
  map: (rows: Record<string, unknown>[], start: number) => Record<string, unknown>[];
}

/** The base columns to read for the columns asked of a view (all when none are named). */
function deriveCols(d: StreamedDerive, cols?: string[]): string[] | undefined {
  if (!cols) return undefined;
  const asked = cols.filter((c) => !d.columns.includes(c));
  const need = cols.some((c) => d.columns.includes(c)) ? [...asked, ...d.sources.filter((s) => !asked.includes(s))] : asked;
  return need.filter((c) => d.base.columns.includes(c));
}

/** A view's rows: derived columns added, and only the columns asked kept. */
function deriveRows(d: StreamedDerive, rows: Record<string, unknown>[], start: number, cols?: string[]): Record<string, unknown>[] {
  const out = d.map(rows, start);
  if (!cols) return out;
  return out.map((r) => { const o: Record<string, unknown> = {}; for (const c of cols) if (c in r) o[c] = r[c]; return o; });
}

export interface UnionMember {
  t: StreamedTable;
  /** The file as the agent sees it (the value of the file column). */
  shown: string;
  /** The union row number of this file's first row. */
  start: number;
  /** lines[i]: the source line of the file's row i. */
  lines: Uint32Array;
}

export interface StreamedUnion {
  members: UnionMember[];
  /** Every column of every file, in first-seen order (a row lacking one has null there). */
  dataColumns: string[];
  fileColumn: string;
  lineColumn: string;
}

/** The members a range of union rows covers, each with its own from..to. */
function* memberRanges(u: StreamedUnion, from: number, to: number): Generator<{ m: UnionMember; a: number; b: number }> {
  for (const m of u.members) {
    const a = Math.max(0, from - m.start), b = Math.min(m.t.rowCount, to - m.start);
    if (b > a) yield { m, a, b };
  }
}

/** A member's rows as union rows: every asked column (null where the file lacks it), with its file and line. */
function unionRows(u: StreamedUnion, m: UnionMember, a: number, rows: Record<string, unknown>[], cols?: string[]): Record<string, unknown>[] {
  const want = cols ?? [...u.dataColumns, u.fileColumn, u.lineColumn];
  return rows.map((r, i) => {
    const o: Record<string, unknown> = {};
    for (const c of want) {
      if (c === u.fileColumn) o[c] = m.shown;
      else if (c === u.lineColumn) o[c] = m.lines[a + i];
      else o[c] = c in r ? r[c] : null;
    }
    return o;
  });
}

/** The columns to read from a member file for the asked union columns (the source columns are not in the file). */
const memberCols = (u: StreamedUnion, cols?: string[]) => cols?.filter((c) => c !== u.fileColumn && c !== u.lineColumn);

/**
 * The 1-based line where each row of an indexed file starts (\n, \r\n and \r each end a line), from one more pass over
 * its bytes. 4 bytes a row, charged with the index.
 */
export function rowLines(t: StreamedTable, readBytes: number): Uint32Array {
  const out = new Uint32Array(t.rowCount);
  const fd = openSync(t.path, "r");
  try {
    const buf = Buffer.alloc(readBytes);
    let line = 1, pos = 0, j = 0, pendingCR = false;
    while (j < t.rowCount) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      for (let k = 0; k < n && j < t.rowCount; k++) {
        const at = pos + k;
        while (j < t.rowCount && t.offsets[j] === at) out[j++] = line;
        if (j >= t.rowCount) break;
        const c = buf[k];
        if (pendingCR) { pendingCR = false; if (c === 10) continue; }
        if (c === 10) line++;
        else if (c === 13) { line++; pendingCR = true; }
      }
      pos += n;
    }
    while (j < t.rowCount) out[j++] = line;
  } finally {
    closeSync(fd);
  }
  return out;
}

export class IndexLimitError extends Error {}

export interface IndexOptions {
  /** Most bytes the offsets may take. */
  maxIndexBytes: number;
  /** Bytes read from the file at a time. */
  readBytes: number;
}

/** A growable list of row offsets that refuses to grow past maxBytes. */
class Offsets {
  arr = new Float64Array(1024);
  n = 0;
  constructor(private readonly maxBytes: number) {}
  push(v: number): void {
    if (this.n === this.arr.length) {
      const cap = Math.floor(this.maxBytes / 8);
      if (this.n >= cap) throw new IndexLimitError(`the index of row positions needs more than ${this.maxBytes} bytes`);
      const grown = new Float64Array(Math.min(this.arr.length * 2, cap));
      grown.set(this.arr);
      this.arr = grown;
    }
    this.arr[this.n++] = v;
  }
  /** The offsets with `end` appended, trimmed to size. */
  finish(end: number): Float64Array {
    const out = new Float64Array(this.n + 1);
    out.set(this.arr.subarray(0, this.n));
    out[this.n] = end;
    return out;
  }
}

/** Reads a file front to back, keeping the bytes from `pos` on in `buf` (buf[0] is file offset `base`). */
class Reader {
  buf: Buffer;
  base = 0;
  len = 0;
  pos = 0;
  eof = false;
  constructor(private readonly fd: number, readBytes: number) {
    this.buf = Buffer.alloc(readBytes);
  }
  /** Reads more bytes after the ones held, dropping those before pos; false at the end of the file. */
  more(): boolean {
    if (this.eof) return false;
    if (this.pos > 0) {
      this.buf.copyWithin(0, this.pos, this.len);
      this.base += this.pos;
      this.len -= this.pos;
      this.pos = 0;
    }
    if (this.len === this.buf.length) { // one record longer than the buffer
      const grown = Buffer.alloc(this.buf.length * 2);
      this.buf.copy(grown, 0, 0, this.len);
      this.buf = grown;
    }
    const n = readSync(this.fd, this.buf, this.len, this.buf.length - this.len, this.base + this.len);
    if (n === 0) { this.eof = true; return false; }
    this.len += n;
    return true;
  }
}

/** compactFieldTypes, fed one row at a time. */
class FieldTypes {
  private readonly cols = new Map<string, { types: string[]; seen: number; nulls: number }>();
  rows = 0;
  add(row: Record<string, unknown>): void {
    this.rows++;
    for (const k of Object.keys(row)) {
      let c = this.cols.get(k);
      if (!c) this.cols.set(k, (c = { types: [], seen: 0, nulls: 0 }));
      c.seen++;
      const v = row[k];
      if (v === null || v === undefined) { c.nulls++; continue; }
      const t = Array.isArray(v) ? "arr" : typeof v === "number" ? "num" : typeof v === "boolean" ? "bool" : typeof v === "object" ? "obj" : "str";
      if (!c.types.includes(t)) c.types.push(t);
    }
  }
  keys(): string[] {
    return [...this.cols.keys()];
  }
  toString(): string {
    return [...this.cols]
      .map(([k, c]) => (!c.types.length ? `${k}:null` : `${k}:${c.types.join("|")}${c.nulls || c.seen < this.rows ? "?" : ""}`))
      .join(",");
  }
}

/** The text of one CSV field as parseDelimited reads it (the quotes of a quoted field removed). */
function unquote(raw: string): string {
  if (raw.charCodeAt(0) !== 34) return raw;
  let out = "", j = 1;
  for (; j < raw.length; j++) {
    if (raw[j] === '"') {
      if (raw[j + 1] === '"') { out += '"'; j++; } else { j++; break; }
    } else out += raw[j];
  }
  return out + raw.slice(j);
}

function indexDelimited(path: string, kind: "csv" | "tsv", opts: IndexOptions): StreamedTable {
  const D = kind === "tsv" ? 9 : 44;
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    const rd = new Reader(fd, opts.readBytes);
    const offsets = new Offsets(opts.maxIndexBytes);
    const fs: number[] = [], fe: number[] = [], fq: boolean[] = [];
    let nf = 0;
    // Parses the record at rd.pos into fs/fe/fq; its end (after the line break), or -1 when more bytes are needed.
    const parseRecord = (): number => {
      const b = rd.buf, len = rd.len, eof = rd.eof;
      let i = rd.pos;
      nf = 0;
      for (;;) {
        const s = i;
        let quoted = false;
        if (i < len && b[i] === 34) {
          quoted = true;
          i++;
          for (;;) {
            if (i >= len) { if (!eof) return -1; throw new Error("unterminated quoted field"); }
            if (b[i] === 34) {
              if (i + 1 >= len && !eof) return -1;
              if (b[i + 1] === 34) { i += 2; continue; }
              i++;
              break;
            }
            i++;
          }
        }
        while (i < len && b[i] !== D && b[i] !== 10 && b[i] !== 13) i++;
        fs[nf] = s; fe[nf] = i; fq[nf] = quoted; nf++;
        if (i >= len) return eof ? i : -1;
        if (b[i] === D) { i++; continue; }
        if (b[i] === 13) {
          if (i + 1 >= len && !eof) return -1;
          return b[i + 1] === 10 ? i + 2 : i + 1;
        }
        return i + 1;
      }
    };
    const value = (k: number) => unquote(rd.buf.toString("latin1", fs[k], fe[k])); // for typing only: ASCII is enough
    rd.more();
    if (rd.len >= 3 && rd.buf[0] === 0xef && rd.buf[1] === 0xbb && rd.buf[2] === 0xbf) rd.pos = 3; // BOM
    let columns: string[] | undefined;
    let ck: ColumnKinds | undefined;
    let ragged = 0;
    for (;;) {
      if (rd.pos >= rd.len && !rd.more()) break;
      const end = parseRecord();
      if (end < 0) { rd.more(); continue; }
      const blank = nf === 1 && (fe[0] === fs[0] || (fq[0] && value(0) === ""));
      if (!blank) {
        if (!columns) {
          columns = uniqueColumns(parseDelimited(rd.buf.toString("utf8", rd.pos, end), kind === "tsv" ? "\t" : ",")[0] ?? []);
          ck = new ColumnKinds(columns);
        } else {
          offsets.push(rd.base + rd.pos);
          if (nf !== columns.length) ragged++;
          for (let k = 0; k < columns.length; k++) {
            if (k >= nf) ck!.observe(k, undefined);
            else if (!fq[k] && fe[k] === fs[k]) ck!.observe(k, "");
            else if (fq[k] || !ck!.settled(k)) ck!.observe(k, value(k));
          }
        }
      }
      rd.pos = end;
      if (rd.eof && rd.pos >= rd.len) break;
    }
    if (!columns || !ck) throw new Error("the file is empty");
    const kinds = ck.kinds();
    const notes: string[] = [];
    const misread = ragged ? raggedNote(ragged) : "";
    if (misread) notes.push(misread);
    const asText = ck.asText();
    if (asText.length) notes.push(`kept as text to stay exact (numbers with more than ${EXACT_DIGITS} significant digits or outside the 64-bit range): ${asText.join(", ")}`);
    const fieldTypes = columns
      .map((c, k) => (ck!.isEmpty(k) ? `${c}:null` : `${c}:${kinds[k] === "num" ? ck!.numberTypes(k) : kinds[k] === "bool" ? "bool" : "str"}${ck!.hasNull[k] ? "?" : ""}`))
      .join(",");
    const rowCount = offsets.n;
    const offs = offsets.finish(rd.base + rd.len);
    return { path, kind, size: st.size, mtimeMs: st.mtimeMs, offsets: offs, rowCount, columns, kinds, fieldTypes, notes, indexBytes: offs.byteLength, ...(misread ? { incomplete: misread } : {}) };
  } finally {
    closeSync(fd);
  }
}

/** One JSONL line as rowsFromFile reads it: the object, or null for a line that is not a JSON object. */
function parseJsonLine(line: string): { row: Record<string, unknown> | null; long: number } {
  try {
    const q = quoteLongNumbers(line);
    const v = JSON.parse(q.text);
    return { row: v && typeof v === "object" && !Array.isArray(v) ? v : null, long: q.count };
  } catch {
    return { row: null, long: 0 };
  }
}

function indexJsonLines(path: string, opts: IndexOptions): StreamedTable {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    const rd = new Reader(fd, opts.readBytes);
    const offsets = new Offsets(opts.maxIndexBytes);
    const types = new FieldTypes();
    let bad = 0, long = 0;
    for (;;) {
      if (rd.pos >= rd.len && !rd.more()) break;
      let nl = rd.buf.indexOf(10, rd.pos);
      if (nl < 0 || nl >= rd.len) {
        if (rd.more()) continue;
        nl = rd.len; // the last line, without a line break
      }
      const end = nl > rd.pos && rd.buf[nl - 1] === 13 ? nl - 1 : nl;
      const line = rd.buf.toString("utf8", rd.pos, end);
      if (line.trim()) {
        const got = parseJsonLine(line);
        long += got.long;
        if (got.row) {
          offsets.push(rd.base + rd.pos);
          types.add(got.row);
        } else bad++;
      }
      rd.pos = nl + 1;
    }
    const notes: string[] = [];
    const skipped = bad ? `${bad} line${bad === 1 ? " was" : "s were"} not JSON objects and ${bad === 1 ? "was" : "were"} skipped` : "";
    if (skipped) notes.push(skipped);
    if (long) notes.push(longNote(long));
    const offs = offsets.finish(rd.base + rd.len);
    return {
      path, kind: "jsonl", size: st.size, mtimeMs: st.mtimeMs, offsets: offs, rowCount: offsets.n,
      columns: types.keys(), fieldTypes: types.toString(), notes, indexBytes: offs.byteLength,
      ...(skipped ? { incomplete: skipped } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Builds the index of a CSV, TSV or JSONL file in one pass; throws IndexLimitError past opts.maxIndexBytes. */
export function indexTable(path: string, kind: StreamKind, opts: IndexOptions): StreamedTable {
  return kind === "jsonl" ? indexJsonLines(path, opts) : indexDelimited(path, kind, opts);
}

/** Rows from..to (exclusive), read from the file. Throws if the file changed since it was indexed. */
/** Rows of a virtual table made at a time. */
const VIRTUAL_BATCH = 10_000;

export function readRows(t: StreamedTable, from: number, to: number, cols?: string[]): Record<string, unknown>[] {
  from = Math.max(0, from);
  to = Math.min(t.rowCount, to);
  if (to <= from) return [];
  if (t.virtual) return t.virtual.read(from, to, cols);
  if (t.derive) return deriveRows(t.derive, readRows(t.derive.base, from, to, deriveCols(t.derive, cols)), from, cols);
  if (t.union) {
    const u = t.union, out: Record<string, unknown>[] = [];
    for (const { m, a, b } of memberRanges(u, from, to)) out.push(...unionRows(u, m, a, readRows(m.t, a, b, memberCols(u, cols)), cols));
    return out;
  }
  const st = statSync(t.path);
  if (st.size !== t.size || st.mtimeMs !== t.mtimeMs) {
    throw new Error(`${t.path} changed since it was opened; open it again with lens_open`);
  }
  const start = t.offsets[from], end = t.offsets[to];
  const buf = Buffer.alloc(end - start);
  const fd = openSync(t.path, "r");
  try {
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    closeSync(fd);
  }
  const text = buf.toString("utf8");
  let rows: Record<string, unknown>[];
  if (t.kind === "jsonl") {
    rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const r = parseJsonLine(line).row;
      if (!r) continue;
      if (cols) {
        const o: Record<string, unknown> = {};
        for (const k of cols) if (k in r) o[k] = r[k];
        rows.push(o);
      } else rows.push(r);
    }
  } else {
    const table = parseDelimited(text, t.kind === "tsv" ? "\t" : ",");
    if (cols) {
      // only the columns asked for, typed as the whole file's columns are
      const ks = cols.map((c) => t.columns.indexOf(c)).filter((k) => k >= 0);
      const kinds = t.kinds!;
      rows = table.map((r) => {
        const o: Record<string, unknown> = {};
        for (const k of ks) {
          const v = r[k];
          o[t.columns[k]] = typedCell(kinds[k], v);
        }
        return o;
      });
    } else rows = table.map((r) => typeRow(t.columns, t.kinds!, r));
  }
  if (rows.length !== to - from) throw new Error(`${t.path} changed since it was opened; open it again with lens_open`);
  return rows;
}

/** Rows from..to in runs of at most about maxBytes of file each (a single longer row is one run). */
export function* rowBatches(t: StreamedTable, from: number, to: number, maxBytes: number, cols?: string[]): Generator<{ start: number; rows: Record<string, unknown>[] }> {
  if (t.virtual) {
    const end = Math.min(t.rowCount, to);
    for (let j = Math.max(0, from); j < end; j += VIRTUAL_BATCH) yield { start: j, rows: t.virtual.read(j, Math.min(end, j + VIRTUAL_BATCH), cols) };
    return;
  }
  if (t.derive) {
    const d = t.derive;
    for (const b of rowBatches(d.base, from, to, maxBytes, deriveCols(d, cols))) yield { start: b.start, rows: deriveRows(d, b.rows, b.start, cols) };
    return;
  }
  if (t.union) {
    const u = t.union;
    for (const { m, a, b } of memberRanges(u, from, to)) {
      for (const batch of rowBatches(m.t, a, b, maxBytes, memberCols(u, cols))) {
        yield { start: m.start + batch.start, rows: unionRows(u, m, batch.start, batch.rows, cols) };
      }
    }
    return;
  }
  to = Math.min(t.rowCount, to);
  let j = Math.max(0, from);
  while (j < to) {
    let k = j + 1;
    while (k < to && t.offsets[k + 1] - t.offsets[j] <= maxBytes) k++;
    yield { start: j, rows: readRows(t, j, k, cols) };
    j = k;
  }
}

// ------------------------------------------------------------------ jdogo_ctx on a streamed handle

/** Most rows one runCompute call accepts (jdogo/compute MAX_DATASET_ROWS). */
export const COMPUTE_MAX_ROWS = 1_000_000;

export interface StreamOpContext {
  handle: string;
  tool: string;
  /** Most memory an operation may hold while it runs (the rows of a query): half of --max-memory-mb. */
  workBytes: number;
  /** Bytes of the file read at a time. */
  readBytes: number;
  ttlSeconds: number;
  mode: "readable" | "compact";
  /** When the operation must stop (Date.now() milliseconds), checked between runs of rows; none when absent. */
  deadline?: number;
  /** The seconds the deadline allows, for the message. */
  timeoutSeconds?: number;
  /** True once the client cancelled the request (MCP notifications/cancelled), checked between runs of rows. */
  cancelled?: () => boolean;
  /** Told how many of the rows have been read, between runs of rows (MCP progress notifications). */
  progress?: (done: number, total: number, unit: string) => void;
}

/** Thrown between runs of rows when the client cancelled the request: no partial answer is given. */
export class QueryCancelledError extends Error {}

/** Thrown between runs of rows when an operation passes its deadline: no partial answer is given. */
export class QueryTimeoutError extends Error {}

function checkDeadline(c: StreamOpContext, rowsRead: number, total: number): void {
  if (c.cancelled?.()) throw new QueryCancelledError(`cancelled by the client having read ${rowsRead} of ${total} rows; nothing was answered.`);
  c.progress?.(rowsRead, total, "rows");
  if (c.deadline !== undefined && Date.now() > c.deadline) {
    throw new QueryTimeoutError(`stopped after ${c.timeoutSeconds ?? "?"} s (--query-timeout-seconds) having read ${rowsRead} of ${total} rows; nothing was answered. Narrow the query with where, or raise --query-timeout-seconds.`);
  }
}

export const STREAMED_OPS = ["query", "lookup", "slice", "describe", "snapshot", "release"];

function getPath(r: Record<string, unknown>, path: string): unknown {
  if (!path.includes(".")) return r[path];
  let cur: unknown = r;
  for (const p of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !(p in (cur as object))) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/**
 * A CSV cell is a slice of the text of the run of rows it was read with, and keeps all that text in memory while it
 * is kept: values held past their run (query rows, lookup matches) are copied.
 */
function detach(v: unknown): unknown {
  return typeof v === "string" && v.length >= 13 ? Buffer.from(v, "utf8").toString("utf8") : v;
}

function detachRow(r: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(r)) o[k] = detach(r[k]);
  return o;
}

function encodeRows(rows: Record<string, unknown>[], mode: "readable" | "compact"): string {
  try {
    return mode === "compact" ? encode(rows) : encodeVerbatim(rows);
  } catch {
    return JSON.stringify(rows);
  }
}

/** The columns an expression may name: every column whose name appears in it as a whole word. */
export function referencedColumns(columns: string[], expr: string): string[] {
  const word = /[A-Za-z0-9_]/;
  return columns.filter((c) => {
    for (let i = expr.indexOf(c); i >= 0; i = expr.indexOf(c, i + 1)) {
      const before = expr[i - 1], after = expr[i + c.length];
      if ((!before || !word.test(before)) && (!after || !word.test(after))) return true;
    }
    return false;
  });
}

const SIMPLE_AGG = /^(count|sum|avg|min|max)(?:\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\))?(?:\s+where\s+(.+))?$/i;

/** count, sum(col), avg(col), min(col), max(col), each with an optional where: the queries a streamed file answers in parts. */
function simpleAggregate(expr: string): { agg: string; col?: string; where?: string } | null {
  const m = SIMPLE_AGG.exec(expr.trim());
  if (!m) return null;
  const agg = m[1].toLowerCase();
  if ((agg === "count") !== (m[2] === undefined)) return null;
  // "count where ... group by service" is a group by, not a count with that text as its filter: counted part by part
  // it answered with a tie no group had (since 4.5A's first build; round 21)
  if (m[3] && /\bby\b/i.test(m[3].replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""'))) return null;
  return { agg, col: m[2], where: m[3] };
}

/**
 * Most rows in one part of a streamed query. Small parts die young: measured on 500,000 rows, 10,000-row parts were
 * faster than 50,000-row ones and kept the process about 35 MB smaller (less garbage reaches the old generation).
 */
const PART_ROWS = 10_000;
/** Groups a part sends through runCompute one by one (each checked); past this a part is added up in one pass. */
const GROUPS_CHECKED = 1000;

/** The rows of a streamed table in parts of at most PART_ROWS rows and about a quarter of the work memory. */
function* parts(t: StreamedTable, c: StreamOpContext, cols: string[] | null): Generator<{ start: number; rows: Record<string, unknown>[] }> {
  const budget = Math.max(64 * 1024, Math.floor(c.workBytes / 4));
  let chunk: Record<string, unknown>[] = [];
  let bytes = 0, start = 0, idx = 0;
  for (const b of rowBatches(t, 0, t.rowCount, c.readBytes, cols ?? undefined)) {
    checkDeadline(c, b.start, t.rowCount);
    for (const r of b.rows) {
      const pb = estimateOneRowBytes(r);
      if (chunk.length && (bytes + pb > budget || chunk.length >= PART_ROWS)) {
        yield { start, rows: chunk };
        chunk = [];
        bytes = 0;
        start = idx;
      }
      chunk.push(r);
      bytes += pb;
      idx++;
    }
  }
  if (chunk.length) yield { start, rows: chunk };
}

function streamedQuery(t: StreamedTable, c: StreamOpContext, args: Record<string, unknown>): VirtualToolResult {
  const rawExpr = typeof args.expr === "string" ? args.expr.trim() : "";
  if (!rawExpr) return { isError: true, text: `Missing required parameter "expr" for jdogo_query.` };
  // time buckets: the same query over a view adding the label columns as rows are read (stats counted per pass)
  if (!t.derive) {
    const bq = bucketQuery(rawExpr, new Set(t.columns));
    if (bq && "error" in bq) return { isError: true, text: `jdogo_query: ${bq.error}` };
    if (bq) {
      const stats = emptyStats(bq.buckets);
      const view: StreamedTable = {
        ...t, union: undefined, kinds: undefined, columns: [...t.columns, ...bq.buckets.map((b) => b.column)],
        derive: {
          base: t, columns: bq.buckets.map((b) => b.column), sources: [...new Set(bq.buckets.map((b) => b.source.split(".")[0]))],
          map: (rows, start) => {
            if (start === 0) for (const s of stats) Object.assign(s, emptyStats([bq.buckets[0]])[0]);
            return addBuckets(rows, bq.buckets, stats);
          },
        },
      };
      return withBuckets(streamedQuery(view, c, { ...args, expr: bq.expr }), rawExpr, bq.buckets, stats, bq.expr);
    }
  }
  const normalized = normalizeQueryExpr(rawExpr);
  const cols = referencedColumns(t.columns, `${rawExpr} ${normalized}`);
  const all = cols.length === t.columns.length;
  const expr = parses(rawExpr) || !parses(normalized) ? rawExpr : normalized;

  // 1. count / sum / avg / min / max, count distinct and group by: one pass over the file in parts, at any size
  // the spelling the model wrote, or else its normalized form ("count() ... group by ns"), so every spelling compute
  // accepts takes the same one-pass route and gets the same group values and check. A spelling the one-pass grammar
  // cannot parse goes on to the next (round 21: "count where ... group by a, b" threw before its normalized form ran)
  for (const e of expr === normalized ? [expr] : [expr, normalized]) {
    try {
      const simple = simpleAggregate(e);
      if (simple) return streamedAggregate(t, c, e, simple, all ? null : cols);
      if (DistinctAccumulator.matches(e)) return streamedDistinct(t, c, e, all ? null : cols);
      const spec = groupSpec(e);
      if (spec) {
        const r = streamedGroupBy(t, c, e, spec, all ? null : cols);
        if (r) return r;
      }
      // several group columns: the same one-pass group by over an exact key added to each part's rows
      const mg = multiGroup(e, t.columns);
      const mspec = mg && groupSpec(mg.expr);
      if (mg && mspec) {
        const keyed = (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, [mg.keyCol]: groupKey(r, mg.cols) }));
        const r = streamedGroupBy(t, c, mg.expr, mspec, all ? null : cols, keyed);
        if (r) return withGroupTuples(r, rawExpr, mg);
      }
    } catch (err) {
      // arithmetic between columns (price * qty) is not in the one-pass grammar: it takes the next path, where the
      // exact arithmetic of an in-memory handle runs over the columns it names (4.4.1 returned this parse error)
      if (!/Parse error|Unexpected character/.test((err as Error).message)) {
        return { isError: true, text: `jdogo_query error on ${c.handle} (v1): ${(err as Error).message}` };
      }
    }
  }

  // 2. anything else (median, ratio, group by several columns): the columns the query names, for every row, when they
  //    fit in the work memory: the same answer as an in-memory handle
  const project = (r: Record<string, unknown>) => {
    const o: Record<string, unknown> = {};
    for (const k of all ? Object.keys(r) : cols) if (k in r) o[k] = detach(r[k]);
    return o;
  };
  const budget = c.workBytes;
  if (t.rowCount <= COMPUTE_MAX_ROWS) {
    const rows: Record<string, unknown>[] = [];
    let fits = true, projectedBytes = 0;
    outer: for (const b of rowBatches(t, 0, t.rowCount, c.readBytes, all ? undefined : cols)) {
      checkDeadline(c, b.start, t.rowCount);
      for (const r of b.rows) {
        const p = project(r);
        projectedBytes += estimateOneRowBytes(p);
        if (projectedBytes > budget) { fits = false; break outer; }
        rows.push(p);
      }
    }
    if (fits) return queryRows({ handle: c.handle, version: 1, tool: c.tool, incomplete: t.incomplete }, rows, args);
  }
  const sample = readRows(t, 0, Math.min(t.rowCount, 200)).map(project);
  // a query that is wrong on any rows says so; one that only needs more memory gets the reason below. The probe runs
  // as an in-memory handle would (so arithmetic between columns parses)
  const probe = queryRows({ handle: c.handle, version: 1, tool: c.tool }, sample, args);
  if (probe.isError && !/tie|non-numeric/i.test(probe.text)) return probe;
  const why = t.rowCount > COMPUTE_MAX_ROWS
    ? `the file has ${t.rowCount} rows, more than the ${COMPUTE_MAX_ROWS} one query can hold at once`
    : `the columns it uses (${cols.join(", ") || "none"}) need more than ${budget} bytes in memory, half of --max-memory-mb`;
  return {
    isError: true,
    text: `jdogo_query on ${c.handle}: "${rawExpr}" needs all its rows in memory at once, and ${why}. ` +
      `This file is streamed from disk: count, sum, avg, min, max, count distinct and group by (one or more columns, ` +
      `with count, sum or avg), each with where, work at any size; median and ratio need a larger --max-memory-mb.`,
  };
}

/** The end of every streamed answer: incomplete input never "passed". */
function finish(t: StreamedTable, verified: string, extra: string[], payload: Record<string, unknown>, chunks: number): VirtualToolResult {
  const reasons = incompleteReasons({ incomplete: t.incomplete });
  reasons.push(...extra);
  verified = qualifyVerification(verified, reasons);
  const out = { ...payload, total_rows: t.rowCount, complete: reasons.length === 0, verified, streamed: `read from disk in ${chunks} part${chunks === 1 ? "" : "s"}` };
  return { text: JSON.stringify(out), verified: verified === "passed" };
}

function streamedAggregate(
  t: StreamedTable, c: StreamOpContext, expr: string, simple: { agg: string; col?: string; where?: string }, cols: string[] | null,
): VirtualToolResult {
  const { agg, col, where } = simple;
  const withWhere = (head: string, extra?: string) => {
    const cond = [where && extra ? `(${where})` : where, extra].filter(Boolean).join(" and ");
    return cond ? `${head} where ${cond}` : head;
  };
  const total = new ExactTotal();
  let n = 0, matched = 0, chunks = 0, skipped = 0;
  let best: number | string | null = null;
  let verified = "passed";
  const run = (e: string, rows: Record<string, unknown>[]) => {
    const r = runCompute(e, rows);
    if (!r.ok) throw new Error(r.error ?? "evaluation failed");
    if (verified === "passed") {
      const v = verifyResult(e, rows, r.value);
      if (v !== "passed") verified = v;
    }
    return r;
  };
  // as in memory, an aggregate over a column with text such as "N/A" skips those cells and says how many; a sum adds
  // whole numbers kept as text (more than 15 digits) exactly instead, when every cell it skips is one
  let longTotal = 0n, longCount = 0;
  const numericOnly = (rows: Record<string, unknown>[]) => {
    const dropped: Record<string, unknown>[] = [];
    const kept = rows.filter((r) => {
      const v = getPath(r, col!);
      if (v === null || v === undefined || (typeof v === "number" && Number.isFinite(v))) return true;
      dropped.push(r);
      return false;
    });
    if (!dropped.length) return rows;
    for (const r of dropped) {
      if (where) { const m = runCompute(`count where ${where}`, [r]); if (!(m.ok && m.value === 1)) continue; }
      const v = getPath(r, col!);
      if (agg === "sum" && typeof v === "string" && LONG_WHOLE_TEXT.test(v)) { longTotal += BigInt(v); longCount++; }
      else skipped++;
    }
    return kept;
  };
  const aggregate = (e: string, rows: Record<string, unknown>[]) => {
    const r = runCompute(e, rows);
    return !r.ok && r.error && /non-numeric/i.test(r.error) ? numericOnly(rows) : rows;
  };
  for (const { rows } of parts(t, c, cols)) {
    chunks++;
    if (agg === "count") {
      const r = run(withWhere("count"), rows);
      total.add(r.value as number);
      matched += r.value as number;
    } else if (agg === "sum" || agg === "avg") {
      const e = withWhere(`sum(${col})`);
      const rs = aggregate(e, rows);
      const r = run(e, rs);
      total.add(r.value as number | string);
      matched += r.matched_rows ?? 0;
      if (agg === "avg") n += run(withWhere("count", `${col} is not null`), rs).value as number;
    } else {
      const e = withWhere(`${agg}(${col})`);
      const r = run(e, aggregate(e, rows));
      matched += r.matched_rows ?? 0;
      const v = r.value as number | string | null;
      if (v !== null) {
        if (best !== null && typeof best !== typeof v) throw new Error(`Mixed text and numbers in ${agg}`);
        if (best === null || (agg === "min" ? v < best : v > best)) best = v;
      }
    }
  }
  let addedFromText = 0;
  if (longCount) {
    const s = total.sum();
    const whole = typeof s === "number" ? Number.isSafeInteger(s) : /^-?\d+$/.test(s);
    if (!skipped && total.exact && whole) { total.add(longTotal.toString()); addedFromText = longCount; matched += longCount; }
    else skipped += longCount;
  }
  const value = agg === "count" || agg === "sum" ? total.sum() : agg === "avg" ? total.avg(n) : best;
  if (verified === "passed" && (agg === "sum" || agg === "avg") && !total.exact && chunks > 1) {
    verified = `not checked: summed in ${chunks} parts (a total of values below 1e-40 can differ in the last digit from one pass)`;
  }
  const extra: string[] = [];
  if (skipped) extra.push(skipped === 1 ? "1 value is not a number and was left out" : `${skipped} values are not numbers and were left out`);
  return finish(t, verified, extra, {
    handle: c.handle, version: 1, expr, value, matched_rows: matched, ...(skipped ? { skipped_non_numeric: skipped } : {}),
    ...(addedFromText ? { added_exactly_from_text: addedFromText } : {}),
  }, chunks);
}

function streamedDistinct(t: StreamedTable, c: StreamOpContext, expr: string, cols: string[] | null): VirtualToolResult {
  // a distinct value costs about its text twice over plus a Set slot: at most half the work memory of them
  const acc = new DistinctAccumulator(expr, Math.max(1000, Math.floor(c.workBytes / 2 / 96)));
  let chunks = 0;
  for (const { rows } of parts(t, c, cols)) {
    chunks++;
    acc.add(rows);
  }
  return finish(t, acc.verified, [], { handle: c.handle, version: 1, expr, value: acc.seen.size, matched_rows: acc.matched }, chunks);
}

/** A group-by over the file in parts; null when the rows cannot be split by group (a list in the group column). */
function streamedGroupBy(
  t: StreamedTable, c: StreamOpContext, expr: string, spec: GroupSpec, cols: string[] | null,
  mapRows: (rows: Record<string, unknown>[]) => Record<string, unknown>[] = (rows) => rows,
): VirtualToolResult | null {
  const acc = new GroupAccumulator(spec, Math.max(1000, Math.floor(c.workBytes / 2 / 256)), GROUPS_CHECKED, true);
  const countExpr = spec.where ? `count where ${spec.where}` : "count";
  let chunks = 0, matched = 0;
  try {
    for (const { start, rows: read } of parts(t, c, cols)) {
      chunks++;
      const rows = mapRows(read);
      acc.add(rows, start, detach);
      matched += spec.where ? (runCompute(countExpr, rows).value as number) : rows.length;
    }
  } catch (e) {
    if (e instanceof UngroupableError) return null;
    throw e;
  }
  const scores = acc.scores();
  const picked = pickGroups(spec, scores);
  const sign = spec.order === "bottom" && !spec.rankAll ? 1 : -1;
  const listed = [...scores].sort((a, b) => (sign * a.value - sign * b.value) || (a.first - b.first)).slice(0, groupsShown(spec, scores.length)).map((s) => ({ group: s.group, value: s.value }));
  if ("error" in picked) {
    // as in memory: a tie where the answer cuts lists the leaders and the tied groups instead of picking one
    // the in-memory tie answer: `complete` only when false, with the reason
    const r = finish(t, "not checked: group-by-tie", [], { handle: c.handle, version: 1, expr, ...tieAnswer(spec, scores) }, chunks);
    const o = JSON.parse(r.text);
    if (o.complete) delete o.complete;
    else o.incomplete = incompleteReasons({ incomplete: t.incomplete }).join("; ");
    return { ...r, text: JSON.stringify(o) };
  }
  let verified = acc.verified;
  if (verified === "passed" && !acc.exact() && chunks > 1) verified = `not checked: summed in ${chunks} parts`;
  return finish(t, verified, [], {
    handle: c.handle, version: 1, expr, value: picked.value, groups: listed, total_groups: scores.length, matched_rows: matched,
  }, chunks);
}

/** jdogo_ctx (or a jdogo_<op> tool) on a streamed handle. Release is the caller's: it owns the store. */
export function streamedOp(t: StreamedTable, c: StreamOpContext, op: string, args: Record<string, unknown>): VirtualToolResult {
  if (!op) return { isError: true, text: `Missing required parameter "op" (query|lookup|slice|describe|snapshot|release).` };
  if (typeof args.version === "number" && Number.isInteger(args.version) && args.version >= 1 && args.version !== 1) {
    return { isError: true, text: `Version v${String(args.version)} not found for ${c.handle} (available: [1]).` };
  }
  if (op === "diff") {
    return {
      isError: true,
      text: `diff is not available on ${c.handle}: the file (${t.size} bytes) is streamed from disk because it does not fit in ` +
        `--max-memory-mb, and a diff needs two versions of every row in memory. Use query or lookup instead.`,
    };
  }
  try {
    if (op === "describe") {
      return {
        text: JSON.stringify({
          protocol: "jcp/1.0", handle: c.handle, tool: c.tool, version: 1, availableVersions: [1], recordCount: t.rowCount,
          idField: null, wrapperKey: null, fields: t.columns, jsonTokens: Math.round(t.size / 4),
          ttlSeconds: c.ttlSeconds, capabilities: STREAMED_OPS,
          streamed: { file_bytes: t.size, index_bytes: t.indexBytes, note: "read from disk: diff is not available" },
          schema: t.fieldTypes,
        }),
      };
    }
    if (op === "slice" || op === "snapshot") {
      let offset = 0, limit: number;
      if (op === "slice") {
        offset = typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
        const raw = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 ? args.limit : 20;
        limit = Math.min(raw, 200);
      } else {
        limit = typeof args.maxRows === "number" && Number.isInteger(args.maxRows) && args.maxRows >= 1 ? Math.min(args.maxRows, 2000) : 500;
      }
      let page = readRows(t, offset, offset + limit);
      if (op === "snapshot") {
        const fmt = args.format === "json" ? "json" : "jdogo";
        const body = fmt === "json" ? JSON.stringify(page) : encodeRows(page, c.mode);
        const capped = page.length < t.rowCount;
        return { text: `${c.handle} snapshot (v1, ${page.length} of ${t.rowCount} rows${capped ? ", capped by maxRows" : ""}, format=${fmt}):\n${body}` };
      }
      const fields = Array.isArray(args.fields) ? args.fields.filter((f): f is string => typeof f === "string") : undefined;
      if (fields && fields.length) {
        page = page.map((r) => {
          const o: Record<string, unknown> = {};
          for (const f of fields) {
            const v = getPath(r, f);
            if (v !== undefined) o[f] = v;
          }
          return o;
        });
      }
      const end = Math.min(offset + page.length, t.rowCount);
      const header = `${c.handle} (v1) slice: rows ${offset + 1}..${end} of ${t.rowCount}` +
        (end < t.rowCount ? ` (next offset: ${end})` : " (end of dataset)");
      return { text: `${header}\n${page.length ? encodeRows(page, c.mode) : "[]"}` };
    }
    if (op === "lookup") {
      const field = typeof args.field === "string" ? args.field.trim() : "";
      if (!field) return { isError: true, text: `Missing required parameter "field" for jdogo_lookup.` };
      const target = args.value;
      const raw = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 ? args.limit : 20;
      const limit = Math.min(raw, 100);
      const matches: Record<string, unknown>[] = [];
      let totalMatches = 0;
      for (const b of rowBatches(t, 0, t.rowCount, c.readBytes)) {
        checkDeadline(c, b.start, t.rowCount);
        for (const r of b.rows) {
          const v = getPath(r, field);
          if (v === target || (typeof v === "number" && typeof target === "string" && String(v) === target)) {
            totalMatches++;
            if (matches.length < limit) matches.push(detachRow(r));
          }
        }
      }
      if (!matches.length) return { text: `${c.handle} (v1) lookup ${field}=${JSON.stringify(target)}: 0 matches.` };
      return {
        text: `${c.handle} (v1) lookup ${field}=${JSON.stringify(target)}: showing ${matches.length} of ${totalMatches} match(es)\n${encodeRows(matches, c.mode)}`,
      };
    }
    if (op === "query") return runSpelled(args, (a) => streamedQuery(t, c, a)) ?? streamedQuery(t, c, args);
  } catch (e) {
    return { isError: true, text: `jdogo_${op} error on ${c.handle}: ${(e as Error).message}` };
  }
  return { isError: true, text: `Unknown JDogo virtual tool: jdogo_${op}` };
}
