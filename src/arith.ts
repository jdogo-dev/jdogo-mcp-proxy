// Arithmetic between columns for jdogo_query, which jdogo/compute's grammar does not have.
//
// When a query fails to parse, the proxy looks for arithmetic over columns (`errors / requests`,
// `price * qty`, `(a + b) / 2`) and for comparisons between two columns (`errors > threshold`).
// Each one becomes a derived column computed per row; the query is rewritten to use it and run
// again through the normal path, so word-order fixes, group by, ties and the independent check
// all still apply. A derived value is null when an operand is missing or not a number, or when a
// divisor is 0; such rows do not match a comparison and are left out of aggregates.
//
// 4.4.1: values are computed exactly, as fractions of the decimals as written (decimal.ts), so 0.1 * 3 is 0.3,
// 1/3 = 2/6, and `price * qty > total` holds only when it is true of the written values. Comparisons with a column or
// a number are decided on the exact fractions (pass 2), never on the rounded number compute would see. compute gets
// each derived value as the nearest number; when an aggregated column has values that are not exact numbers
// (repeating decimals), exact-aggregate.ts recounts the answer on the fractions. A value with more than 17
// significant digits (`rounded_rows`) or beyond the number range (`overflow_rows`) makes the answer not checked.
// Each value is also recomputed with plain floating point as an independent check: a difference beyond rounding is
// a mismatch.

import { Dec, add, cmp, decOfNumber, div, mul, neg, parseDec, sub, toNumber } from "./decimal";

type Row = Record<string, unknown>;

interface Tok { kind: "str" | "num" | "ident" | "op" | "lp" | "rp" | "cmp" | "comma" | "ws" | "other"; text: string }

const KEYWORDS = new Set([
  "where", "and", "or", "not", "with", "group", "by", "top", "bottom", "rank", "count", "sum", "avg", "min", "max",
  "median", "distinct", "having", "in", "like", "contains", "null", "true", "false", "asc", "desc", "limit",
  "between", "is", "order", "ratio", "percent",
]);
const FUNCTIONS = new Set(["count", "sum", "avg", "min", "max", "median", "distinct", "ratio", "percent"]);

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    let m: RegExpExecArray | null;
    const rest = s.slice(i);
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += s[j] === "\\" ? 2 : 1;
      out.push({ kind: "str", text: s.slice(i, j + 1) });
      i = j + 1;
    } else if ((m = /^\s+/.exec(rest))) { out.push({ kind: "ws", text: m[0] }); i += m[0].length; }
    else if ((m = /^\d+(?:\.\d+)?/.exec(rest))) { out.push({ kind: "num", text: m[0] }); i += m[0].length; }
    else if ((m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest))) { out.push({ kind: "ident", text: m[0] }); i += m[0].length; }
    else if ((m = /^(?:>=|<=|!=|<>|==|=|<|>)/.exec(rest))) { out.push({ kind: "cmp", text: m[0] }); i += m[0].length; }
    else if ("+-*/".includes(c)) { out.push({ kind: "op", text: c }); i++; }
    else if (c === "(") { out.push({ kind: "lp", text: c }); i++; }
    else if (c === ")") { out.push({ kind: "rp", text: c }); i++; }
    else if (c === ",") { out.push({ kind: "comma", text: c }); i++; }
    else { out.push({ kind: "other", text: c }); i++; }
  }
  return out;
}

function valueAt(row: Row, path: string): unknown {
  if (!path.includes(".") || Object.prototype.hasOwnProperty.call(row, path)) return row[path];
  let v: unknown = row;
  for (const part of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Row)[part];
  }
  return v;
}

/** A column value as the decimal it is written as: numbers by their shortest text, numeric strings by their text. */
function decAt(row: Row, path: string): Dec | null {
  const v = valueAt(row, path);
  if (typeof v === "number") return decOfNumber(v);
  if (typeof v === "string") return parseDec(v);
  return null;
}

function numberAt(row: Row, path: string): number | null {
  const v = valueAt(row, path);
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\s*$/i.test(v)) return Number(v);
  return null;
}

type Node = { num: number; text: string } | { col: string } | { neg: Node } | { op: string; a: Node; b: Node };

// Recursive descent over the non-space tokens of a span; null when they are not one arithmetic expression.
function parseArith(toks: Tok[]): Node | null {
  let p = 0;
  const expr = (): Node | null => {
    let a = term();
    while (a && p < toks.length && (toks[p].text === "+" || toks[p].text === "-")) {
      const op = toks[p++].text;
      const b = term();
      if (!b) return null;
      a = { op, a, b };
    }
    return a;
  };
  const term = (): Node | null => {
    let a = factor();
    while (a && p < toks.length && (toks[p].text === "*" || toks[p].text === "/")) {
      const op = toks[p++].text;
      const b = factor();
      if (!b) return null;
      a = { op, a, b };
    }
    return a;
  };
  const factor = (): Node | null => {
    const t = toks[p];
    if (!t) return null;
    if (t.text === "-") { p++; const f = factor(); return f ? { neg: f } : null; }
    if (t.kind === "num") { p++; return { num: Number(t.text), text: t.text }; }
    if (t.kind === "ident") { p++; return { col: t.text }; }
    if (t.kind === "lp") {
      p++;
      const e = expr();
      if (!e || toks[p]?.kind !== "rp") return null;
      p++;
      return e;
    }
    return null;
  };
  const node = expr();
  return node && p === toks.length ? node : null;
}

/** Exact evaluation; null as in evalArith (an operand missing or not a number, or a divisor of 0). */
function evalExact(n: Node, row: Row): Dec | null {
  if ("num" in n) return parseDec(n.text);
  if ("col" in n) return decAt(row, n.col);
  if ("neg" in n) { const v = evalExact(n.neg, row); return v === null ? null : neg(v); }
  const a = evalExact(n.a, row);
  const b = evalExact(n.b, row);
  if (a === null || b === null) return null;
  switch (n.op) {
    case "+": return add(a, b);
    case "-": return sub(a, b);
    case "*": return mul(a, b);
    default: return div(a, b);
  }
}

/** The independent check: the same expression in plain floating point. */
function evalArith(n: Node, row: Row): number | null {
  if ("num" in n) return n.num;
  if ("col" in n) return numberAt(row, n.col);
  if ("neg" in n) { const v = evalArith(n.neg, row); return v === null ? null : -v; }
  const a = evalArith(n.a, row);
  const b = evalArith(n.b, row);
  if (a === null || b === null) return null;
  let v: number;
  switch (n.op) {
    case "+": v = a + b; break;
    case "-": v = a - b; break;
    case "*": v = a * b; break;
    default: if (b === 0) return null; v = a / b;
  }
  return Number.isFinite(v) ? v : null;
}

function columnsOf(n: Node, out: string[] = []): string[] {
  if ("col" in n) out.push(n.col);
  else if ("neg" in n) columnsOf(n.neg, out);
  else if ("op" in n) { columnsOf(n.a, out); columnsOf(n.b, out); }
  return out;
}

function compare(a: unknown, op: string, b: unknown): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  // ordering compares numbers, numeric text included (as in arithmetic); equality between two numbers is numeric.
  // Both sides are compared as exact decimals (a derived value as computed, before any rounding to a number).
  const ordering = op !== "=" && op !== "==" && op !== "!=" && op !== "<>";
  const asDec = (v: unknown): Dec | null => (isDec(v) ? v : typeof v === "number" ? decOfNumber(v)
    : ordering && typeof v === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(v) ? parseDec(v) : null);
  const na = asDec(a);
  const nb = asDec(b);
  if (na !== null && nb !== null) {
    const c = cmp(na, nb);
    switch (op) {
      case ">": return c > 0 ? 1 : 0;
      case "<": return c < 0 ? 1 : 0;
      case ">=": return c >= 0 ? 1 : 0;
      case "<=": return c <= 0 ? 1 : 0;
      case "!=": case "<>": return c !== 0 ? 1 : 0;
      default: return c === 0 ? 1 : 0;
    }
  }
  if (op === "=" || op === "==") return String(a) === String(b) ? 1 : 0;
  if (op === "!=" || op === "<>") return String(a) !== String(b) ? 1 : 0;
  return null; // ordering between values that are not both numbers is not defined
}

function isDec(v: unknown): v is Dec {
  return typeof v === "object" && v !== null && typeof (v as Dec).n === "bigint" && typeof (v as Dec).d === "bigint";
}

/**
 * `rounded_rows`: rows whose value has a decimal that ends but could not be given to the aggregation as a number
 * that reads back exactly (more than 17 significant digits). `mismatch_rows`: rows where the floating-point recount
 * disagreed beyond rounding (a fault; the answer is then reported as a mismatch).
 */
export interface DerivedColumn { column: string; formula: string; null_rows: number; rounded_rows?: number; mismatch_rows?: number; overflow_rows?: number }
/**
 * `exact[column]`: the exact value behind each row's derived number (null where the row has none), for the exact
 * recount of sums, averages, medians and extremes (exactAggregate). `inexact[column]`: rows whose number is not exactly
 * that value (a repeating decimal such as 1/3, or more than 17 significant digits).
 */
export interface Derivation { expr: string; rows: Row[]; derived: DerivedColumn[]; exact: Record<string, (Dec | null)[]>; inexact: Record<string, number> }

/**
 * Rewrites a query that uses arithmetic over columns, or compares two columns, into one over derived columns.
 * Returns null when the query has neither, so the caller reports the original parse error.
 */
export function deriveArithmetic(expr: string, rows: Row[]): Derivation | null {
  const columns = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) columns.add(k);
  const isColumn = (name: string) => !KEYWORDS.has(name.toLowerCase()) && (columns.has(name) || (name.includes(".") && columns.has(name.split(".")[0])));
  const derived: DerivedColumn[] = [];
  const values: (number | null)[][] = [];
  const inexact: Record<string, number> = {};
  const exact: (Dec | null)[][] = []; // the exact value behind each numeric derived value (comparisons use these)
  let n = 0;
  const freshName = () => {
    let name: string;
    do name = `__expr${++n}`; while (columns.has(name));
    return name;
  };
  const addColumn = (formula: string, compute: (r: Row, i: number) => number | null, decs?: (Dec | null)[], extra?: Partial<DerivedColumn>) => {
    const name = freshName();
    const vals = rows.map((r, i) => compute(r, i));
    derived.push({ column: name, formula, null_rows: vals.filter((v) => v === null).length, ...extra });
    values.push(vals);
    exact.push(decs ?? vals.map(() => null));
    columns.add(name);
    return name;
  };
  // A numeric derived column: exact values, the numbers compute sees, and the floating-point recount.
  const addArithColumn = (formula: string, node: Node) => {
    const decs: (Dec | null)[] = [];
    const nums: (number | null)[] = [];
    let rounded = 0;
    let mismatch = 0;
    let overflow = 0;
    let notExact = 0;
    rows.forEach((r) => {
      const d = evalExact(node, r);
      const f = evalArith(node, r);
      decs.push(d);
      if (d === null) { nums.push(null); if (f !== null) mismatch++; return; }
      const { value, exact: isExact, repeating } = toNumber(d);
      // beyond the number range (about 1.8e308): no number can carry it, so the row is left out and the answer is
      // reported as incomplete (see withDerivedColumns)
      if (!Number.isFinite(value)) { nums.push(null); decs[decs.length - 1] = null; overflow++; return; }
      if (!isExact && !repeating) rounded++;
      if (!isExact) notExact++;
      nums.push(value);
      // the recount differs from the exact value only by floating-point rounding
      if (f === null || Math.abs(f - value) > 1e-9 * Math.max(1, Math.abs(value))) mismatch++;
    });
    const name = addColumn(formula, (_r, i) => nums[i], decs, { ...(rounded ? { rounded_rows: rounded } : {}), ...(mismatch ? { mismatch_rows: mismatch } : {}), ...(overflow ? { overflow_rows: overflow } : {}) });
    inexact[name] = notExact;
    return name;
  };
  const derivedValue = (name: string, i: number, r: Row): unknown => {
    const k = derived.findIndex((d) => d.column === name);
    if (k < 0) return valueAt(r, name);
    return exact[k][i] ?? values[k][i];
  };

  // Pass 1: arithmetic spans -> numeric derived columns.
  let toks = tokenize(expr);
  const out: string[] = [];
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    const prev = (() => { for (let j = i - 1; j >= 0; j--) if (toks[j].kind !== "ws") return toks[j]; return null; })();
    const startsSpan = (t.kind === "ident" && isColumn(t.text)) || t.kind === "num"
      || (t.kind === "lp" && !(prev && prev.kind === "ident" && FUNCTIONS.has(prev.text.toLowerCase())))
      || (t.text === "-" && (!prev || prev.kind === "cmp" || prev.kind === "lp" || prev.kind === "comma"));
    if (!startsSpan) { out.push(t.text); i++; continue; }
    // the longest run of operand/operator/paren tokens from here
    let j = i;
    let last = i - 1;
    while (j < toks.length) {
      const k = toks[j];
      if (k.kind === "ws") { j++; continue; }
      const ok = k.kind === "num" || k.kind === "op" || k.kind === "lp" || k.kind === "rp" || (k.kind === "ident" && isColumn(k.text));
      if (!ok) break;
      last = j;
      j++;
    }
    // trim unbalanced parentheses at the edges, then accept only real arithmetic over at least one column
    let lo = i;
    let hi = last;
    const sig = () => toks.slice(lo, hi + 1).filter((k) => k.kind !== "ws");
    for (let guard = 0; guard < 64; guard++) {
      const s = sig();
      let depth = 0;
      let minDepth = 0;
      for (const k of s) { if (k.kind === "lp") depth++; else if (k.kind === "rp") { depth--; minDepth = Math.min(minDepth, depth); } }
      if (minDepth < 0 && toks[hi]?.kind === "rp") { hi--; while (hi > lo && toks[hi].kind === "ws") hi--; continue; }
      if (depth > 0 && toks[lo]?.kind === "lp") { lo++; while (lo < hi && toks[lo].kind === "ws") lo++; continue; }
      break;
    }
    const s = sig();
    const node = s.length ? parseArith(s) : null;
    const hasOp = s.some((k) => k.kind === "op" && !(k.text === "-" && s.length === 2));
    const cols = node ? columnsOf(node) : [];
    if (node && hasOp && cols.length > 0 && cols.every(isColumn)) {
      for (let k = i; k < lo; k++) out.push(toks[k].text);
      const formula = s.map((k) => k.text).join(" ").replace(/\( /g, "(").replace(/ \)/g, ")");
      out.push(addArithColumn(formula, node));
      for (let k = hi + 1; k <= last; k++) out.push(toks[k].text);
      i = last + 1;
    } else {
      out.push(t.text);
      i++;
    }
  }
  let rewritten = out.join("");

  // Pass 2: `<column> <cmp> <column>`, and `<derived> <cmp> <number>` (either way round), -> a 0/1 derived column
  // compared with 1, decided on exact values. A derived value compared with a number must not go through compute:
  // there it is a rounded double, so `a / b > 0.3333333333333333` and `a / b > c` (c = 0.3333333333333333) would
  // disagree.
  toks = tokenize(rewritten);
  const sig2 = toks.map((t, k) => ({ t, k })).filter((x) => x.t.kind !== "ws");
  const parts: string[] = toks.map((t) => t.text);
  const isDerived = (t: Tok) => t.kind === "ident" && derived.some((d) => d.column === t.text);
  const flipOp: Record<string, string> = { ">": "<", "<": ">", ">=": "<=", "<=": ">=" };
  for (let s = 0; s + 2 < sig2.length; s++) {
    // a number literal, with an optional sign token in front, on either side of a derived column
    const lit = (at: number): { dec: Dec; len: number; text: string } | null => {
      const t0 = sig2[at]?.t;
      if (!t0) return null;
      if (t0.kind === "num") return { dec: parseDec(t0.text)!, len: 1, text: t0.text };
      const t1 = sig2[at + 1]?.t;
      if (t0.kind === "op" && t0.text === "-" && t1?.kind === "num") return { dec: neg(parseDec(t1.text)!), len: 2, text: `-${t1.text}` };
      return null;
    };
    {
      const a0 = sig2[s].t;
      const c0 = sig2[s + 1]?.t;
      const prev = sig2[s - 1]?.t;
      // `<derived> <cmp> <number>`; the number must not start further arithmetic (pass 1 took any such span)
      const r0 = isDerived(a0) && c0?.kind === "cmp" ? lit(s + 2) : null;
      const right = r0 && sig2[s + 2 + r0.len]?.t.kind !== "op" ? r0 : null;
      const leftLit = !right && (!prev || prev.kind !== "op") ? lit(s) : null;
      const left = leftLit && sig2[s + leftLit.len]?.t.kind === "cmp" && sig2[s + leftLit.len + 1] && isDerived(sig2[s + leftLit.len + 1].t) ? leftLit : null;
      if (right || left) {
        const col = right ? a0.text : sig2[s + left!.len + 1].t.text;
        const opTok = right ? c0!.text : sig2[s + left!.len].t.text;
        const op = right ? opTok : (flipOp[opTok] ?? opTok);
        const litv = (right ?? left)!;
        const end = right ? s + 1 + litv.len : s + litv.len + 1;
        const name = addColumn(right ? `${formulaOf(col)} ${opTok} ${litv.text}` : `${litv.text} ${opTok} ${formulaOf(col)}`,
          (r, idx) => compare(derivedValue(col, idx, r), op, litv.dec));
        parts[sig2[s].k] = `${name} = 1`;
        for (let k = sig2[s].k + 1; k <= sig2[end].k; k++) parts[k] = "";
        s = end;
        continue;
      }
    }
    const [a, c, b] = [sig2[s].t, sig2[s + 1].t, sig2[s + 2].t];
    if (a.kind !== "ident" || c.kind !== "cmp" || b.kind !== "ident" || !isColumn(a.text) || !isColumn(b.text)) continue;
    const op = c.text;
    const name = addColumn(`${formulaOf(a.text)} ${op} ${formulaOf(b.text)}`, (r, idx) =>
      compare(derivedValue(a.text, idx, r), op, derivedValue(b.text, idx, r)));
    parts[sig2[s].k] = `${name} = 1`;
    for (let k = sig2[s].k + 1; k <= sig2[s + 2].k; k++) parts[k] = "";
    s += 2;
  }
  rewritten = parts.join("");

  if (derived.length === 0) return null;
  const outRows = rows.map((r, idx) => {
    const copy: Row = { ...r };
    derived.forEach((d, k) => { copy[d.column] = values[k][idx]; });
    return copy;
  });
  const exactOut: Record<string, (Dec | null)[]> = {};
  derived.forEach((d, k) => { if (d.column in inexact) exactOut[d.column] = exact[k]; });
  return { expr: rewritten, rows: outRows, derived, exact: exactOut, inexact };

  function formulaOf(name: string): string {
    const d = derived.find((x) => x.column === name);
    return d ? `(${d.formula})` : name;
  }
}
