// Filtered row listing for jdogo_query, which jdogo/compute's grammar does not have (every query needs an aggregate).
//
// Accepted when the grammar rejects a query:
//   <columns> where <condition>            e.g. `order_id where status = "refunded"`, `name, cpu_m where cpu_m > 1500`
//   all|*|rows where <condition>            every column
//   select|list|show|find|get ... where     the same, with a leading verb
//   <condition>                             a bare condition the grammar accepts after `count where`
// each with an optional trailing `limit N` (and `offset N`). The condition is evaluated by jdogo/compute itself
// (`count where <condition>`), so a listing matches exactly the rows a count with that filter counts; arithmetic
// between columns reaches it through arith.ts first.

import { runCompute, verifyResult } from "jdogo/compute";

type Row = Record<string, unknown>;

export const LIST_DEFAULT_LIMIT = 100;
export const LIST_MAX_LIMIT = 200;
const BLOCK = 256;

const VERBS = /^(?:select|list|show|find|get)\s+/i;
const ALL = /^(?:\*|all|all\s+rows|rows?|everything)$/i;

function valueAt(row: Row, path: string): unknown {
  if (!path.includes(".") || Object.prototype.hasOwnProperty.call(row, path)) return row[path];
  let v: unknown = row;
  for (const part of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Row)[part];
  }
  return v;
}

/**
 * Indices of the rows matching `condition`, in row order, evaluated by jdogo/compute itself. (Its row_refs hold IDs
 * when the rows have an ID column, so they cannot be used as positions.) Blocks with no match are skipped whole.
 */
function matchingRows(condition: string, rows: Row[]): { refs: number[] } | { error: string } {
  const q = `count where ${condition}`;
  const refs: number[] = [];
  for (let start = 0; start < rows.length; start += BLOCK) {
    const block = rows.slice(start, start + BLOCK);
    const r = runCompute(q, block);
    if (!r.ok) return { error: r.error ?? "evaluation failed" };
    if (r.value === 0) continue;
    for (let i = 0; i < block.length; i++) {
      const one = runCompute(q, [block[i]]);
      if (one.ok && one.value === 1) refs.push(start + i);
    }
  }
  return { refs };
}

export interface ListingRequest { columns: string[] | "all"; condition: string; limit?: number; offset?: number }

/** Recognizes a listing query; null when the text is not one. */
export function parseListing(expr: string, knownColumn: (name: string) => boolean): ListingRequest | null {
  let s = expr.trim().replace(/\s+/g, " ").replace(/;$/, "");
  let limit: number | undefined;
  let offset: number | undefined;
  for (;;) {
    const m = /\s+(limit|offset)\s+(\d+)$/i.exec(s);
    if (!m) break;
    if (m[1].toLowerCase() === "limit") limit = Number(m[2]); else offset = Number(m[2]);
    s = s.slice(0, m.index);
  }
  s = s.replace(VERBS, "");
  const w = /^(.*?)\s*\bwhere\s+(.+)$/i.exec(s);
  if (w) {
    const head = w[1].trim();
    const condition = w[2].trim();
    if (head === "" || ALL.test(head)) return { columns: "all", condition, limit, offset };
    const cols = head.split(/\s*,\s*/);
    if (cols.every((c) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(c) && knownColumn(c))) return { columns: cols, condition, limit, offset };
    return null;
  }
  // a bare condition: it must start with a column and contain a comparison
  const first = /^\(?\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(s);
  if (first && knownColumn(first[1]) && /(?:!=|<>|>=|<=|=|<|>|\bin\b|\blike\b|\bcontains\b)/i.test(s)) {
    return { columns: "all", condition: s, limit, offset };
  }
  return null;
}

export interface ListingResult {
  columns: string[];
  values?: unknown[];
  rows?: unknown[][];
  matched_rows: number;
  returned: number;
  offset: number;
  next_offset?: number;
  verified: string;
}

/**
 * Lists the rows matching a listing request. `hidden` columns (derived ones) are left out of "all".
 * Returns an error text when the condition does not parse, so the caller can report the original error instead.
 */
export function listRows(req: ListingRequest, rows: Row[], hidden: Set<string>, argOffset?: number, argLimit?: number): ListingResult | { error: string } {
  const m = matchingRows(req.condition, rows);
  if ("error" in m) return m;
  let columns: string[];
  if (req.columns === "all") {
    const seen = new Set<string>();
    columns = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k) && !hidden.has(k)) { seen.add(k); columns.push(k); }
  } else columns = req.columns;
  const offset = Math.max(0, req.offset ?? argOffset ?? 0);
  const limit = Math.min(Math.max(1, req.limit ?? argLimit ?? LIST_DEFAULT_LIMIT), LIST_MAX_LIMIT);
  const page = m.refs.slice(offset, offset + limit).map((i) => rows[i]);
  // the independent check: jdogo/compute's own count with the same filter, verified by its recount
  const count = runCompute(`count where ${req.condition}`, rows);
  let verified = "not checked";
  if (count.ok && count.value === m.refs.length) {
    verified = verifyResult(`count where ${req.condition}`, rows, count.value);
  } else if (count.ok) verified = `mismatch: count says ${count.value}, listing found ${m.refs.length}`;
  const out: ListingResult = {
    columns,
    matched_rows: m.refs.length,
    returned: page.length,
    offset,
    verified,
  };
  if (columns.length === 1) out.values = page.map((r) => valueAt(r, columns[0]) ?? null);
  else out.rows = page.map((r) => columns.map((c) => valueAt(r, c) ?? null));
  if (offset + page.length < m.refs.length) out.next_offset = offset + page.length;
  return out;
}
