// The columns of each file, read from its first lines, for lens_open's description (round 21, 2026-12-28): Gemini
// opened the files without a query in 13 of 16 runs just to learn the columns, then queried: a model step per
// question. Cheap by design: at most PEEK_BYTES of each file, never a whole read.

import { closeSync, openSync, readSync, statSync } from "fs";
import { extname } from "path";
import { parseDelimited } from "./table";

const PEEK_BYTES = 64 * 1024;
const PEEK_ROWS = 20;
/** Above this many characters the columns are left out of the description (lens_open's card still gives them). */
export const COLUMNS_IN_DESCRIPTION = 1500;

function head(path: string): { text: string; whole: boolean } | null {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    fd = openSync(path, "r");
    const buf = Buffer.alloc(Math.min(PEEK_BYTES, size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.subarray(0, n).toString("utf8"), whole: n >= size };
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

/** A file's columns from its first lines, in first-seen order, or null when they cannot be told cheaply. */
export function peekColumns(path: string): string[] | null {
  const h = head(path);
  if (!h) return null;
  const ext = extname(path).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") {
    const nl = h.text.indexOf("\n");
    if (nl < 0 && !h.whole) return null;
    const first = (nl < 0 ? h.text : h.text.slice(0, nl)).replace(/\r$/, "").replace(/^﻿/, "");
    const row = parseDelimited(first + "\n", ext === ".tsv" ? "\t" : ",")[0];
    return row && row.length ? row : null;
  }
  const seen = new Set<string>();
  const add = (o: unknown) => { if (o && typeof o === "object" && !Array.isArray(o)) for (const k of Object.keys(o)) seen.add(k); };
  if (ext === ".jsonl" || ext === ".ndjson") {
    const lines = h.text.split("\n");
    if (!h.whole) lines.pop(); // a cut last line
    for (const l of lines.slice(0, PEEK_ROWS)) { if (!l.trim()) continue; try { add(JSON.parse(l)); } catch { return null; } }
  } else if (ext === ".json") {
    if (!h.whole) return null; // a JSON file larger than the peek: its card tells the columns
    let v: unknown;
    try { v = JSON.parse(h.text); } catch { return null; }
    if (!Array.isArray(v)) return null;
    for (const o of v.slice(0, PEEK_ROWS)) add(o);
  }
  return seen.size ? [...seen] : null;
}

/** "Columns: ..." for the description: once when every file has the same ones, else per file; null if too long. */
export function columnsLine(files: { path: string; full: string }[]): string | null {
  const per = files.map((f) => ({ path: f.path, cols: peekColumns(f.full) }));
  if (!per.length || per.some((p) => !p.cols)) return null;
  const key = (c: string[]) => c.join("\u0000");
  const same = per.every((p) => key(p.cols!) === key(per[0].cols!));
  const line = same
    ? `Columns${per.length > 1 ? " (every file)" : ""}: ${per[0].cols!.join(", ")}.`
    : `Columns: ${per.map((p) => `${p.path}: ${p.cols!.join(", ")}`).join("; ")}.`;
  return line.length <= COLUMNS_IN_DESCRIPTION ? line : null;
}

/** Files a description names: one entry per file, or one pattern for files in one folder with the same extension
 *  and columns (round 22: twelve monthly invoice files were named, with their columns, twelve times each in the
 *  description and the instructions, about 5,400 characters a model read before its first call). */
export interface FileGroup { label: string; files: number; bytes: number; cols: string[] | null }
export function fileGroups(files: { path: string; full: string; bytes?: number }[]): FileGroup[] {
  const slash = (p: string) => p.lastIndexOf("/");
  const dirOf = (p: string) => (slash(p) < 0 ? "" : p.slice(0, slash(p) + 1));
  const extOf = (p: string) => { const e = extname(p); return e ? e.toLowerCase() : ""; };
  const peeked = files.map((f) => ({ ...f, cols: peekColumns(f.full) }));
  const byKey = new Map<string, typeof peeked>();
  for (const f of peeked) {
    const k = `${dirOf(f.path)}\u0000${extOf(f.path)}`;
    const g = byKey.get(k);
    if (g) g.push(f); else byKey.set(k, [f]);
  }
  const out: FileGroup[] = [];
  const seen = new Set<string>();
  for (const f of peeked) {
    const k = `${dirOf(f.path)}\u0000${extOf(f.path)}`;
    if (seen.has(k)) continue;
    const g = byKey.get(k)!;
    const same = g.length > 1 && extOf(f.path) !== "" && g.every((x) => x.cols && x.cols.join("\u0000") === g[0].cols!.join("\u0000"));
    if (same) {
      seen.add(k);
      out.push({ label: `${dirOf(f.path)}*${extOf(f.path)}`, files: g.length, bytes: g.reduce((n, x) => n + (x.bytes ?? 0), 0), cols: g[0].cols });
    } else out.push({ label: f.path, files: 1, bytes: f.bytes ?? 0, cols: f.cols });
  }
  return out;
}

/** "Columns: ..." over file groups: once when every group has the same ones, else per group; null if too long. */
export function groupColumnsLine(groups: FileGroup[]): string | null {
  if (!groups.length || groups.some((g) => !g.cols)) return null;
  const key = (c: string[]) => c.join("\u0000");
  const same = groups.every((g) => key(g.cols!) === key(groups[0].cols!));
  const line = same
    ? `Columns${groups.length > 1 || groups[0].files > 1 ? " (every file)" : ""}: ${groups[0].cols!.join(", ")}.`
    : `Columns: ${groups.map((g) => `${g.label}: ${g.cols!.join(", ")}`).join("; ")}.`;
  return line.length <= COLUMNS_IN_DESCRIPTION ? line : null;
}
