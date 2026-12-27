// The exact recount of an answer that aggregates derived values which are not exact numbers (arith.ts).
//
// compute aggregates the numbers it is given, so a derived value of 1/3 reaches it as 0.3333333333333333 and
// 1/3 + 2/3 comes out as 0.9999999999999999. When an aggregated derived column has such values, the answer is
// recounted here on the exact fractions: the rows the filter matches come from compute itself (one `rank group by`
// over a row index, so the filter means exactly what it means to compute), and sum, avg, min, max and median, alone
// or as `top|bottom N group by G with sum|avg`, are recomputed exactly. The exact value replaces compute's; a value
// whose decimal repeats is written to 30 places and also given as a fraction (`value_fraction`). Any other shape of
// query over such a column cannot be recounted and is reported as not checked.

import { runCompute } from "jdogo/compute";
import { Dec, add, cmp, decToText, div, sub, toNumber } from "./decimal";

type Row = Record<string, unknown>;

export type ExactOutcome =
  | { kind: "none" } // nothing aggregated is inexact: compute's answer stands
  | { kind: "recounted" } // exact
  | { kind: "rounded" } // recounted, but a sum was taken in fixed point (value_rounding)
  | { kind: "unsupported"; reason: string }
  | { kind: "mismatch"; reason: string };

/**
 * Above this many distinct denominators an exact sum is not attempted: combining them makes the denominator grow with
 * every one (thousands of different error rates took seconds for a few thousand rows). The sum is then taken in fixed
 * point at FIXED_PLACES decimal places, which is cheap, and labelled as rounded (`value_rounding`).
 */
export const EXACT_DENOMINATOR_LIMIT = 200;
const FIXED_PLACES = 40;
const SCALAR = /^\s*(sum|avg|min|max|median)\s*\(\s*(__expr\d+)\s*\)\s*(?:where\s+([\s\S]+))?$/i;
const GROUPED = /^\s*(top|bottom)\s+(\d+)\s+group\s+by\s+([A-Za-z_][\w.]*)\s+with\s+(sum|avg)\s*\(\s*(__expr\d+)\s*\)\s*(?:where\s+([\s\S]+))?$/i;
const AGG_ARG = /\b(?:sum|avg|min|max|median)\s*\(\s*(__expr\d+)\s*\)/gi;

function valueAt(row: Row, path: string): unknown {
  if (!path.includes(".") || Object.prototype.hasOwnProperty.call(row, path)) return row[path];
  let v: unknown = row;
  for (const part of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Row)[part];
  }
  return v;
}

/** A column name no row has, for the row index the recount adds. */
function freeColumn(rows: Row[]): string {
  const taken = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) taken.add(k);
  let name = "__jdogo_row";
  for (let i = 2; taken.has(name); i++) name = `__jdogo_row${i}`;
  return name;
}

/**
 * Rows the filter matches, by compute's own reading of it; null when compute cannot list them, or when the list does
 * not have as many rows as compute counts for the same filter on the original rows (the index must not change what
 * the filter selects).
 */
function matchedRows(where: string | undefined, rows: Row[]): number[] | null {
  if (!where) return rows.map((_, i) => i);
  const index = freeColumn(rows);
  const indexed = rows.map((r, i) => ({ ...r, [index]: i }));
  const r = runCompute(`rank group by ${index} with count where ${where}`, indexed);
  if (!r.ok || !Array.isArray(r.value)) return null;
  const count = runCompute(`count where ${where}`, rows);
  if (!count.ok || Number(count.value) !== r.value.length) return null;
  return (r.value as unknown[]).map(Number).sort((a, b) => a - b);
}

/** A sum or average; `err` bounds its distance from the exact value when it had to be taken in fixed point. */
interface Agg { v: Dec; err?: Dec }

/**
 * The sum: numerators are added per denominator first, so only the distinct denominators are combined; exactly up to
 * EXACT_DENOMINATOR_LIMIT of them, otherwise in fixed point (each denominator's share rounded once).
 */
function sumOf(vals: Dec[]): Agg {
  const byDen = new Map<bigint, bigint>();
  for (const v of vals) byDen.set(v.d, (byDen.get(v.d) ?? BigInt(0)) + v.n);
  if (byDen.size <= EXACT_DENOMINATOR_LIMIT) {
    let total: Dec = { n: BigInt(0), d: BigInt(1) };
    for (const [d, n] of byDen) total = add(total, { n, d });
    return { v: total };
  }
  const scale = BigInt(10) ** BigInt(FIXED_PLACES);
  let fixed = BigInt(0);
  for (const [d, n] of byDen) {
    const q = (n * scale * BigInt(2) + (n < BigInt(0) ? -d : d)) / (d * BigInt(2)); // nearest
    fixed += q;
  }
  // each share is off by at most half a unit in the last place
  return { v: { n: fixed, d: scale }, err: { n: BigInt(byDen.size), d: scale * BigInt(2) } };
}

function aggregateOf(name: string, vals: Dec[]): Agg | null {
  if (!vals.length) return null;
  if (name === "sum") return sumOf(vals);
  if (name === "avg") {
    const s = sumOf(vals);
    const count = { n: BigInt(vals.length), d: BigInt(1) };
    return { v: div(s.v, count)!, err: s.err && div(s.err, count)! };
  }
  return { v: aggregate(name, vals)! };
}

function aggregate(name: string, vals: Dec[]): Dec | null {
  if (!vals.length) return null;
  switch (name) {
    case "min": return vals.reduce((a, b) => (cmp(b, a) < 0 ? b : a));
    case "max": return vals.reduce((a, b) => (cmp(b, a) > 0 ? b : a));
    default: { // median
      const s = [...vals].sort(cmp);
      const m = s.length >> 1;
      return s.length % 2 ? s[m] : div(add(s[m - 1], s[m]), { n: BigInt(2), d: BigInt(1) });
    }
  }
}

/** A number when it is exactly the value, otherwise the decimal text (30 places for a repeating decimal). */
export function exactValue(v: Dec): { value: number | string; fraction?: string } {
  const t = toNumber(v);
  if (t.exact) return { value: t.value };
  const { text, repeating } = decToText(v);
  return repeating ? { value: text, fraction: `${v.n}/${v.d}` } : { value: text };
}

/** Shown to 30 decimal places: the value of a sum that had to be taken in fixed point. */
function roundedValue(v: Dec): { value: number | string } {
  const scale = BigInt(10) ** BigInt(30);
  const num = v.n * scale;
  const q = (num * BigInt(2) + (num < BigInt(0) ? -v.d : v.d)) / (v.d * BigInt(2));
  return { value: exactValue({ n: q, d: scale }).value };
}

const ROUNDING_NOTE = `more than ${EXACT_DENOMINATOR_LIMIT} distinct denominators: summed in fixed point at ${FIXED_PLACES} decimal places (each denominator's share rounded once), shown to 30 places`;

/**
 * The bound on |shown value - exact value| for a fixed-point result: its own error plus rounding to 30 places
 * (half a unit in the 30th place). Written as a power of ten at or above the bound, e.g. "1e-30".
 */
function errorBound(err: Dec): string {
  const total = add(err, { n: BigInt(5), d: BigInt(10) ** BigInt(31) });
  for (let k = 30; k > 0; k--) if (cmp(total, { n: BigInt(1), d: BigInt(10) ** BigInt(k) }) <= 0) return `1e-${k}`;
  return decToText(total).text;
}

/** Relative agreement, so two small values that differ by a factor of two never count as equal. */
const close = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/**
 * Recounts `payload` (compute's answer to `expr`, over `rows`) exactly when it aggregates an inexact derived column,
 * and rewrites its value(s) in place. compute's own value must agree with the exact one up to floating-point
 * rounding, and the recount must cover the rows compute matched, or the outcome is a mismatch.
 */
export function exactAggregate(
  payload: Record<string, unknown>,
  expr: string,
  rows: Row[],
  exact: Record<string, (Dec | null)[]>,
  inexact: Record<string, number>,
): ExactOutcome {
  const aggregated = [...expr.matchAll(AGG_ARG)].map((m) => m[1]);
  if (!aggregated.some((c) => (inexact[c] ?? 0) > 0)) return { kind: "none" };

  const scalar = SCALAR.exec(expr);
  if (scalar && !Array.isArray(payload.value)) {
    const [, fn, col, where] = scalar;
    const idx = matchedRows(where, rows);
    if (!idx) return { kind: "unsupported", reason: "the matched rows could not be listed for an exact recount" };
    if (typeof payload.matched_rows === "number" && payload.matched_rows !== idx.length) {
      return { kind: "mismatch", reason: `the exact recount matched ${idx.length} rows, compute ${payload.matched_rows}` };
    }
    const vals = idx.map((i) => exact[col][i]).filter((v): v is Dec => v !== null);
    const a = aggregateOf(fn.toLowerCase(), vals);
    if (a === null) return { kind: "recounted" };
    const before = Number(payload.value);
    if (!close(before, toNumber(a.v).value)) return { kind: "mismatch", reason: `the exact recount is ${decToText(a.v).text}, compute gave ${String(payload.value)}` };
    if (a.err) {
      payload.value = roundedValue(a.v).value;
      payload.value_rounding = ROUNDING_NOTE;
      payload.value_error_bound = errorBound(a.err);
      return { kind: "rounded" };
    }
    const out = exactValue(a.v);
    payload.value = out.value;
    if (out.fraction) payload.value_fraction = out.fraction;
    return { kind: "recounted" };
  }

  const grouped = GROUPED.exec(expr);
  if (grouped && Array.isArray(payload.groups)) {
    const [, order, , groupCol, fn, col, where] = grouped;
    const idx = matchedRows(where, rows);
    if (!idx) return { kind: "unsupported", reason: "the matched rows could not be listed for an exact recount" };
    const byGroup = new Map<string, Dec[]>();
    for (const i of idx) {
      const v = exact[col][i];
      if (v === null) continue;
      const key = String(valueAt(rows[i], groupCol));
      const list = byGroup.get(key);
      if (list) list.push(v); else byGroup.set(key, [v]);
    }
    const score = new Map<string, Agg>();
    for (const [k, vals] of byGroup) score.set(k, aggregateOf(fn.toLowerCase(), vals)!);
    const listed = payload.groups as Array<{ group: unknown; value: unknown }>;
    // > 0: a ranks above b; 0: tied, or (fixed point) too close to tell apart
    const better = (a: Agg, b: Agg) => {
      const c = order.toLowerCase() === "top" ? cmp(a.v, b.v) : cmp(b.v, a.v);
      if (c === 0 || (!a.err && !b.err)) return c;
      const gap = sub(a.v, b.v);
      const margin = add(a.err ?? { n: BigInt(0), d: BigInt(1) }, b.err ?? { n: BigInt(0), d: BigInt(1) });
      return cmp(gap.n < BigInt(0) ? { n: -gap.n, d: gap.d } : gap, margin) <= 0 ? 0 : c;
    };
    // the listed groups must be in exact order, and no unlisted group may rank above the last one listed
    for (let i = 0; i < listed.length; i++) {
      const s = score.get(String(listed[i].group));
      if (!s) return { kind: "mismatch", reason: `group ${String(listed[i].group)} has no value in the exact recount` };
      if (!close(Number(listed[i].value), toNumber(s.v).value)) return { kind: "mismatch", reason: `group ${String(listed[i].group)}: exact ${decToText(s.v).text}, compute gave ${String(listed[i].value)}` };
      if (i > 0 && better(s, score.get(String(listed[i - 1].group))!) > 0) return { kind: "mismatch", reason: "the exact recount orders the groups differently" };
    }
    const shown = new Set(listed.map((g) => String(g.group)));
    const last = listed.length ? score.get(String(listed[listed.length - 1].group)) : undefined;
    if (last) for (const [k, s] of score) if (!shown.has(k) && better(s, last) > 0) return { kind: "mismatch", reason: `group ${k} ranks above the listed groups in the exact recount` };
    // the answer's own groups (the top or bottom N): no other group may tie with or rank above the last of them, or
    // compute's pick was decided by floating-point rounding
    const chosen = (Array.isArray(payload.value) ? payload.value : [payload.value]).map(String);
    const lastChosen = chosen.length ? score.get(chosen[chosen.length - 1]) : undefined;
    if (lastChosen) {
      for (const [k, s] of score) {
        if (chosen.includes(k)) continue;
        const b = better(s, lastChosen);
        if (b >= 0) return { kind: "mismatch", reason: `group ${k} ${b > 0 ? "ranks above" : "ties with (or is too close to tell from)"} group ${chosen[chosen.length - 1]} in the exact recount` };
      }
    }
    let rounded = false;
    let worst: Dec | undefined;
    for (const g of listed) {
      const a = score.get(String(g.group))!;
      if (a.err) {
        g.value = roundedValue(a.v).value;
        rounded = true;
        if (!worst || cmp(a.err, worst) > 0) worst = a.err;
        continue;
      }
      const out = exactValue(a.v);
      g.value = out.value;
      if (out.fraction) (g as Record<string, unknown>).value_fraction = out.fraction;
    }
    if (rounded) { payload.value_rounding = ROUNDING_NOTE; payload.value_error_bound = errorBound(worst!); return { kind: "rounded" }; }
    return { kind: "recounted" };
  }

  return { kind: "unsupported", reason: "this form of query cannot be recounted exactly over repeating decimals (sum, avg, min, max, median, and top/bottom N group by with sum or avg can; for `sum(x) group by g` write `top N group by g with sum(x)`)" };
}
