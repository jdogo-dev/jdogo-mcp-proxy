// Aggregates over rows that arrive in parts (a file streamed from disk) and the pieces in-memory queries share with
// them: exact decimal totals that add across parts, min/max that never spread a huge array onto the stack, and a
// group-by recount that partitions the rows once instead of scanning them once per group.
//
// Every number comes from jdogo/compute (runCompute) over one part and is checked by its independent recount
// (verifyResult) over the same part; this module only splits the rows and combines the parts exactly.
import { runCompute, verifyResult } from "jdogo/compute";
import type { ComputeResult } from "jdogo/compute";

// ------------------------------------------------------------------ exact decimals (as jdogo/compute exactSum)

function scaledDecimal(x: number | string): [bigint, number] | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(x));
  if (!m) return null;
  const frac = m[3] ?? "";
  let digits = m[2] + frac;
  let scale = frac.length - Number(m[4] ?? 0);
  if (scale < 0) { digits += "0".repeat(-scale); scale = 0; }
  if (scale > 40) return null;
  return [BigInt(m[1] + digits), scale];
}

function decimalText(total: bigint, scale: number): string {
  const neg = total < 0n;
  let digits = (neg ? -total : total).toString();
  if (scale > 0) {
    digits = digits.padStart(scale + 1, "0");
    digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, "");
  }
  return (neg && digits !== "0" ? "-" : "") + digits;
}

/**
 * A total that parts add to exactly: each part's total (an exact decimal from runCompute) is added as the decimal it
 * prints as, so the parts of a file give the total one pass over all its rows gives (jdogo/compute exactSum, exactAvg).
 */
export class ExactTotal {
  private total = 0n;
  private scale = 0;
  private float = 0;
  /** False once a part could not be added as a decimal (a magnitude below 1e-40): the rest adds as floats. */
  exact = true;
  add(x: number | string): void {
    const p = scaledDecimal(x);
    if (!p) { this.exact = false; this.float += Number(x); return; }
    const [d, s] = p;
    if (s > this.scale) { this.total *= 10n ** BigInt(s - this.scale); this.scale = s; }
    this.total += d * 10n ** BigInt(this.scale - s);
  }
  /** The total as exactSum gives it: a number when a number holds it exactly, else its digits. */
  sum(): number | string {
    const text = decimalText(this.total, this.scale);
    if (!this.exact) return Number(text) + this.float;
    const n = Number(text);
    if (!Number.isFinite(n)) return text;
    if (!text.includes(".")) return BigInt(n) === BigInt(text) ? n : text;
    return String(n) === text ? n : text;
  }
  /** The mean of n values whose total this is, rounded once, as exactAvg gives it. */
  avg(n: number): number | null {
    if (!n) return null;
    if (!this.exact) return (Number(decimalText(this.total, this.scale)) + this.float) / n;
    const extra = 20;
    const q = (this.total * 10n ** BigInt(extra)) / BigInt(n);
    return Number(decimalText(q, this.scale + extra));
  }
}

// ------------------------------------------------------------------ min / max without a huge spread

/** Rows per runCompute call for min and max: jdogo/compute spreads the values onto the stack (Math.max(...values)). */
export const MINMAX_PART_ROWS = 50_000;

const MINMAX = /^\s*(?:min|max)\s*\(/i;

/**
 * runCompute, but a min or max over more than MINMAX_PART_ROWS rows is taken over parts and combined, so a large table
 * does not overflow the stack. The value, matched_rows and row_refs are what one call would give.
 */
export function computeRows(expr: string, rows: Record<string, unknown>[], opts: { withRefs?: boolean } = {}): ComputeResult {
  if (rows.length <= MINMAX_PART_ROWS || !MINMAX.test(expr)) return runCompute(expr, rows, opts);
  const isMin = /^\s*min/i.test(expr);
  let best: unknown = null, matched = 0;
  for (let i = 0; i < rows.length; i += MINMAX_PART_ROWS) {
    const r = runCompute(expr, rows.slice(i, i + MINMAX_PART_ROWS));
    if (!r.ok) return r;
    matched += r.matched_rows ?? 0;
    const v = r.value;
    if (v === null || v === undefined) continue;
    if (best !== null && typeof best !== typeof v) return { ok: false, value: null, error: `Mixed text and numbers in ${isMin ? "min" : "max"}` };
    if (best === null || (isMin ? (v as number) < (best as number) : (v as number) > (best as number))) best = v;
  }
  if (!opts.withRefs) return { ok: true, value: best, error: null, matched_rows: matched };
  // compute's row_refs for min and max are the rows the where clause matches: one count over all rows gives them
  const where = /\swhere\s+(.+)$/i.exec(expr);
  const refs = runCompute(where ? `count where ${where[1]}` : "count", rows, { withRefs: true });
  return { ok: true, value: best, error: null, matched_rows: matched, row_refs: refs.row_refs, row_refs_capped: refs.row_refs_capped };
}

// ------------------------------------------------------------------ group by, one partition pass

/** Whether jdogo/compute reads the expression (it parses before it looks at any row). */
export function parses(expr: string): boolean {
  return runCompute(expr, []).ok;
}

export interface GroupScore { group: unknown; value: number; first: number }

/** A single-column group-by with count, sum or avg. */
export interface GroupSpec {
  col: string;
  agg: "count" | "sum" | "avg";
  aggCol?: string;
  where?: string;
  order: "top" | "bottom";
  limit?: number;
  rankAll: boolean;
  having?: [string, number];
}

const NAME = "[A-Za-z_][A-Za-z0-9_.]*";
const HAVING = "having\\s*(<=|>=|!=|=|<|>)\\s*(-?\\d+(?:\\.\\d+)?)";
const GROUP_RE = new RegExp(
  `^(?:(top|bottom)(?:\\s+(\\d+))?\\s+|(rank)\\s+)?group\\s+by\\s+(${NAME})\\s+with\\s+(count|(sum|avg)\\s*\\(\\s*(${NAME})\\s*\\))` +
  `(?:\\s+${HAVING})?(?:\\s+where\\s+(.+?))?(?:\\s+${HAVING})?$`, "i");

/** The parts of a single-column group-by with count, sum or avg that jdogo/compute reads; null for anything else. */
export function groupSpec(expr: string): GroupSpec | null {
  const m = GROUP_RE.exec(expr.trim());
  if (!m || !parses(expr)) return null;
  const [, order, limit, rank, col, aggText, fn, aggCol, op1, n1, where, op2, n2] = m;
  const op = op1 ?? op2, bound = n1 ?? n2;
  return {
    col, agg: aggText.toLowerCase() === "count" ? "count" : (fn.toLowerCase() as "sum" | "avg"), aggCol, where,
    order: order && order.toLowerCase() === "bottom" ? "bottom" : "top", limit: limit ? Number(limit) : undefined,
    rankAll: !!rank, having: op ? [op, Number(bound)] : undefined,
  };
}

/** The value at a dotted path of a row; undefined when a step is missing or not an object. */
export function valueAt(r: unknown, path: string): unknown {
  if (!path.includes(".")) return r !== null && typeof r === "object" ? (r as Record<string, unknown>)[path] : undefined;
  let cur: unknown = r;
  for (const p of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** A field name no table uses, holding a row's index while compute filters a part. */
const ROW = "__jdogo_row__";

/** The top-level fields a where clause can name: its words outside string literals, cut at the first dot. */
function whereFields(where: string): string[] {
  const bare = where.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ");
  const out = new Set<string>();
  for (const m of bare.matchAll(/[A-Za-z_][A-Za-z0-9_.]*/g)) out.add(m[0].split(".")[0]);
  return [...out];
}

/**
 * Which rows pass a where clause, by jdogo/compute's own evaluator: a light copy of each row (the fields the clause
 * names, and its index in a field of its own) goes through `rank group by <index> with count where ...`, which lists
 * the indexes of the rows that match. The rows themselves are not changed.
 */
export function matchingRows(rows: Record<string, unknown>[], where: string): Uint8Array {
  const fields = whereFields(where);
  const light = rows.map((r, i) => {
    const o: Record<string, unknown> = { [ROW]: i };
    for (const f of fields) if (f in r) o[f] = r[f];
    return o;
  });
  const r = runCompute(`rank group by ${ROW} with count where ${where}`, light);
  if (!r.ok) throw new Error(r.error ?? "evaluation failed");
  const mask = new Uint8Array(rows.length);
  if (Array.isArray(r.value)) for (const i of r.value as number[]) mask[i] = 1; // null when no row matches
  return mask;
}

/** A group value that is a list or an object: compute groups such rows in ways a partition cannot follow. */
export class UngroupableError extends Error {}

/**
 * Per group, the parts runCompute adds up: matched rows, the exact total, the count of values (for avg). A part with
 * at most `checkedGroups` groups sends each group's rows through runCompute and its recount; a part with more is
 * added up here in one pass (the where clause still by compute) and the answer is "not checked", or, when `native`
 * is false, refused.
 */
export class GroupAccumulator {
  readonly groups = new Map<unknown, { matched: number; total: ExactTotal; n: number; first: number }>();
  verified = "passed";
  private readonly subExpr: string;
  private readonly countExpr?: string;
  constructor(readonly spec: GroupSpec, private readonly maxGroups: number, private readonly checkedGroups: number, private readonly native: boolean) {
    const w = spec.where;
    this.subExpr = spec.agg === "count" ? (w ? `count where ${w}` : "count") : (w ? `sum(${spec.aggCol}) where ${w}` : `sum(${spec.aggCol})`);
    if (spec.agg === "avg") this.countExpr = `count where ${w ? `(${w}) and ` : ""}${spec.aggCol} is not null`;
  }

  /** The rows of a part by group, in order of first appearance; `start` is the index of the part's first row. */
  static partition(rows: Record<string, unknown>[], col: string, start: number, mask?: Uint8Array | null): Map<unknown, { rows: Record<string, unknown>[]; first: number }> {
    // a group's place in a tie is its first row that passes the where clause, as compute orders groups
    const parts = new Map<unknown, { rows: Record<string, unknown>[]; first: number }>();
    for (let i = 0; i < rows.length; i++) {
      const k = valueAt(rows[i], col);
      if (k === null || k === undefined) continue;
      if (typeof k === "object") throw new UngroupableError(`group by ${col}: a row holds a list or an object there`);
      let p = parts.get(k);
      if (!p) parts.set(k, (p = { rows: [], first: Infinity }));
      if (p.first === Infinity && (!mask || mask[i])) p.first = start + i;
      p.rows.push(rows[i]);
    }
    return parts;
  }

  /** Adds a run of rows. Throws on an error compute gives, or UngroupableError. */
  add(rows: Record<string, unknown>[], start: number, detach: (v: unknown) => unknown = (v) => v): void {
    const mask = this.spec.where ? matchingRows(rows, this.spec.where) : null;
    const parts = GroupAccumulator.partition(rows, this.spec.col, start, mask);
    if (parts.size <= this.checkedGroups) {
      for (const [k, p] of parts) {
        const r = this.run(this.subExpr, p.rows);
        const matched = r.matched_rows ?? 0;
        if (!matched) continue; // no row of this group passes the where clause: not a group of the answer
        const n = this.countExpr ? (this.run(this.countExpr, p.rows).value as number) : 0;
        this.put(k, p.first, detach, matched, this.spec.agg === "count" ? matched : (r.value as number | string), n);
      }
      return;
    }
    if (!this.native) throw new Error(`more than ${this.checkedGroups} groups`);
    if (this.verified === "passed") this.verified = `not checked: more than ${this.checkedGroups} groups in a part of the rows`;
    for (let i = 0; i < rows.length; i++) {
      if (mask && !mask[i]) continue;
      const k = valueAt(rows[i], this.spec.col);
      if (k === null || k === undefined) continue;
      let v: unknown = undefined;
      if (this.spec.agg !== "count") {
        v = valueAt(rows[i], this.spec.aggCol!);
        if (Array.isArray(v) || (v !== null && typeof v === "object")) throw new UngroupableError(`${this.spec.aggCol} holds a list or an object`);
        if (v !== null && v !== undefined) {
          if (typeof v !== "number") throw new Error(`Non-numeric value in ${this.spec.agg}: ${String(v)}`);
          if (!Number.isFinite(v)) throw new Error(`Value out of range in ${this.spec.agg}: a value is not a finite number`);
        }
      }
      const has = typeof v === "number";
      this.put(k, start + i, detach, 1, has ? (v as number) : 0, has ? 1 : 0);
    }
  }

  private put(k: unknown, first: number, detach: (v: unknown) => unknown, matched: number, total: number | string, n: number): void {
    let g = this.groups.get(k);
    if (!g) {
      if (this.groups.size >= this.maxGroups) throw new Error(`more than ${this.maxGroups} groups`);
      this.groups.set(detach(k), (g = { matched: 0, total: new ExactTotal(), n: 0, first }));
    }
    g.matched += matched;
    if (total !== 0) g.total.add(total);
    g.n += n;
  }

  private run(expr: string, rows: Record<string, unknown>[]) {
    const r = runCompute(expr, rows);
    if (!r.ok) throw new Error(r.error ?? "evaluation failed");
    if (this.verified === "passed") {
      const v = verifyResult(expr, rows, r.value);
      if (v !== "passed") this.verified = v;
    }
    return r;
  }

  /** Each group's score (count, exact sum, exact mean), in the order the groups first appear; null scores left out. */
  scores(): GroupScore[] {
    const out: GroupScore[] = [];
    for (const [k, g] of [...this.groups].sort((a, b) => a[1].first - b[1].first)) {
      const v = this.spec.agg === "count" ? g.matched : this.spec.agg === "sum" ? Number(g.total.sum()) : g.total.avg(g.n);
      if (v !== null) out.push({ group: k, value: v, first: g.first });
    }
    return out;
  }

  /** Whether every total added as an exact decimal. */
  exact(): boolean {
    for (const g of this.groups.values()) if (!g.total.exact) return false;
    return true;
  }
}

const TIE = 1e-9;

function holds(v: number, op: string, bound: number): boolean {
  switch (op) {
    case "=": return v === bound;
    case "!=": return v !== bound;
    case "<": return v < bound;
    case "<=": return v <= bound;
    case ">": return v > bound;
    case ">=": return v >= bound;
  }
  return false;
}

/**
 * The answer of a group-by from its scores, as jdogo/compute picks it: the best group, the N best, every group best
 * first (rank), or the groups whose score passes (having). A tie where the answer cuts is an error, as there.
 */
export function pickGroups(spec: GroupSpec, scores: GroupScore[]): { value: unknown } | { error: string; leaders: unknown[]; tied: unknown[] } {
  if (spec.having) {
    const [op, bound] = spec.having;
    return { value: scores.filter((s) => holds(s.value, op, bound)).map((s) => s.group) };
  }
  if (spec.rankAll) return { value: [...scores].sort((a, b) => (b.value - a.value) || (a.first - b.first)).map((s) => s.group) };
  const sign = spec.order === "top" ? -1 : 1;
  const ordered = [...scores].sort((a, b) => (sign * a.value - sign * b.value) || (a.first - b.first));
  if (spec.limit !== undefined && spec.limit > 1) {
    if (ordered.length > spec.limit && Math.abs(ordered[spec.limit - 1].value - ordered[spec.limit].value) < TIE) {
      const cut = ordered[spec.limit - 1].value;
      const tied = ordered.filter((x) => Math.abs(x.value - cut) < TIE).map((x) => x.group);
      const leaders = ordered.filter((x) => Math.abs(x.value - cut) >= TIE && sign * x.value < sign * cut).map((x) => x.group);
      return { error: `Tie at position ${spec.limit} between groups: ${tied.map(String).join(", ")}`, leaders, tied };
    }
    return { value: ordered.slice(0, spec.limit).map((s) => s.group) };
  }
  if (!ordered.length) return { value: null };
  const tied = ordered.filter((g) => Math.abs(g.value - ordered[0].value) < TIE);
  if (tied.length > 1) {
    const names = tied.sort((a, b) => a.first - b.first).map((g) => g.group);
    return { error: `Tie between groups: ${names.map(String).join(", ")}`, leaders: [], tied: names };
  }
  return { value: ordered[0].group };
}

/** Most groups tied at the cut that a tie answer names. */
const MAX_TIED_RETURNED = 200;
/** Tied groups named past the ones that fill `top N` (round 22: `top 20 group by customer_id with count` over 2,000
 *  customers, 4 of them listed twice, named 200 groups tied at 1, three times each: 4,400 tokens for 4 groups). */
const TIED_PAST_N = 5;
/** How many of `tiedAll` groups a tie answer names: enough to fill the N places, and a few more. */
export function tiedShown(limit: number, leaders: number, tiedAll: number): number {
  return Math.min(tiedAll, MAX_TIED_RETURNED, Math.max(limit - leaders, 0) + TIED_PAST_N);
}
/** What to ask instead when a tie answer leaves tied groups out. */
export function tieHint(order: string | undefined, cut: number, tiedAll: number, shown: number, leaders: number): string {
  const op = order === "bottom" ? "<" : ">";
  return `${tiedAll} groups tie at ${cut}, ${shown} named; ${leaders ? `the ${leaders} ahead of the tie are all listed. ` : ""}` +
    `For only the groups ${order === "bottom" ? "below" : "above"} ${cut}, add 'having ${op} ${cut}' after the aggregate (e.g. 'group by k with count having ${op} ${cut}').`;
}

/**
 * The answer to a `top N` / `bottom N` group by whose cut falls in a tie: the groups strictly ahead of the cut, then the
 * groups tied at it (by first appearance), each with its score. The same answer in memory and from disk.
 */
export function tieAnswer(spec: GroupSpec, scores: GroupScore[]): Record<string, unknown> {
  const sign = spec.order === "bottom" ? 1 : -1;
  const ordered = [...scores].sort((a, b) => (sign * a.value - sign * b.value) || (a.first - b.first));
  const limit = spec.limit ?? 1;
  const cut = ordered[Math.min(limit, ordered.length) - 1].value;
  const leaders = ordered.filter((x) => Math.abs(x.value - cut) >= TIE && sign * x.value < sign * cut);
  const tiedAll = ordered.filter((x) => Math.abs(x.value - cut) < TIE); // equal scores: already by first appearance
  const tied = tiedAll.slice(0, tiedShown(limit, leaders.length, tiedAll.length));
  const scored = (xs: GroupScore[]) => xs.map((x) => ({ group: x.group, score: x.value }));
  return {
    value: [...leaders, ...tied].map((x) => x.group), leaders: scored(leaders), tied: true, tied_at_position: limit,
    cutoff_score: cut, tied_at_cutoff: tied.map((x) => x.group), tied_at_cutoff_count: tiedAll.length,
    groups: scored([...leaders, ...tied]),
    ...(tiedAll.length > tied.length ? { truncated: true, tie_hint: tieHint(spec.order, cut, tiedAll.length, tied.length, leaders.length) } : {}),
  };
}

// ------------------------------------------------------------------ count distinct, across parts

const DISTINCT_RE = new RegExp(`^count\\s+distinct\\s*\\(\\s*(${NAME})\\s*\\)(?:\\s+where\\s+(.+))?$`, "i");

/**
 * The distinct values of a column over runs of rows. Each run's values come from jdogo/compute (`rank group by col`
 * lists every value once); their number must be the run's `count distinct`, which compute's recount checks.
 */
export class DistinctAccumulator {
  readonly seen = new Set<string>();
  matched = 0;
  verified = "passed";
  private readonly listExpr: string;
  constructor(readonly expr: string, private readonly maxValues: number) {
    const m = DISTINCT_RE.exec(expr.trim())!;
    this.listExpr = `rank group by ${m[1]} with count` + (m[2] ? ` where ${m[2]}` : "");
  }
  static matches(expr: string): boolean {
    return DISTINCT_RE.test(expr.trim()) && parses(expr);
  }
  add(rows: Record<string, unknown>[]): void {
    const r = runCompute(this.expr, rows);
    if (!r.ok) throw new Error(r.error ?? "evaluation failed");
    if (this.verified === "passed") {
      const v = verifyResult(this.expr, rows, r.value);
      if (v !== "passed") this.verified = v;
    }
    this.matched += r.matched_rows ?? 0;
    if (!r.matched_rows) return;
    const list = runCompute(this.listExpr, rows);
    if (!list.ok || !Array.isArray(list.value)) throw new Error(list.error ?? "evaluation failed");
    const keys = new Set((list.value as unknown[]).map((v) => `${typeof v}:${String(v)}`));
    if (keys.size !== r.value && this.verified === "passed") this.verified = `mismatch: compute=${String(r.value)}, values listed=${keys.size}`;
    for (const k of keys) {
      if (this.seen.has(k)) continue;
      if (this.seen.size >= this.maxValues) throw new Error(`more than ${this.maxValues} distinct values`);
      this.seen.add(k.length >= 13 ? Buffer.from(k, "utf8").toString("utf8") : k);
    }
  }
}
