// 4.5A: one lens handle over many files. `lens_open { path: "logs/*.jsonl" }` expands the pattern under the --root
// folders, reads every match, and keeps one table whose rows say which file and line they came from, so a question
// over a week of daily logs is one call instead of one open and one query per file.
import { readdirSync, readFileSync, statSync } from "fs";
import { extname, isAbsolute, join, relative, sep } from "path";
import { extractRows } from "./context";
import { EXACT_DIGITS, longNote, parseDelimited, quoteLongNumbers, raggedNote, typedRows } from "./table";

/** Most files one pattern may open (--max-files). */
export const DEFAULT_MAX_FILES = 200;
/** Files named one by one in a handle card; the rest are counted. */
const FILES_SHOWN = 20;
/** Folder depth searched below each root. */
const MAX_DEPTH = 16;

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

/**
 * The files under the roots that match the pattern, real paths deduplicated (two names for one file count once),
 * in a fixed order: by root, then by path in code-point order. Errors: no match, more than `maxFiles` (checked before
 * any file is read), or a pattern outside the roots.
 */
export function expandPattern(
  roots: string[], pattern: string, maxFiles: number, extensions: string[],
  resolve: (p: string) => { path: string } | { error: string },
): { files: UnionFile[]; notes: string[] } | { error: string } {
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
  const found: { full: string; shown: string }[] = [];
  let over = false;
  for (const { root, rel } of targets) {
    const re = patternToRegExp(rel);
    const walk = (dir: string, depth: number) => {
      if (over || depth > MAX_DEPTH) return;
      let names: string[];
      try { names = readdirSync(dir).sort(); } catch { return; }
      for (const n of names) {
        if (over) return;
        if (n.startsWith(".")) continue;
        const full = join(dir, n);
        let st;
        try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) { walk(full, depth + 1); continue; }
        const relPath = relative(root, full).split(sep).join("/");
        if (!extensions.includes(extname(n).toLowerCase()) || !re.test(relPath)) continue;
        found.push({ full, shown: roots.length > 1 ? full.split(sep).join("/") : relPath });
        // one more than the cap is enough to refuse: no file is read past this point
        if (found.length > maxFiles) over = true;
      }
    };
    walk(root, 0);
  }
  if (over) {
    return { error: `${pattern} matches more than ${maxFiles} files (--max-files). Use a narrower pattern, for example one month or one folder.` };
  }
  if (!found.length) return { error: `No table files match ${pattern} under the allowed folders (${extensions.join(", ")}).` };
  found.sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  const files: UnionFile[] = [];
  const notes: string[] = [];
  const seen = new Map<string, string>();
  for (const f of found) {
    const r = resolve(f.full);
    if ("error" in r) { notes.push(`${f.shown} left out: ${r.error}`); continue; }
    const same = seen.get(r.path);
    if (same) { notes.push(`${f.shown} is the same file as ${same} and is read once`); continue; }
    seen.set(r.path, f.shown);
    const st = statSync(r.path);
    files.push({ real: r.path, shown: f.shown, size: st.size, mtimeMs: st.mtimeMs });
  }
  if (!files.length) return { error: `No readable table files match ${pattern}: ${notes.join("; ")}.` };
  return { files, notes };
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
export function readUnion(files: UnionFile[], budgetBytes: number, estimate: (rows: Record<string, unknown>[]) => number): UnionTable | { error: string } {
  const parsed: { f: UnionFile; rows: Record<string, unknown>[]; lines: number[]; notes: string[]; incomplete?: string; error?: string; lineKind?: string }[] = [];
  let textBytes = 0, estBytes = 0;
  for (const f of files) {
    let text: string;
    try { text = readFileSync(f.real, "utf8"); } catch (e) { parsed.push({ f, rows: [], lines: [], notes: [], error: (e as Error).message }); continue; }
    textBytes += Buffer.byteLength(text);
    try {
      const r = rowsWithLines(f.real, text);
      estBytes += estimate(r.rows) + r.rows.length * 64; // the two source columns
      if (estBytes > budgetBytes) {
        return { error: `the rows of the files matched so far (${files.indexOf(f) + 1} of ${files.length}) need more than --max-memory-mb once parsed; a pattern over files this large is not streamed from disk yet. Use a narrower pattern or raise --max-memory-mb.` };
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

/** The card lines that name the files: up to 20 with their row counts, then how many more. */
export function filesLines(t: UnionTable): string[] {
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
