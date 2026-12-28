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
