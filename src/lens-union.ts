// 4.5A: one lens handle over many files. `lens_open { path: "logs/*.jsonl" }` expands the pattern under the --root
// folders, reads every match, and keeps one table whose rows say which file and line they came from, so a question
// over a week of daily logs is one call instead of one open and one query per file.
import { readdirSync, readFileSync, statSync } from "fs";
import { extname, isAbsolute, join, relative, sep } from "path";
import { extractRows } from "./context";
import { EXACT_DIGITS, longNote, parseDelimited, quoteLongNumbers, raggedNote, typedRows } from "./table";
import type { StreamedTable } from "./stream";

/** Most files one pattern may open (--max-files). */
export const DEFAULT_MAX_FILES = 200;
/** Files named one by one in a handle card; the rest are counted. */
const FILES_SHOWN = 20;
/** Folder depth searched below each root; a match that could lie deeper makes the result incomplete, never silently smaller. */
export const MAX_DEPTH = 16;
/** Most folder entries one pattern may look at before the search is refused (a bound on discovery work). */
export const DISCOVERY_LIMIT = 100_000;

export interface UnionFile {
  /** The real path (symlinks resolved). */
  real: string;
  /** The path as the agent sees it: relative to its root, or absolute when there are several roots. */
  shown: string;
  size: number;
  mtimeMs: number;
}

/** Whether a lens path is a pattern (`*`, `?`, `[...]`) rather than one file. */
export function isPattern(p: string): boolean {
  return /[*?[]/.test(p);
}

/**
 * A pattern as a regular expression over a `/`-separated path: `**` any folders (also none), `*` any characters but
 * `/`, `?` one character but `/`, `[...]` a character class. Everything else is literal.
 */
export function patternToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const slash = pattern[i + 2] === "/";
        re += slash ? "(?:[^/]*/)*" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) { re += "\\["; continue; }
      let cls = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
      if (cls.startsWith("!")) cls = "^" + cls.slice(1);
      re += `[${cls}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Whether a pattern segment can match any run of folders (it holds `**`). */
const anyDepth = (seg: string) => seg.includes("**");

/**
 * The files under the roots that match the pattern, in a fixed order (by root, then path in code-point order), each
 * real file once: two names for one file count once, and links out of the roots are left out with a note. The file
 * cap applies to these unique, permitted files. Folders the pattern cannot reach are not searched. A folder that could
 * hold a match but could not be listed, or lies deeper than MAX_DEPTH, goes into `incomplete`, so answers never say
 * "passed" over a search that may have missed files. Errors: no match, more than `maxFiles` files, more than
 * DISCOVERY_LIMIT entries looked at, or a pattern outside the roots.
 */
export function expandPattern(
  roots: string[], pattern: string, maxFiles: number, extensions: string[],
  resolve: (p: string) => { path: string } | { error: string },
  limits: { maxDepth?: number; maxEntries?: number } = {},
): { files: UnionFile[]; notes: string[]; incomplete: string[] } | { error: string } {
  const maxDepth = limits.maxDepth ?? MAX_DEPTH, maxEntries = limits.maxEntries ?? DISCOVERY_LIMIT;
  const p = pattern.split("\\").join("/").replace(/^(\.\/)+/, "");
  // an absolute pattern must start inside a root; a relative one is tried under every root
  const targets: { root: string; rel: string }[] = [];
  if (isAbsolute(p)) {
    for (const r of roots) {
      const prefix = r.split(sep).join("/").replace(/\/$/, "") + "/";
      if (p.startsWith(prefix)) targets.push({ root: r, rel: p.slice(prefix.length) });
    }
    if (!targets.length) return { error: `Outside the allowed folders: ${pattern}` };
  } else {
    if (p.split("/").includes("..")) return { error: `Outside the allowed folders: ${pattern}` };
    for (const r of roots) targets.push({ root: r, rel: p });
  }
  const files: UnionFile[] = [];
  const notes: string[] = [];
  const incomplete: string[] = [];
  const seen = new Map<string, string>();
  let entries = 0;
  let stop: string | undefined;
  for (const { root, rel } of targets) {
    const re = patternToRegExp(rel);
    const segs = rel.split("/");
    const segRe = segs.map((g) => (anyDepth(g) ? null : patternToRegExp(g)));
    // can a file below this folder (its path segments `dirSegs`) match the pattern?
    const reachable = (dirSegs: string[]) => {
      for (let i = 0; i < dirSegs.length; i++) {
        if (anyDepth(segs[i] ?? "")) return true;
        if (i >= segs.length - 1 || !segRe[i]!.test(dirSegs[i])) return false;
      }
      return true;
    };
    const shownOf = (full: string) => (roots.length > 1 ? full.split(sep).join("/") : relative(root, full).split(sep).join("/") || ".");
    const walk = (dir: string, dirSegs: string[]) => {
      if (stop) return;
      if (dirSegs.length > maxDepth) {
        incomplete.push(`${shownOf(dir)} was not searched (more than ${maxDepth} folders deep), so matching files there are missing`);
        return;
      }
      let names: string[];
      try { names = readdirSync(dir).sort(); } catch (e) {
        incomplete.push(`could not list ${shownOf(dir)} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}), so matching files there are missing`);
        return;
      }
      for (const n of names) {
        if (stop) return;
        if (++entries > maxEntries) {
          stop = `searching for ${pattern} looked at more than ${maxEntries} folder entries without finishing. Use a narrower pattern (a folder name instead of **).`;
          return;
        }
        if (n.startsWith(".")) continue;
        const full = join(dir, n);
        const relPath = relative(root, full).split(sep).join("/");
        let st;
        try { st = statSync(full); } catch (e) {
          if (re.test(relPath) || reachable([...dirSegs, n])) incomplete.push(`could not read ${shownOf(full)} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
          continue;
        }
        if (st.isDirectory()) { if (reachable([...dirSegs, n])) walk(full, [...dirSegs, n]); continue; }
        if (!extensions.includes(extname(n).toLowerCase()) || !re.test(relPath)) continue;
        const shown = shownOf(full);
        const r = resolve(full);
        if ("error" in r) { notes.push(`${shown} left out: ${r.error}`); continue; }
        const same = seen.get(r.path);
        if (same) { notes.push(`${shown} is the same file as ${same} and is read once`); continue; }
        seen.set(r.path, shown);
        const rst = statSync(r.path);
        files.push({ real: r.path, shown, size: rst.size, mtimeMs: rst.mtimeMs });
        if (files.length > maxFiles) {
          stop = `${pattern} matches more than ${maxFiles} files (--max-files). Use a narrower pattern, for example one month or one folder.`;
          return;
        }
      }
    };
    walk(root, []);
  }
  if (stop) return { error: stop };
  if (!files.length) {
    const why = [...notes, ...incomplete];
    return { error: why.length ? `No readable table files match ${pattern}: ${why.join("; ")}.` : `No table files match ${pattern} under the allowed folders (${extensions.join(", ")}).` };
  }
  // a fixed order whatever order the folders were walked in (aliases dropped above keep the first name walked)
  files.sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  return { files, notes, incomplete };
}

/** Converts row-start character offsets to 1-based line numbers (\n, \r\n and \r each end a line). */
function offsetsToLines(text: string, offsets: number[]): number[] {
  const out: number[] = [];
  let line = 1, pos = 0;
  for (const off of offsets) {
    for (; pos < off; pos++) {
      const c = text.charCodeAt(pos);
      if (c === 10) line++;
      else if (c === 13) { line++; if (text.charCodeAt(pos + 1) === 10) pos++; }
    }
    out.push(line);
  }
  return out;
}

/** A file's rows with the source line of each (for JSON, its position in the array), as lens_open reads them. */
export function rowsWithLines(path: string, text: string): {
  rows: Record<string, unknown>[]; lines: number[]; notes: string[]; incomplete?: string; lineKind: "line" | "position";
} {
  const ext = extname(path).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") {
    const starts: number[] = [];
    const table = parseDelimited(text, ext === ".tsv" ? "\t" : ",", starts);
    const { rows, ragged, asText } = typedRows(table);
    const notes: string[] = [];
    const misread = ragged ? raggedNote(ragged) : "";
    if (misread) notes.push(misread);
    if (asText.length) notes.push(`kept as text to stay exact (numbers with more than ${EXACT_DIGITS} significant digits or outside the 64-bit range): ${asText.join(", ")}`);
    return { rows, lines: offsetsToLines(text, starts.slice(1)), notes, lineKind: "line", ...(misread ? { incomplete: misread } : {}) };
  }
  if (ext === ".jsonl" || ext === ".ndjson") {
    const rows: Record<string, unknown>[] = [];
    const lines: number[] = [];
    let bad = 0, long = 0;
    const all = text.split(/\r\n|\n|\r/);
    for (let i = 0; i < all.length; i++) {
      const line = all[i];
      if (!line.trim()) continue;
      try {
        const q = quoteLongNumbers(line);
        long += q.count;
        const v = JSON.parse(q.text);
        if (v && typeof v === "object" && !Array.isArray(v)) { rows.push(v); lines.push(i + 1); } else bad++;
      } catch { bad++; }
    }
    const notes: string[] = [];
    const skipped = bad ? `${bad} line${bad === 1 ? " was" : "s were"} not JSON objects and ${bad === 1 ? "was" : "were"} skipped` : "";
    if (skipped) notes.push(skipped);
    if (long) notes.push(longNote(long));
    return { rows, lines, notes, lineKind: "line", ...(skipped ? { incomplete: skipped } : {}) };
  }
  if (ext === ".json") {
    const q = quoteLongNumbers(text);
    const got = extractRows(JSON.parse(q.text));
    if (!got) throw new Error("the JSON is not an array of objects (or an object holding one)");
    const notes: string[] = [];
    if (got.wrapperKey) notes.push(`rows are the "${got.wrapperKey}" array`);
    if (q.count) notes.push(longNote(q.count));
    return { rows: got.rows, lines: got.rows.map((_, i) => i + 1), notes, lineKind: "position" };
  }
  throw new Error(`unsupported file type ${ext || "(none)"}`);
}

/** The first of `_name`, `_source_name`, `_source_name_2`, ... that no file uses as a column. */
function freeName(base: string, taken: Set<string>): string {
  const candidates = [`_${base}`, `_source_${base}`];
  for (let k = 2; candidates.length < 100; k++) candidates.push(`_source_${base}_${k}`);
  return candidates.find((c) => !taken.has(c))!;
}

const typeName = (v: unknown) => (v === null || v === undefined ? null : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "text");

export interface UnionTable {
  rows: Record<string, unknown>[];
  columns: string[];
  fileColumn: string;
  lineColumn: string;
  /** Rows per file, in file order; -1 for a file that could not be read. */
  perFile: { shown: string; rows: number; error?: string }[];
  notes: string[];
  /** Why the rows are not every row of every file (unreadable files, skipped lines, ragged rows). */
  incomplete?: string;
  textBytes: number;
}

/**
 * Reads every file into one table. Each row gets the file it came from and its line there, in columns named
 * `_file` and `_line` unless a file already has those (then `_source_file`, ...). Every row has every column (null
 * where its file lacks it), so missing columns behave like missing values. A file that cannot be read is left out and
 * makes the table incomplete; so do skipped or ragged lines.
 */
export function readUnion(
  files: UnionFile[], budgetBytes: number, estimate: (rows: Record<string, unknown>[]) => number,
  /** Called before each file with how many were read; a message stops the reading (cancelled) and is returned. */
  between?: (done: number, total: number) => string | undefined,
): UnionTable | { error: string; stopped?: true } {
  const parsed: { f: UnionFile; rows: Record<string, unknown>[]; lines: number[]; notes: string[]; incomplete?: string; error?: string; lineKind?: string }[] = [];
  let textBytes = 0, estBytes = 0;
  for (const f of files) {
    const stop = between?.(parsed.length, files.length);
    if (stop) return { error: stop, stopped: true };
    let text: string;
    try { text = readFileSync(f.real, "utf8"); } catch (e) { parsed.push({ f, rows: [], lines: [], notes: [], error: (e as Error).message }); continue; }
    textBytes += Buffer.byteLength(text);
    try {
      const r = rowsWithLines(f.real, text);
      estBytes += estimate(r.rows) + r.rows.length * 64; // the two source columns
      if (estBytes > budgetBytes) {
        return { error: `the rows of the files matched so far (${files.indexOf(f) + 1} of ${files.length}) need more than --max-memory-mb once parsed` };
      }
      parsed.push({ f, ...r });
    } catch (e) {
      parsed.push({ f, rows: [], lines: [], notes: [], error: (e as Error).message });
    }
  }
  const columns: string[] = [];
  const seenCol = new Set<string>();
  const types = new Map<string, Map<string, string[]>>(); // column -> type -> files
  for (const p of parsed) {
    const fileTypes = new Map<string, Set<string>>();
    for (const r of p.rows) {
      for (const k of Object.keys(r)) {
        if (!seenCol.has(k)) { seenCol.add(k); columns.push(k); }
        const t = typeName(r[k]);
        if (t) { if (!fileTypes.has(k)) fileTypes.set(k, new Set()); fileTypes.get(k)!.add(t); }
      }
    }
    for (const [k, ts] of fileTypes) {
      if (!types.has(k)) types.set(k, new Map());
      for (const t of ts) {
        const m = types.get(k)!;
        if (!m.has(t)) m.set(t, []);
        m.get(t)!.push(p.f.shown);
      }
    }
  }
  const fileColumn = freeName("file", seenCol);
  const lineColumn = freeName("line", seenCol);
  const rows: Record<string, unknown>[] = [];
  for (const p of parsed) {
    for (let i = 0; i < p.rows.length; i++) {
      const src = p.rows[i];
      const row: Record<string, unknown> = {};
      for (const c of columns) row[c] = c in src ? src[c] : null;
      row[fileColumn] = p.f.shown;
      row[lineColumn] = p.lines[i];
      rows.push(row);
    }
  }
  const notes: string[] = [];
  const incomplete: string[] = [];
  const list = (fs: string[]) => (fs.length <= 3 ? fs.join(", ") : `${fs.slice(0, 3).join(", ")} and ${fs.length - 3} more`);
  for (const p of parsed) {
    if (p.error) incomplete.push(`${p.f.shown} could not be read (${p.error}) and is left out`);
    else if (p.incomplete) incomplete.push(`${p.f.shown}: ${p.incomplete}`);
    for (const n of p.notes) if (n !== p.incomplete) notes.push(`${p.f.shown}: ${n}`);
  }
  for (const [k, m] of types) {
    if (m.size > 1) {
      notes.push(`column ${k} has different types across files (${[...m].map(([t, fs]) => `${t} in ${list(fs)}`).join("; ")}): a comparison with a number skips text values`);
    }
  }
  const missing = columns.filter((c) => parsed.some((p) => !p.error && p.rows.length && !p.rows.some((r) => c in r)));
  if (missing.length) {
    notes.push(`not in every file (null where missing): ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ` and ${missing.length - 10} more` : ""}`);
  }
  if (fileColumn !== "_file" || lineColumn !== "_line") {
    notes.push(`a file already has a _file or _line column, so the source columns are ${fileColumn} and ${lineColumn}`);
  }
  const perFile = parsed.map((p) => ({ shown: p.f.shown, rows: p.error ? -1 : p.rows.length, ...(p.error ? { error: p.error } : {}) }));
  return {
    rows, columns: [...columns, fileColumn, lineColumn], fileColumn, lineColumn, perFile, notes,
    ...(incomplete.length ? { incomplete: incomplete.join("; ") } : {}), textBytes,
  };
}

/**
 * Indexed files (each a streamed table with its row lines) as one streamed table: rows are read from each file in
 * turn with their file and line. The same columns, notes and incompleteness as readUnion gives for the same files in
 * memory, from the index instead of the rows.
 */
export function streamedUnion(
  pattern: string, members: { t: StreamedTable; shown: string; lines: Uint32Array }[], failed: { shown: string; error: string }[],
): { table: StreamedTable; perFile: UnionTable["perFile"]; fileColumn: string; lineColumn: string; notes: string[]; incomplete?: string } {
  // field types per file: "name:num|str?" entries, as compactFieldTypes writes them
  const parse = (ft: string) => {
    const m = new Map<string, { types: string[]; nullable: boolean }>();
    for (const part of ft ? ft.split(",") : []) {
      const k = part.lastIndexOf(":");
      if (k < 0) continue;
      let ts = part.slice(k + 1);
      const nullable = ts.endsWith("?");
      if (nullable) ts = ts.slice(0, -1);
      m.set(part.slice(0, k), { types: ts === "null" ? [] : ts.split("|"), nullable: nullable || ts === "null" });
    }
    return m;
  };
  const columns: string[] = [];
  const seen = new Set<string>();
  const perMember = members.map((x) => ({ x, ft: parse(x.t.fieldTypes) }));
  for (const { x } of perMember) for (const c of x.t.columns) if (!seen.has(c)) { seen.add(c); columns.push(c); }
  const fileColumn = freeName("file", seen), lineColumn = freeName("line", seen);
  const NAME: Record<string, string> = { num: "number", str: "text", bool: "boolean", obj: "object", arr: "array" };
  const merged: string[] = [];
  const notes: string[] = [];
  const list = (fs: string[]) => (fs.length <= 3 ? fs.join(", ") : `${fs.slice(0, 3).join(", ")} and ${fs.length - 3} more`);
  const missing: string[] = [];
  for (const c of columns) {
    const types: string[] = [];
    const byType = new Map<string, string[]>();
    let nullable = false;
    for (const { x, ft } of perMember) {
      const f = ft.get(c);
      if (!f || !x.t.columns.includes(c)) { if (x.t.rowCount) nullable = true; continue; }
      nullable ||= f.nullable;
      for (const t of f.types) {
        if (!types.includes(t)) types.push(t);
        if (!byType.has(t)) byType.set(t, []);
        byType.get(t)!.push(x.shown);
      }
    }
    if (perMember.some(({ x }) => x.t.rowCount && !x.t.columns.includes(c))) missing.push(c);
    merged.push(`${c}:${types.length ? types.join("|") : "null"}${nullable && types.length ? "?" : ""}`);
    if (byType.size > 1) notes.push(`column ${c} has different types across files (${[...byType].map(([t, fs]) => `${NAME[t] ?? t} in ${list(fs)}`).join("; ")}): a comparison with a number skips text values`);
  }
  if (missing.length) notes.push(`not in every file (null where missing): ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ` and ${missing.length - 10} more` : ""}`);
  if (fileColumn !== "_file" || lineColumn !== "_line") notes.push(`a file already has a _file or _line column, so the source columns are ${fileColumn} and ${lineColumn}`);
  const incomplete: string[] = [];
  for (const f of failed) incomplete.push(`${f.shown} could not be read (${f.error}) and is left out`);
  let start = 0;
  const unionMembers = members.map((x) => {
    const m = { t: x.t, shown: x.shown, start, lines: x.lines };
    start += x.t.rowCount;
    if (x.t.incomplete) incomplete.push(`${x.shown}: ${x.t.incomplete}`);
    for (const n of x.t.notes) if (n !== x.t.incomplete) notes.push(`${x.shown}: ${n}`);
    return m;
  });
  const perFile = [...members.map((x) => ({ shown: x.shown, rows: x.t.rowCount })), ...failed.map((f) => ({ shown: f.shown, rows: -1, error: f.error }))]
    .sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  const table: StreamedTable = {
    path: pattern, kind: members[0]?.t.kind ?? "jsonl",
    size: members.reduce((n, x) => n + x.t.size, 0), mtimeMs: 0, offsets: new Float64Array(1), rowCount: start,
    columns: [...columns, fileColumn, lineColumn],
    fieldTypes: [...merged, `${fileColumn}:str`, `${lineColumn}:num`].join(","),
    notes: [], ...(incomplete.length ? { incomplete: incomplete.join("; ") } : {}),
    indexBytes: members.reduce((n, x) => n + x.t.indexBytes + x.lines.byteLength, 0),
    union: { members: unionMembers, dataColumns: columns, fileColumn, lineColumn },
  };
  return { table, perFile, fileColumn, lineColumn, notes, ...(incomplete.length ? { incomplete: incomplete.join("; ") } : {}) };
}

/** The card lines that name the files: up to 20 with their row counts, then how many more. */
export function filesLines(t: Pick<UnionTable, "perFile" | "fileColumn" | "lineColumn">): string[] {
  const shown = t.perFile.slice(0, FILES_SHOWN).map((f) => `${f.shown} (${f.rows < 0 ? "unreadable" : `${f.rows} rows`})`);
  const more = t.perFile.length > FILES_SHOWN ? `, and ${t.perFile.length - FILES_SHOWN} more` : "";
  return [
    `Files (${t.perFile.length}): ${shown.join(", ")}${more}.`,
    `Each row has ${t.fileColumn} (its file) and ${t.lineColumn} (its line in that file), so you can filter or group by file, e.g. 'top 7 group by ${t.fileColumn} with count'.`,
  ];
}

/** Files that changed (size or modification time) or disappeared since they were read. */
export function changedFiles(files: UnionFile[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    try {
      const st = statSync(f.real);
      if (st.size !== f.size || st.mtimeMs !== f.mtimeMs) out.push(f.shown);
    } catch { out.push(`${f.shown} (gone)`); }
  }
  return out;
}
