/**
 * 4.6 step B: named tables and equi-joins in the Data Lens.
 *
 * `lens_open { paths: { invoices: "erp/invoices.csv", payments: "bank/*.csv" } }` opens several tables as one handle.
 * A query names how they join, in a `from` clause anywhere in it:
 *
 *   sum(payments.amount) from invoices left join payments on payments.invoice_id = invoices.id where invoices.status = "open"
 *
 * The join is a hash join on one or more `=` keys (inner or left), computed here. The joined rows have flat column
 * names, so the query runs through the same exact engine and independent check as one table (queryRows); the answer
 * is told back with `table.column` names, row references as `{table: "file:line"}`, and a `join` block that counts
 * matched and unmatched rows on both sides, duplicate and null keys, and fan-out. The join itself is recounted
 * independently: for every key, the rows it gives must be left_count × right_count (inner) or
 * left_count × max(1, right_count) (left), counted in a separate pass over the inputs.
 *
 * A sum, average or median over a table whose rows repeat in the join (fan-out: one invoice matching two payments)
 * is never "passed": the amount would count the repeated rows once per match.
 */
import { REFS_ARG, qualifyVerification, queryRows, type VirtualToolResult } from "./context";
import { groupSpec, matchingRows } from "./aggregate";
import { runCompute } from "jdogo/compute";
import { deriveArithmetic } from "./arith";
import { type Dec, add, cmp, decOfNumber, decToText, div, parseDec, sub, toNumber } from "./decimal";
import { estimateOneRowBytes } from "./table";
import { COMPUTE_MAX_ROWS, streamedOp, type StreamedTable } from "./stream";
import { ColumnTable, ColumnTableBuilder, parts } from "./lens-table";

export interface JoinTable {
  /** The name queries use: a key of lens_open's `paths`. */
  name: string;
  /** The path or pattern it was opened from. */
  source: string;
  /** The rows, held by column (4.7), each with its file and line in `fileColumn` and `lineColumn`. */
  data: ColumnTable;
  /** Every column, the source columns included. */
  columns: string[];
  fileColumn: string;
  lineColumn: string;
  /** Rows per file. */
  perFile: { shown: string; rows: number; error?: string }[];
  /** Why the rows are not every row of the files. */
  incomplete?: string;
  notes: string[];
  /** Set when this is totals(table): one row per key, numeric columns summed exactly. */
  totals?: Totals;
}

export interface Totals {
  /** The key columns (the join's keys on this table). */
  keys: string[];
  /** Columns summed per key; 0 for a key with no rows (a left join's unmatched side). */
  sums: string[];
  /** The column with how many rows each key has (0 when none). */
  rowsColumn: string;
  /** The source table's rows that went in (after its where), and those left out for a null key. */
  inRows: number;
  nullKeys: number;
  where?: string;
  /** Each total's source rows, as file:line. */
  /** For each total row, the source rows it sums: rows srcRows[srcStart[g]] .. srcRows[srcStart[g + 1] - 1] of the table. */
  srcRows: Int32Array;
  srcStart: Int32Array;
  /** The table the totals were made from (its rows give the file and line). */
  from: JoinTable;
}

export interface ColumnRef { table: string; column: string }
export interface JoinStep {
  kind: "inner" | "left";
  table: string;
  /** totals(table [where ...]): the table summed per key before joining. */
  totals?: { where?: string };
  /** Key pairs: `left` is a column of a table joined before, `right` one of `table`. */
  on: { left: ColumnRef; right: ColumnRef }[];
  text: string;
}
export interface JoinClause { from: string; steps: JoinStep[]; text: string }

export interface JoinLimits {
  /** Bytes a query may use beyond the tables it reads (--max-memory-mb less the open tables). */
  maxBytes: number;
  /** Working memory charged per row of the tables a query reads (hash maps, totals, checks); WORK_BYTES_PER_ROW. */
  perRowBytes?: number;
  /** The tables' bytes and the limit, for the message when a query does not fit. */
  tablesBytes?: number;
  /** Epoch milliseconds after which the join stops. */
  deadline: number;
  timeoutSeconds: number;
  cancelled?: () => boolean;
  /** Joins with more rows are aggregated part by part; STREAM_JOIN_ROWS (tests set it lower). */
  streamRows?: number;
}

export const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Duplicate keys named in a join block. */
const KEY_EXAMPLES = 5;
/** Rows between checks of the deadline and the client's cancel. */
const CHECK_EVERY = 4096;
/** The hidden first column of joined rows: unique, ends in _id, so the engine's row references are joined row numbers. */
export const JOIN_ROW_ID = "_join_row_id";

/**
 * Working memory a join query takes per row of its tables: the hash join's maps, totals() and the checks. Measured
 * (V8 heap at the smallest --max-old-space-size that answers, and the process's peak RSS with that heap) at 1M
 * invoices with 1.5 payments each: 4.6 took about 200 bytes per row beyond the tables; 4.7 (columns, parts, keys by
 * number) at most 80, the five benchmark questions answering with a 184-244 MiB heap and at most +190 MiB of RSS over
 * the open tables. 120 leaves room. scripts/benchmark-lens-join.md.
 */
export const WORK_BYTES_PER_ROW = 120;

/**
 * Joins with more rows than this are aggregated part by part, reading only the columns a query names (4.7): the same
 * values and checks as over whole rows, in a fraction of the memory; the answer says "aggregated in N parts".
 */
export const STREAM_JOIN_ROWS = 65_536;

const MiB = 1048576;

/** The work memory a query over these tables needs, charged before it runs: what is left, or why it does not fit. */
function reserve(limits: JoinLimits, tables: JoinTable[], what: string): JoinLimits | { error: string } {
  const rows = tables.reduce((n, t) => n + t.data.length, 0);
  const need = rows * (limits.perRowBytes ?? WORK_BYTES_PER_ROW);
  if (need <= limits.maxBytes) return { ...limits, maxBytes: limits.maxBytes - need };
  const total = Math.ceil(((limits.tablesBytes ?? 0) + need) / MiB * 1.1);
  return { error: `${what} reads ${rows} rows and needs about ${Math.ceil(need / MiB)} MB to work in, beyond the ${Math.ceil((limits.tablesBytes ?? 0) / MiB)} MB the open tables take: more than --max-memory-mb leaves. Raise --max-memory-mb to about ${total}, or open the tables filtered or fewer.` };
}

// ------------------------------------------------------------------ tokens

interface Token { kind: "word" | "string" | "number" | "op" | "other"; text: string; start: number; end: number }

/** The query's words (identifiers, with dots: invoices.amount), strings, numbers and operators, with their places. */
export function tokens(expr: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const c = expr[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < expr.length && expr[j] !== c) j += expr[j] === "\\" ? 2 : 1;
      out.push({ kind: "string", text: expr.slice(i, Math.min(j + 1, expr.length)), start: i, end: Math.min(j + 1, expr.length) });
      i = j + 1;
      continue;
    }
    const w = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(expr.slice(i));
    if (w) { out.push({ kind: "word", text: w[0], start: i, end: i + w[0].length }); i += w[0].length; continue; }
    const n = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(expr.slice(i));
    if (n && !(c === "-" && out.length && out[out.length - 1].kind !== "op" && out[out.length - 1].text !== "(")) {
      out.push({ kind: "number", text: n[0], start: i, end: i + n[0].length }); i += n[0].length; continue;
    }
    const o = /^(?:!=|<=|>=|==|<>|[=<>])/.exec(expr.slice(i));
    if (o) { out.push({ kind: "op", text: o[0], start: i, end: i + o[0].length }); i += o[0].length; continue; }
    out.push({ kind: "other", text: c, start: i, end: i + 1 });
    i++;
  }
  return out;
}

const lower = (t: Token | undefined) => (t && t.kind === "word" ? t.text.toLowerCase() : "");

// ------------------------------------------------------------------ the from clause

/**
 * Finds the `from` clause: `from a [inner|left [outer]] join b on b.x = a.y [and b.z = a.w] ...`. Returns the clause
 * and the query without it, an error the agent can act on, or null when the query has no from clause.
 */
export function parseFrom(expr: string, tables: Map<string, JoinTable>): { clause: JoinClause; rest: string } | { error: string } | null {
  const tk = tokens(expr);
  const at = tk.findIndex((t, i) => lower(t) === "from" && tk[i + 1]?.kind === "word");
  if (at < 0) return null;
  const names = [...tables.keys()];
  const known = (n: string) => tables.has(n);
  const fromName = tk[at + 1].text;
  if (lower(tk[at + 1]) === "totals" && tk[at + 2]?.text === "(") return { error: "totals(...) goes after join: from invoices left join totals(payments) on payments.invoice_id = invoices.id" };
  if (!known(fromName)) return { error: `there is no table ${fromName} in this handle: the tables are ${names.join(", ")}` };
  const inClause = [fromName];
  const steps: JoinStep[] = [];
  let i = at + 2;
  const ref = (t: Token | undefined): ColumnRef | { error: string } | null => {
    if (!t || t.kind !== "word" || !t.text.includes(".")) return null;
    const dot = t.text.indexOf(".");
    const table = t.text.slice(0, dot), column = t.text.slice(dot + 1);
    const tab = tables.get(table);
    if (!tab) return { error: `there is no table ${table} in this handle: the tables are ${names.join(", ")}` };
    if (!tab.columns.includes(column)) return { error: `${table} has no column ${column} (its columns: ${tab.columns.join(", ")})` };
    return { table, column };
  };
  for (;;) {
    let j = i, kind: "inner" | "left" = "inner";
    if (lower(tk[j]) === "inner") j++;
    else if (lower(tk[j]) === "left") { kind = "left"; j++; if (lower(tk[j]) === "outer") j++; }
    if (lower(tk[j]) !== "join") {
      if (j !== i) return { error: `expected join after ${tk[i].text}` };
      if (["right", "full", "cross"].includes(lower(tk[j])) && (lower(tk[j + 1]) === "join" || lower(tk[j + 1]) === "outer")) {
        return { error: `${tk[j].text} joins are not supported: use inner or left join (put the table whose rows you keep first)` };
      }
      break;
    }
    const startTok = tk[i];
    let t = tk[j + 1];
    let totals: JoinStep["totals"];
    if (lower(t) === "totals" && tk[j + 2]?.text === "(") {
      // totals(payments [where ...]): the table summed per key before the join
      let depth = 0, close = -1;
      for (let q = j + 2; q < tk.length; q++) {
        if (tk[q].text === "(") depth++;
        else if (tk[q].text === ")" && --depth === 0) { close = q; break; }
      }
      const inner = tk[j + 3];
      if (close < 0 || !inner || inner.kind !== "word" || inner.text.includes(".")) return { error: "expected totals(<table>) or totals(<table> where ...)" };
      const w = close > j + 4 ? expr.slice(tk[j + 4].start, tk[close].start).trim() : "";
      if (w && !/^where\s/i.test(w)) return { error: `inside totals(${inner.text} ...) only a where clause can follow the table` };
      totals = w ? { where: w.replace(/^where\s+/i, "") } : {};
      t = inner;
      j = close - 1; // so that j + 2 is the token after the closing parenthesis
    }
    if (!t || t.kind !== "word" || t.text.includes(".")) return { error: "expected a table name after join" };
    if (!known(t.text)) return { error: `there is no table ${t.text} in this handle: the tables are ${names.join(", ")}` };
    if (inClause.includes(t.text)) return { error: `${t.text} is already in the from clause: a table can be joined once (self joins are not supported)` };
    if (lower(tk[j + 2]) !== "on") return { error: `expected on after join ${t.text}, e.g. join ${t.text} on ${t.text}.id = ${inClause[0]}.${t.text}_id` };
    j += 3;
    const on: JoinStep["on"] = [];
    for (;;) {
      const a = ref(tk[j]), b = ref(tk[j + 2]);
      if (a && "error" in a) return a;
      if (b && "error" in b) return b;
      if (!a || !b || tk[j + 1]?.text !== "=" && tk[j + 1]?.text !== "==") {
        if (on.length) break;
        return { error: `expected a key after on: table.column = table.column, e.g. ${t.text}.id = ${inClause[0]}.${t.text}_id (only = joins are supported)` };
      }
      const mine = a.table === t.text ? a : b.table === t.text ? b : null;
      const other = mine === a ? b : a;
      if (!mine || mine === other || other.table === t.text) {
        return { error: `each key of join ${t.text} must pair a column of ${t.text} with one of ${inClause.join(", ")}: ${tk[j].text} = ${tk[j + 2].text} does not` };
      }
      if (!inClause.includes(other.table)) return { error: `${other.table} is joined after ${t.text}: name it in an earlier join, or join it later` };
      on.push({ left: other, right: mine });
      j += 3;
      if (lower(tk[j]) === "and" && ref(tk[j + 1]) && tk[j + 2]?.text === "=") {
        const c = ref(tk[j + 1]);
        if (c && !("error" in c) && (c.table === t.text || inClause.includes(c.table))) { j++; continue; }
      }
      break;
    }
    steps.push({ kind, table: t.text, on, text: expr.slice(startTok.start, tk[j - 1].end), ...(totals ? { totals } : {}) });
    inClause.push(t.text);
    i = j;
  }
  const start = tk[at].start, end = tk[i - 1].end;
  const rest = `${expr.slice(0, start)} ${expr.slice(end)}`.replace(/\s+/g, " ").trim();
  return { clause: { from: fromName, steps, text: expr.slice(start, end) }, rest };
}

// ------------------------------------------------------------------ column names

/** Words of the grammar, never read as a column name unless written table.column. */
const KEYWORDS = new Set([
  "where", "and", "or", "not", "in", "is", "missing", "present", "null", "true", "false", "group", "by", "with", "top",
  "bottom", "count", "distinct", "sum", "avg", "min", "max", "median", "percent", "limit", "order", "asc", "desc",
  "like", "having", "as", "from", "join", "on", "left", "inner", "outer", "rows", "list", "hour", "day", "month",
  "coalesce", "abs", "round",
]);

export interface ColumnMap {
  /** table -> column -> flat name in the joined rows. */
  flat: Map<string, Map<string, string>>;
  /** Flat name -> table.column, for names told back to the agent. */
  shown: Map<string, string>;
  /** Unqualified column name -> the tables that have it. */
  owners: Map<string, string[]>;
}

/** Flat names for the clause's columns: the column itself when one table has it, else table__column. */
export function columnMap(order: JoinTable[]): ColumnMap {
  const owners = new Map<string, string[]>();
  for (const t of order) for (const c of t.columns) owners.set(c, [...(owners.get(c) ?? []), t.name]);
  const taken = new Set<string>([JOIN_ROW_ID]);
  const flat = new Map<string, Map<string, string>>(), shown = new Map<string, string>();
  for (const t of order) {
    const m = new Map<string, string>();
    for (const c of t.columns) {
      let f = owners.get(c)!.length === 1 && TABLE_NAME.test(c) && !c.startsWith("__") ? c : `${t.name}__${c}`;
      for (let k = 2; taken.has(f); k++) f = `${t.name}__${c}_${k}`;
      taken.add(f);
      m.set(c, f);
      shown.set(f, `${t.name}.${c}`);
    }
    flat.set(t.name, m);
  }
  return { flat, shown, owners };
}

/**
 * The query with each column written as its flat name: table.column always, a bare column when one table of the
 * clause has it (an error names the tables when several do).
 */
export function rewriteColumns(expr: string, map: ColumnMap, inClause: string[], allTables: string[]): { expr: string } | { error: string } {
  const tk = tokens(expr);
  let out = "", last = 0;
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i];
    if (t.kind !== "word") continue;
    let flat: string | undefined;
    if (t.text.includes(".")) {
      const dot = t.text.indexOf(".");
      const table = t.text.slice(0, dot), column = t.text.slice(dot + 1);
      if (!allTables.includes(table)) continue; // a nested field of a JSON column: left as it is
      if (!inClause.includes(table)) return { error: `${table} is not in the from clause: join it, e.g. ... join ${table} on ${table}.<key> = ${inClause[0]}.<key>` };
      flat = map.flat.get(table)!.get(column);
      if (!flat) return { error: `${table} has no column ${column} (its columns: ${[...map.flat.get(table)!.keys()].join(", ")})` };
    } else {
      if (KEYWORDS.has(t.text.toLowerCase()) || tk[i + 1]?.text === "(") continue;
      const owners = (map.owners.get(t.text) ?? []).filter((n) => inClause.includes(n));
      if (owners.length > 1) return { error: `column ${t.text} is in ${owners.join(" and ")}: write ${owners.map((o) => `${o}.${t.text}`).join(" or ")}` };
      if (owners.length === 1) flat = map.flat.get(owners[0])!.get(t.text);
    }
    if (flat === undefined) continue;
    // a joined row has every column (null when its table had no matching row): `is missing` means no value there
    const is = tk[i + 1], what = tk[i + 2];
    if (lower(is) === "is" && (lower(what) === "missing" || lower(what) === "present")) {
      out += expr.slice(last, t.start) + `${flat} is ${lower(what) === "missing" ? "null" : "not null"}`;
      last = what.end;
      i += 2;
      continue;
    }
    if (flat === t.text) continue;
    out += expr.slice(last, t.start) + flat;
    last = t.end;
  }
  return { expr: out + expr.slice(last) };
}

// ------------------------------------------------------------------ the join

const keyPart = (v: unknown) => (typeof v === "object" ? `o:${JSON.stringify(v)}` : `${typeof v}:${String(v)}`);
const kindOf = (v: unknown) => (v === null || v === undefined ? null : typeof v === "number" ? "number" : typeof v === "string" ? "text" : typeof v === "boolean" ? "boolean" : "other");

export interface JoinBlock {
  left: string;
  right: string;
  kind: "inner" | "left";
  on: string;
  left_rows: number;
  right_rows: number;
  matched_left: number;
  unmatched_left: number;
  matched_right: number;
  unmatched_right: number;
  output_rows: number;
  duplicate_keys_left: { count: number; examples: unknown[]; matched: number };
  duplicate_keys_right: { count: number; examples: unknown[]; matched: number };
  null_keys: { left: number; right: number };
  key_types?: string;
  /** For totals(table): the rows summed, the keys they made and rows left out for a null key. */
  totals?: { rows: number; keys: number; null_keys: number; where?: string; summed: string[] };
  recount: "passed" | string;
}

export interface Joined {
  /** For each table of the clause, in order, the row number of each joined row (-1: none, from a left join). */
  order: JoinTable[];
  picks: Int32Array[];
  count: number;
  blocks: JoinBlock[];
  /** Tables some of whose rows appear in more than one joined row, with how many such rows. */
  repeated: Map<string, number>;
}

class JoinStop extends Error {}

/** A growing column of row numbers. */
class Grow {
  a: Int32Array;
  n = 0;
  constructor(hint: number) { this.a = new Int32Array(Math.max(16, hint)); }
  push(v: number): void {
    if (this.n === this.a.length) { const b = new Int32Array(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n++] = v;
  }
  done(): Int32Array { return this.a.length === this.n ? this.a : this.a.slice(0, this.n); }
}

/** The clause's hash joins, left to right; an error when a limit is reached. */
export function runJoin(tables: Map<string, JoinTable>, clause: JoinClause, limits: JoinLimits): Joined | { error: string } {
  const order = [tables.get(clause.from)!, ...clause.steps.map((s) => tables.get(s.table)!)];
  const pos = new Map(order.map((t, i) => [t.name, i]));
  let picks: Int32Array[] = [Int32Array.from({ length: order[0].data.length }, (_, i) => i)];
  let count = order[0].data.length;
  const blocks: JoinBlock[] = [];
  let ticks = 0;
  const check = (what: string) => {
    if (++ticks % CHECK_EVERY) return;
    if (limits.cancelled?.()) throw new JoinStop(`Cancelled by the client while ${what}.`);
    if (Date.now() > limits.deadline) throw new JoinStop(`Stopped after ${limits.timeoutSeconds} s (--query-timeout-seconds) while ${what}; nothing was answered. Filter first or raise --query-timeout-seconds.`);
  };
  try {
    for (let s = 0; s < clause.steps.length; s++) {
      const step = clause.steps[s];
      const right = order[s + 1];
      const leftNames = order.slice(0, s + 1).map((t) => t.name);
      // one key column whose values are all strings, numbers or booleans: the value is its own key (a Map keeps "42"
      // and 42 apart); otherwise each value is written with its type and the parts joined
      const lefts = step.on.map((p) => ({ q: pos.get(p.left.table)!, col: p.left.column }));
      const prim = (v: unknown) => v === null || v === undefined || typeof v !== "object";
      let single = step.on.length === 1;
      if (single) {
        const rc = step.on[0].right.column, { q, col } = lefts[0];
        const rv = right.data.column(rc), lv = order[q].data.column(col);
        for (let r = 0; r < right.data.length; r++) if (!prim(rv(r))) { single = false; break; }
        if (single) for (let t = 0; t < count; t++) { const r = picks[q][t]; if (r >= 0 && !prim(lv(r))) { single = false; break; } }
      }
      type Key = string | number | boolean;
      const rCols = step.on.map((p) => p.right.column);
      // each key column decoded once for the step's passes (hash, probe, recount, pair check)
      const rVals = rCols.map((c) => right.data.values(c));
      const rRead = rVals.map((a) => (r: number) => a[r]);
      const rKey = single
        ? (r: number): Key | null => { const v = rRead[0](r); return v === null || v === undefined ? null : (v as Key); }
        : (r: number): Key | null => {
          const vs = rRead.map((f) => f(r));
          return vs.some((v) => v === null || v === undefined) ? null : vs.map(keyPart).join("\u0001");
        };
      const lVals = lefts.map(({ q, col }) => order[q].data.values(col));
      const lRead = lVals.map((a) => (r: number) => a[r]);
      const leftValue = (t: number, i: number) => {
        const row = picks[lefts[i].q][t];
        return row < 0 ? null : lRead[i](row);
      };
      const lKey = (t: number): Key | null => {
        if (single) { const v = leftValue(t, 0); return v === null || v === undefined ? null : (v as Key); }
        const vs: unknown[] = [];
        for (let i = 0; i < lefts.length; i++) {
          const v = leftValue(t, i);
          if (v === null || v === undefined) return null;
          vs.push(v);
        }
        return vs.map(keyPart).join("\u0001");
      };
      const shownKey = (k: Key) => {
        if (single) return k;
        const parts = String(k).split("\u0001").map((p) => { const c = p.indexOf(":"); const ty = p.slice(0, c), v = p.slice(c + 1); return ty === "number" ? Number(v) : ty === "boolean" ? v === "true" : v; });
        return parts.length === 1 ? parts[0] : parts;
      };
      // build: the new table's rows by key, each key a number (id): its first row, and its other rows when it has several
      const build = new Map<Key, number>();
      const firstOf: number[] = [];
      const moreOf = new Map<number, number[]>();
      let nullRight = 0;
      const rTypes = step.on.map(() => new Set<string>()), lTypes = step.on.map(() => new Set<string>());
      for (let r = 0; r < right.data.length; r++) {
        check(`hashing ${right.name}`);
        for (let i = 0; i < rCols.length; i++) { const k = kindOf(rRead[i](r)); if (k) rTypes[i].add(k); }
        const k = rKey(r);
        if (k === null) { nullRight++; continue; }
        const id = build.get(k);
        if (id === undefined) { build.set(k, firstOf.length); firstOf.push(r); }
        else { const m = moreOf.get(id); if (m) m.push(r); else moreOf.set(id, [r]); }
      }
      // probe: the rows joined so far, in order
      const out: Grow[] = order.slice(0, s + 2).map(() => new Grow(count));
      const usedRight = new Uint8Array(right.data.length);
      // the probe side's keys counted (4.7: no map of every left key): those that matched by their id, those that did not
      // in a map of their own; each with where it first appears, the order a map of every left key would list them in
      const nL = new Int32Array(firstOf.length), firstL = new Int32Array(firstOf.length);
      const um = new Map<Key, number>(), umN: number[] = [], umFirst: number[] = [];
      let matchedLeft = 0, unmatchedLeft = 0, nullLeft = 0, outCount = 0;
      const tupleBytes = 4 * (s + 2) + 16;
      const emit = (t: number, r: number) => {
        check(`joining ${right.name}`); // per joined row: one key can match many rows
        for (let q = 0; q <= s; q++) out[q].push(picks[q][t]);
        out[s + 1].push(r);
        outCount++;
        if (outCount * tupleBytes > limits.maxBytes) {
          throw new JoinStop(`The join of ${leftNames.join(", ")} with ${right.name} gives more than ${Math.floor(limits.maxBytes / tupleBytes)} rows, more than --max-memory-mb leaves room for. Filter the tables first (where), join on more keys, or raise --max-memory-mb.`);
        }
      };
      for (let t = 0; t < count; t++) {
        check(`joining ${right.name}`);
        for (let i = 0; i < lefts.length; i++) { const k = kindOf(leftValue(t, i)); if (k) lTypes[i].add(k); }
        const k = lKey(t);
        const id = k === null ? undefined : build.get(k);
        if (k === null) nullLeft++;
        else if (id !== undefined) { if (nL[id]++ === 0) firstL[id] = t; }
        else { const u = um.get(k); if (u === undefined) { um.set(k, umN.length); umN.push(1); umFirst.push(t); } else umN[u]++; }
        if (id !== undefined) {
          matchedLeft++;
          const r0 = firstOf[id];
          usedRight[r0] = 1; emit(t, r0);
          const more = moreOf.get(id);
          if (more) for (const r of more) { usedRight[r] = 1; emit(t, r); }
        }
        else { unmatchedLeft++; if (step.kind === "left") emit(t, -1); }
      }
      // the recount: rows per key from a second pass over the inputs, not from the hash table
      // each right key gets a number: its rows counted in rcnt, its joined rows in rjoined
      const rIdx = new Map<Key, number>();
      const rowIdx = new Int32Array(right.data.length).fill(-1);
      const rcntA: number[] = [];
      for (let r = 0; r < right.data.length; r++) {
        const k = rKey(r);
        if (k === null) continue;
        let i = rIdx.get(k);
        if (i === undefined) { i = rcntA.length; rIdx.set(k, i); rcntA.push(0); }
        rcntA[i]++;
        rowIdx[r] = i;
      }
      const rcnt = Int32Array.from(rcntA);
      // joined rows per key: how often each right row was joined, added up by that row's own key
      const rjoined = new Float64Array(rcnt.length);
      const outR = out[s + 1].a;
      for (let t = 0; t < outCount; t++) { const r = outR[t]; if (r >= 0 && rowIdx[r] >= 0) rjoined[rowIdx[r]]++; }
      let expected = step.kind === "left" ? nullLeft : 0;
      // every distinct left key: its rows n, its number i among the right keys of the second pass (-1 for none), where it
      // first appears (the matched ones read their key back from their first right row); the first key, in that order,
      // whose joined rows are not its rows times the right key's
      let keyMismatchAt = -1, keyMismatchKey: Key | undefined;
      const visitLeft = (k: Key, n: number, first: number) => {
        const i = rIdx.get(k) ?? -1;
        const m = i >= 0 ? rcnt[i] : 0;
        expected += n * (m || (step.kind === "left" ? 1 : 0));
        if (m && rjoined[i] !== n * rcnt[i] && (keyMismatchAt < 0 || first < keyMismatchAt)) { keyMismatchAt = first; keyMismatchKey = k; }
      };
      for (let id = 0; id < nL.length; id++) if (nL[id]) visitLeft(rKey(firstOf[id])!, nL[id], firstL[id]);
      for (const [k, u] of um) visitLeft(k, umN[u], umFirst[u]);
      // every pair the join made has equal keys, compared value by value (type and value), not by the hash key
      let badPair: string | undefined;
      for (let t = 0; t < outCount && badPair === undefined; t++) {
        const r = out[s + 1].a[t];
        if (r < 0) continue;
        for (let i = 0; i < step.on.length; i++) {
          const p = step.on[i], lq = lefts[i].q;
          const lr = out[lq].a[t];
          const a = lr < 0 ? null : lVals[i][lr], b = rVals[i][r];
          if (a === null || a === undefined || typeof a !== typeof b || (typeof a === "object" ? JSON.stringify(a) !== JSON.stringify(b) : a !== b)) {
            badPair = `${p.left.table}.${p.left.column} ${JSON.stringify(a)} paired with ${p.right.table}.${p.right.column} ${JSON.stringify(b)}`;
            break;
          }
        }
      }
      const keyMismatch = keyMismatchKey !== undefined ? String(shownKey(keyMismatchKey)) : undefined;
      const recount = badPair !== undefined ? `mismatch: ${badPair}`
        : expected !== outCount ? `mismatch: ${outCount} joined rows, ${expected} expected from the key counts`
        : keyMismatch !== undefined ? `mismatch: key ${keyMismatch} gives a different number of rows than its counts` : "passed";
      const dupRight: [Key, number][] = [];
      for (const [k, i] of rIdx) if (rcnt[i] > 1) dupRight.push([k, rcnt[i]]);
      // left keys with more than one row, in the order they first appear
      const dupLeftAt: { k: Key; first: number }[] = [];
      for (let id = 0; id < nL.length; id++) if (nL[id] > 1) dupLeftAt.push({ k: rKey(firstOf[id])!, first: firstL[id] });
      for (const [k, u] of um) if (umN[u] > 1) dupLeftAt.push({ k, first: umFirst[u] });
      dupLeftAt.sort((x, y) => x.first - y.first);
      const dupLeft = dupLeftAt.map((d) => [d.k] as [Key]);
      const leftHas = (k: Key) => { const id = build.get(k); return (id !== undefined && nL[id] > 0) || um.has(k); };
      let usedR = 0;
      for (const u of usedRight) usedR += u;
      const mixed = step.on.map((p, i) => {
        const a = [...lTypes[i]].sort().join("/"), b = [...rTypes[i]].sort().join("/");
        return a && b && a !== b ? `${p.left.table}.${p.left.column} is ${a}, ${p.right.table}.${p.right.column} is ${b}: values match only when both are the same type ("42" does not match 42)` : "";
      }).filter(Boolean);
      blocks.push({
        left: leftNames.join(" + "), right: right.name, kind: step.kind,
        on: step.on.map((p) => `${p.right.table}.${p.right.column} = ${p.left.table}.${p.left.column}`).join(" and "),
        left_rows: count, right_rows: right.data.length,
        matched_left: matchedLeft, unmatched_left: unmatchedLeft,
        matched_right: usedR, unmatched_right: right.data.length - usedR,
        output_rows: outCount,
        // matched: how many of the duplicated keys found a row on the other side (only those can repeat rows)
        duplicate_keys_left: { count: dupLeft.length, examples: dupLeft.slice(0, KEY_EXAMPLES).map(([k]) => shownKey(k)), matched: dupLeft.filter(([k]) => rIdx.has(k)).length },
        duplicate_keys_right: { count: dupRight.length, examples: dupRight.slice(0, KEY_EXAMPLES).map(([k]) => shownKey(k)), matched: dupRight.filter(([k]) => leftHas(k)).length },
        null_keys: { left: nullLeft, right: nullRight },
        ...(mixed.length ? { key_types: mixed.join("; ") } : {}),
        ...(right.totals ? { totals: { rows: right.totals.inRows, keys: right.data.length, null_keys: right.totals.nullKeys, ...(right.totals.where ? { where: right.totals.where } : {}), summed: right.totals.sums.map((c) => `${right.name}.${c}`) } } : {}),
        recount,
      });
      picks = out.map((g) => g.done());
      count = outCount;
    }
  } catch (e) {
    if (e instanceof JoinStop) return { error: e.message };
    throw e;
  }
  const repeated = new Map<string, number>();
  order.forEach((t, q) => {
    const seen = new Uint32Array(t.data.length);
    let n = 0;
    for (const r of picks[q]) if (r >= 0 && ++seen[r] === 2) n++;
    if (n) repeated.set(t.name, n);
  });
  return { order, picks, count, blocks, repeated };
}

/** The joined rows with their flat column names (JOIN_ROW_ID first), or an error when they would not fit. */
export function joinedRows(j: Joined, map: ColumnMap, limits: JoinLimits, only?: Set<string>): Record<string, unknown>[] | { error: string } {
  const first = materialize(j, map, 0, only);
  if (first && j.count * (estimateOneRowBytes(first) + 64) > limits.maxBytes) {
    return { error: `The ${j.count} joined rows need more memory than --max-memory-mb leaves. Filter the tables first (where), or raise --max-memory-mb.` };
  }
  const rows: Record<string, unknown>[] = new Array(j.count);
  for (let t = 0; t < j.count; t++) {
    if (t % CHECK_EVERY === 0 && t) {
      if (limits.cancelled?.()) return { error: "Cancelled by the client while building the joined rows." };
      if (Date.now() > limits.deadline) return { error: `Stopped after ${limits.timeoutSeconds} s (--query-timeout-seconds) while building the joined rows. Filter first or raise --query-timeout-seconds.` };
    }
    rows[t] = materialize(j, map, t, only)!;
  }
  return rows;
}

/** Joined row t; with `only`, just those flat columns (and the row id). */
function materialize(j: Joined, map: ColumnMap, t: number, only?: Set<string>): Record<string, unknown> | null {
  if (t >= j.count) return null;
  const row: Record<string, unknown> = { [JOIN_ROW_ID]: t };
  j.order.forEach((tab, q) => {
    const r = j.picks[q][t];
    // no row (a left join's unmatched side): its columns are null, as a union's missing columns are
    const zero = r < 0 && tab.totals ? new Set([...tab.totals.sums, tab.totals.rowsColumn]) : undefined;
    for (const [c, f] of map.flat.get(tab.name)!) { if (!only || only.has(f)) row[f] = r >= 0 ? (tab.data.get(r, c) ?? null) : zero?.has(c) ? 0 : null; }
  });
  return row;
}

// ------------------------------------------------------------------ the answer

/** Fields of an answer whose text may name columns (flat names are told back as table.column). */
const NAMING_FIELDS = new Set(["rewritten_expr", "formula", "column", "note", "error", "hint", "verified", "warning", "group_columns", "by", "columns"]);

function renameText(s: string, map: ColumnMap): string {
  return tokens(s).filter((t) => t.kind === "word" && map.shown.has(t.text) && map.shown.get(t.text) !== t.text)
    .reverse().reduce((acc, t) => acc.slice(0, t.start) + map.shown.get(t.text)! + acc.slice(t.end), s);
}

function tellBack(v: unknown, map: ColumnMap, naming: boolean): unknown {
  if (typeof v === "string") return naming ? renameText(v, map) : v;
  if (Array.isArray(v)) return v.map((x) => tellBack(x, map, naming));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === JOIN_ROW_ID) continue;
      out[map.shown.get(k) ?? k] = tellBack(x, map, naming || NAMING_FIELDS.has(k));
    }
    return out;
  }
  return v;
}

/** The tables whose columns a sum, average or median reads (the parenthesised arguments of those aggregates). */
export function summedTables(expr: string, map: ColumnMap): Set<string> {
  const out = new Set<string>();
  const re = /\b(?:sum|avg|median)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr))) {
    let depth = 1, i = m.index + m[0].length;
    const from = i;
    for (; i < expr.length && depth; i++) { if (expr[i] === "(") depth++; else if (expr[i] === ")") depth--; }
    for (const t of tokens(expr.slice(from, i - 1))) {
      const shown = t.kind === "word" ? map.shown.get(t.text) : undefined;
      if (shown) out.add(shown.slice(0, shown.indexOf(".")));
    }
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "1 invoices row appears", "3 invoices rows appear". */
const rowsAppear = (n: number, table: string) => `${plural(n, `${table} row`)} ${n === 1 ? "appears" : "appear"}`;

/**
 * Answers a query over a multi-table handle: the from clause joined, the rest run over the joined rows, the answer
 * told back with table.column names, sources and the join block. `ctx.incomplete` is filled from the tables.
 */
export function joinQuery(
  ctx: { handle: string; version: number; tool: string },
  tables: Map<string, JoinTable>,
  args: Record<string, unknown>,
  limits: JoinLimits,
): VirtualToolResult {
  const raw = typeof args.expr === "string" ? args.expr.trim() : "";
  if (!raw) return { isError: true, text: `Missing required parameter "expr" for jdogo_query.` };
  const names = [...tables.keys()];
  const fail = (m: string): VirtualToolResult => ({ isError: true, text: `jdogo_query: ${m}` });
  const head = lower(tokens(raw)[0]);
  if (head === "unmatched") return unmatchedStatement(ctx, tables, raw, limits);
  if (head === "duplicates") return duplicatesStatement(ctx, tables, raw, limits);
  let parsed = parseFrom(raw, tables);
  if (parsed && "error" in parsed) return fail(parsed.error);
  if (!parsed) {
    // no from clause: the one table the query names, if it names one
    const used = new Set<string>();
    for (const t of tokens(raw)) if (t.kind === "word" && t.text.includes(".")) { const n = t.text.slice(0, t.text.indexOf(".")); if (tables.has(n)) used.add(n); }
    // a bare count names no table: every table's rows (round 22: models asked it first, and got an error)
    if (!used.size && /^count$/i.test(raw.replace(/\s*\(\s*\*?\s*\)\s*$/, ""))) {
      const value: Record<string, number> = {};
      for (const [n, t] of tables) value[n] = t.data.length;
      const partial = [...tables.values()].filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`);
      return {
        text: JSON.stringify({ expr: raw, statement: "count per table", value,
          ...(partial.length ? { complete: false, incomplete: partial.join("; ") } : { complete: true }),
          verified: partial.length ? "not checked: incomplete" : "passed" }),
      };
    }
    if (used.size !== 1) {
      const example = names.length > 1 ? ` from ${names[0]} join ${names[1]} on ${names[1]}.<key> = ${names[0]}.<key>` : ` from ${names[0]}`;
      return fail(used.size
        ? `the query names ${[...used].join(" and ")}: say how they join, e.g. '${raw}${example}' (describe lists likely keys)`
        : `this handle has ${plural(names.length, "table")} (${names.join(", ")}): name the table, e.g. 'count from ${names[0]}', or join them:${example}`);
    }
    const only = [...used][0];
    parsed = { clause: { from: only, steps: [], text: `from ${only}` }, rest: raw };
  }
  const { clause, rest } = parsed;
  if (!rest) return fail(`say what to compute with the from clause, e.g. 'count ${clause.text}' or 'sum(<table>.<column>) ${clause.text}'`);
  // round 22: models asked for a distinct count per group to guard against repeated rows; the grammar has none
  if (/\bgroup\s+by\b/i.test(rest) && /\bcount\s*(?:\(\s*distinct\b|\s+distinct\s*\(|_distinct\s*\()/i.test(rest)) {
    const many = clause.steps.length ? clause.steps[clause.steps.length - 1].table : clause.from;
    return fail(`a group by counts with count, sum or avg, not count distinct. To count each row of a table once per group ` +
      `over a join, join the other side as one row per key: 'left join totals(${many}) on ...' (then 'with count' counts the ` +
      `from table's rows; '${many}._rows = 0' finds rows with none). The answer's join block says whether any table's rows repeat.`);
  }
  const inClause = [clause.from, ...clause.steps.map((s) => s.table)];
  // the work memory is charged first, so a query that does not fit stops before any of it runs
  const lim = reserve(limits, inClause.map((n) => tables.get(n)!), "This query");
  if ("error" in lim) return fail(lim.error);
  limits = lim;
  // totals(table): that table summed per key before the join
  const eff = new Map(tables);
  for (const st of clause.steps) {
    if (!st.totals) continue;
    const c = collapse(tables.get(st.table)!, st);
    if ("error" in c) return fail(c.error);
    eff.set(st.table, c);
  }
  const order = inClause.map((n) => eff.get(n)!);
  const map = columnMap(order);
  const rw = rewriteColumns(rest, map, inClause, names);
  if ("error" in rw) {
    const t = order.find((x) => x.totals && rw.error.startsWith(`${x.name} has no column`));
    return fail(t ? `${rw.error.replace(/ \(its columns:.*$/, "")}: totals(${t.name}) has its keys, the sums of its number columns and ${t.totals!.rowsColumn} (its columns: ${t.columns.join(", ")})` : rw.error);
  }
  const joined = runJoin(eff, clause, limits);
  if ("error" in joined) return { isError: true, text: joined.error };
  const incomplete = order.filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`).join("; ") || undefined;
  let rowsOf: (from: number, to: number) => Record<string, unknown>[];
  let inner: VirtualToolResult;
  const first = materialize(joined, map, 0);
  const mustStream = joined.count > COMPUTE_MAX_ROWS || (first && joined.count * (estimateOneRowBytes(first) + 64) > limits.maxBytes);
  const s = mustStream || joined.count > (limits.streamRows ?? STREAM_JOIN_ROWS) ? streamedJoin(ctx, joined, map, rw.expr, args, limits, incomplete) : null;
  // an answer with no matching rows (or 0) gets the engine's hints of the values there are: from whole rows
  const zero = (r: VirtualToolResult) => { try { const o = JSON.parse(r.text); return o.matched_rows === 0 || o.value === 0; } catch { return false; } };
  if (s && (mustStream || (!("error" in s) && !s.inner.isError && !zero(s.inner)))) {
    // more joined rows than one query holds, or than STREAM_JOIN_ROWS: made and aggregated part by part (count, sum,
    // avg, min, max, count distinct, group by), as a file too big for memory is read; sums of columns added or
    // subtracted become a column. A form the parts cannot answer runs over whole rows below, when they fit.
    if ("error" in s) return fail(s.error);
    ({ rowsOf, inner } = s);
  } else {
    // 4.7: an aggregate reads only the columns it names, so only those are built (about a third of the memory and
    // time of whole rows); anything else, and any error, runs over whole rows as before
    const named = namedColumns(rw.expr, map);
    const run = (only?: Set<string>) => {
      const rows = joinedRows(joined, map, limits, only);
      if ("error" in rows) return rows;
      // no joined rows: the engine finds columns in rows, so arithmetic inside an aggregate cannot be read; the answer
      // over no rows does not depend on it (sum 0, no groups), so the argument becomes a plain column
      const expr = rows.length ? rw.expr : rw.expr.replace(/\b(sum|avg|min|max|median)\s*\(([^()]*[-+*/][^()]*)\)/gi, "$1(__no_rows)");
      return { rows, inner: queryRows({ ...ctx, ...(incomplete ? { incomplete } : {}) }, rows, { ...args, expr }) };
    };
    let r = named ? run(named) : run();
    if (named && !("error" in r) && r.inner.isError) r = run();
    if ("error" in r) return { isError: true, text: r.error };
    const rows = r.rows;
    rowsOf = (from, to) => rows.slice(from, to);
    inner = r.inner;
  }
  if (inner.isError) return { ...inner, text: renameText(inner.text, map).replace(rw.expr, rest) };
  let out: Record<string, unknown>;
  try { out = JSON.parse(inner.text); } catch { return { ...inner, text: renameText(inner.text, map) }; }
  out = tellBack(out, map, false) as Record<string, unknown>;
  out.expr = raw;
  if (Array.isArray(out.row_refs)) {
    out.row_refs = (out.row_refs as unknown[]).map((ref) => typeof ref === "number" && ref >= 0 && ref < joined.count ? sourcesOf(joined, ref) : ref);
  }
  if (joined.blocks.length) out.join = blockOut(joined, countedTables(rw.expr, map, clause.from));
  if (!joined.count && joined.blocks.length) {
    out.join_note = `the join gives no rows: ${joined.blocks.map((b) => `${b.matched_left} of ${b.left_rows} ${b.left} rows match ${b.right}`).join("; ")} (see key_types and null_keys)`;
  }
  let verified = typeof out.verified === "string" ? out.verified : undefined;
  const recountFailed = joined.blocks.find((b) => b.recount !== "passed");
  if (recountFailed) verified = `mismatch: join recount (${recountFailed.right}: ${recountFailed.recount})`;
  else if (verified?.startsWith("passed")) {
    const fanned = [...summedTables(rw.expr, map)].filter((t) => joined.repeated.has(t));
    if (fanned.length) {
      const many = joined.blocks.find((b) => b.duplicate_keys_right.count && fanned.some((f) => b.left.split(" + ").includes(f)));
      const hint = many ? `; to sum ${many.right} per key before joining, join totals(${many.right}) instead of ${many.right}` : "";
      verified = `not checked: fan-out (${fanned.map((t) => `${rowsAppear(joined.repeated.get(t)!, t)} more than once in the join`).join("; ")}, so the sum counts them once per match${hint})`;
    } else if (joined.blocks.length && summedTables(rw.expr, map).size) {
      // money over a join: recomputed per key from the source rows (design §7), else not checked
      const mc = moneyCheck(joined, map, rw.expr, rowsOf, out, tables);
      if (!mc.applicable) verified = `not checked: ${mc.why}`;
      else if (!mc.ok) verified = `mismatch: per-key money check (${mc.detail})`;
      else out.money_check = `passed: ${mc.rows} joined rows recomputed from the source rows${order.some((t) => t.totals) ? ", each total recounted from its rows" : ""}`;
    }
  }
  if (verified !== undefined) out.verified = verified;
  return { text: JSON.stringify(out), verified: verified === undefined ? inner.verified : verified.startsWith("passed") };
}

/** The rows of a join that does not fit as a virtual table, queried part by part (stream.ts). */
function streamedJoin(
  ctx: { handle: string; version: number; tool: string }, j: Joined, map: ColumnMap, expr: string,
  args: Record<string, unknown>, limits: JoinLimits, incomplete: string | undefined,
): { inner: VirtualToolResult; rowsOf: (from: number, to: number) => Record<string, unknown>[] } | { error: string } {
  const flat = [...map.shown.keys()];
  const known = new Set(flat);
  // sum(a - b): the one-pass grammar reads columns, so each such argument becomes a column of exact values
  const derived: { name: string; terms: { sign: 1 | -1; col?: string; lit?: number }[] }[] = [];
  let bad: string | undefined;
  const rewritten = expr.replace(/\b(sum|avg|min|max)\s*\(([^()]*[-+][^()]*)\)/gi, (whole, agg: string, e: string) => {
    if (!LINEAR.test(e)) { bad ??= e.trim(); return whole; }
    const terms: { sign: 1 | -1; col?: string; lit?: number }[] = [];
    for (const m of e.replace(/\s+/g, "").matchAll(/([+-]?)([A-Za-z_]\w*|\d+(?:\.\d+)?)/g)) {
      const sign = m[1] === "-" ? -1 : 1;
      if (/^\d/.test(m[2])) terms.push({ sign, lit: Number(m[2]) });
      else if (known.has(m[2])) terms.push({ sign, col: m[2] });
      else { bad ??= e.trim(); return whole; }
    }
    let name = `__sum${derived.length + 1}`;
    while (known.has(name)) name += "_";
    derived.push({ name, terms });
    return `${agg}(${name})`;
  });
  if (bad !== undefined) {
    return { error: `the join gives ${j.count} rows, more than ${COMPUTE_MAX_ROWS} one query holds at once, so it is aggregated part by part: inside sum, avg, min or max that takes columns added or subtracted (and numbers), not "${tellBackText(bad, map)}"; filter the tables first (where) to use other arithmetic` };
  }
  let notNumber: string | undefined;
  // 4.7: an aggregate's parts hold only the columns it names
  const only = namedColumns(expr, map) ?? undefined;
  const rowsOf = (from: number, to: number) => {
    const out: Record<string, unknown>[] = new Array(Math.max(0, to - from));
    for (let t = from; t < to; t++) {
      const row = materialize(j, map, t, only)!;
      for (const d of derived) {
        const sum = new ExactSum();
        let v: number | string | null = 0;
        for (const term of d.terms) {
          const x = term.lit ?? row[term.col!];
          if (x === null || x === undefined) { v = null; break; }
          if (typeof x !== "number") { notNumber ??= map.shown.get(term.col!) ?? term.col; v = null; break; }
          sum.add(x, term.sign);
        }
        row[d.name] = v === null ? null : sum.value();
      }
      out[t - from] = row;
    }
    return out;
  };
  const vt: StreamedTable = {
    path: "(join)", kind: "csv", size: 0, mtimeMs: 0, offsets: new Float64Array(0), rowCount: j.count,
    columns: [JOIN_ROW_ID, ...flat, ...derived.map((d) => d.name)], fieldTypes: "", notes: [], indexBytes: 0,
    ...(incomplete ? { incomplete } : {}),
    virtual: { read: (from, to) => rowsOf(from, to) },
  };
  const inner = streamedOp(vt, {
    handle: ctx.handle, tool: ctx.tool, workBytes: limits.maxBytes, readBytes: 1 << 20, ttlSeconds: 0, mode: "readable",
    deadline: limits.deadline, timeoutSeconds: limits.timeoutSeconds, cancelled: limits.cancelled,
  }, "query", { ...args, expr: rewritten });
  if (notNumber) return { error: `${notNumber} has values that are not numbers, so it cannot be added or subtracted` };
  if (inner.isError) return { inner: { ...inner, text: inner.text.replace(/This file is streamed from disk: /, "The join is aggregated part by part: ").replace(/the file has (\d+) rows/, "the join gives $1 rows") }, rowsOf };
  // the derived columns are told back as the arithmetic they stand for
  let text = inner.text;
  for (const d of derived) {
    const e = d.terms.map((t, k) => `${t.sign === -1 ? (k ? " - " : "-") : k ? " + " : ""}${t.lit ?? t.col}`).join("");
    text = text.split(d.name).join(e.replace(/"/g, ""));
  }
  text = text.replace(/"streamed":"read from disk in (\d+) parts?"/, (_, n) => `"streamed":"the ${j.count} joined rows aggregated in ${n} part${n === "1" ? "" : "s"}"`);
  // the rows the answer counts, as the engine lists them (row_refs): the joined rows its where clause keeps, in order,
  // the first REFS_CAP of them (joinQuery tells each back as its sources)
  const refs = only ? matchedRefs(j.count, rowsOf, whereOf(expr), limits) : null;
  if (refs) {
    try {
      const o = JSON.parse(text);
      const shown = typeof args[REFS_ARG] === "number" ? (args[REFS_ARG] as number) : 20;
      o.row_refs = refs.slice(0, shown);
      o.row_refs_total = refs.length;
      text = JSON.stringify(o);
    } catch { /* an answer that is not JSON keeps its text */ }
  }
  return { inner: { ...inner, text }, rowsOf };
}

const tellBackText = (s: string, map: ColumnMap) => renameText(s, map);

/** The engine lists at most this many row references (row_refs_total counts up to it). */
const REFS_CAP = 1000;

/** The where clause of an aggregate (a group by's, without its having), or "" for none. */
function whereOf(expr: string): string {
  const spec = /\bgroup\s+by\b/i.test(expr) ? groupSpec(expr) : null;
  if (spec) return spec.where ?? "";
  const m = /\swhere\s+(.+)$/is.exec(expr);
  return m ? m[1] : "";
}

/** The first REFS_CAP joined rows a where clause keeps (all rows without one), read part by part; null on an error. */
function matchedRefs(count: number, rowsOf: (from: number, to: number) => Record<string, unknown>[], where: string, limits: JoinLimits): number[] | null {
  const out: number[] = [];
  if (!where) { for (let t = 0; t < Math.min(count, REFS_CAP); t++) out.push(t); return out; }
  const PART = 65_536;
  for (let a = 0; a < count && out.length < REFS_CAP; a += PART) {
    if (limits.cancelled?.() || Date.now() > limits.deadline) return null;
    const r = runCompute(`count where ${where}`, rowsOf(a, Math.min(count, a + PART)), { withRefs: true });
    if (!r.ok) return null;
    for (const i of (r.row_refs ?? []) as number[]) { if (out.length >= REFS_CAP) break; out.push(a + i); }
  }
  return out;
}

/** An aggregate's flat columns (count, sum, avg, min, max, median, group by); null for anything else (a listing). */
function namedColumns(expr: string, map: ColumnMap): Set<string> | null {
  const head = lower(tokens(expr).find((t) => t.kind === "word"));
  if (!/^(count|sum|avg|min|max|median|top|bottom|group|rank)$/.test(head) && !/\bgroup\s+by\b/i.test(expr)) return null;
  const out = new Set<string>([JOIN_ROW_ID]);
  for (const t of tokens(expr)) if (t.kind === "word" && map.shown.has(t.text)) out.add(t.text);
  return out;
}

function sourcesOf(j: Joined, t: number): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  j.order.forEach((tab, q) => {
    const r = j.picks[q][t];
    if (r < 0) out[tab.name] = null;
    else if (tab.totals) {
      const tt = tab.totals, a = tt.srcStart[r], b = tt.srcStart[r + 1], n = b - a;
      const src = Array.from(tt.srcRows.subarray(a, Math.min(b, a + 5)), (i) => sourceAt(tt.from, i));
      out[tab.name] = n <= 5 ? src.join(", ") : `${src.join(", ")} and ${n - 5} more`;
    }
    else out[tab.name] = sourceAt(tab, r);
  });
  return out;
}

/**
 * The tables a query's answer depends on being counted once: those a sum, average or median reads, and for a plain
 * count (not count distinct) the from table. Round 22's pilot (2026-12-31): a note on every repeated table (customers
 * repeat once per invoice in any many-to-one join) made models check answers that were already passed.
 */
export function countedTables(expr: string, map: ColumnMap, from: string): Set<string> {
  const out = summedTables(expr, map);
  const plainCount = tokens(expr).some((t, i, all) => t.kind === "word" && lower(t) === "count" && !(all[i + 1] && /^(distinct|\()$/i.test(all[i + 1].text)));
  if (plainCount || /\bcount\s*\(\s*\*?\s*\)/i.test(expr)) out.add(from);
  return out;
}

function blockOut(j: Joined, counted: Set<string> = new Set()): unknown {
  const blocks = j.blocks.map((b) => {
    const fan = [b.left.split(" + ").filter((n) => j.repeated.has(n)), j.repeated.has(b.right) ? [b.right] : []].flat().filter((n) => counted.has(n));
    return {
      ...b,
      ...(fan.length ? { fan_out: `${fan.map((t) => rowsAppear(j.repeated.get(t)!, t)).join(" and ")} more than once in the joined rows: count counts joined rows (count distinct(table.id) counts the table's own), and a sum over a repeated table is not checked` } : {}),
    };
  });
  return blocks.length === 1 ? blocks[0] : blocks;
}

// ------------------------------------------------------------------ the per-key money check

type Check = { applicable: false; why: string } | { applicable: true; ok: boolean; detail: string; rows: number };

const LINEAR = /^\s*-?\s*(?:[A-Za-z_]\w*|\d+(?:\.\d+)?)(?:\s*[+-]\s*(?:[A-Za-z_]\w*|\d+(?:\.\d+)?))*\s*$/;
const NOT_COVERED = "the per-key money check covers sum or avg of columns added or subtracted, optionally grouped by one column, with a where clause";
/**
 * The rows a where clause keeps, by the engine's evaluator; a clause that compares two columns (which the grammar has
 * no form for) is first rewritten over derived columns, as the answer itself was (round 22: `where payments.amount >
 * invoices.amount` left every overpayment total not checked).
 */
function whereMask(rows: Record<string, unknown>[], where: string): Uint8Array {
  try { return matchingRows(rows, where); } catch (e) {
    const d = deriveArithmetic(`count where ${where}`, rows);
    const w = d ? /^count where (.+)$/is.exec(d.expr) : null;
    if (!d || !w || d.rows.length !== rows.length) throw e;
    return matchingRows(d.rows, w[1]);
  }
}

/**
 * The rows of a table a where clause keeps, evaluated a part at a time (the evaluator takes at most COMPUTE_MAX_ROWS
 * rows, and a part's row objects are all that is built at once). Each row is judged on its own values, so the parts
 * give the mask the whole table would.
 */
function tableMask(t: ColumnTable, where: string): Uint8Array {
  const out = new Uint8Array(t.length);
  for (const p of parts(t)) out.set(matchingRows(p.rows, where), p.start);
  return out;
}

/** A key as text for the check: its own encoding, not the join's. */
const checkKey = (vs: unknown[]) => JSON.stringify(vs.map((v) => [typeof v, v]));

/**
 * Recomputes a sum or average over joined rows from the source rows: each operand read from its table's own row (a
 * totals(table) operand summed again from that table's rows), each row's value as an exact decimal, summed per
 * group, and compared exactly with the answer. Which rows count is the where clause, evaluated by the engine.
 */
export function moneyCheck(j: Joined, map: ColumnMap, expr: string, rowsIn: Record<string, unknown>[] | ((from: number, to: number) => Record<string, unknown>[]), out: Record<string, unknown>, raw: Map<string, JoinTable>): Check {
  const rowsOf = typeof rowsIn === "function" ? rowsIn : (from: number, to: number) => rowsIn.slice(from, to);
  const a = /^\s*(sum|avg)\s*\((.+?)\)\s*(?:where\s+(.+))?$/is.exec(expr);
  const b = a ? null : /^\s*(?:(?:top|bottom)\s+\d+\s+)?group\s+by\s+([A-Za-z_]\w*)\s+with\s+(sum|avg)\s*\((.+?)\)\s*(?:where\s+(.+))?$/is.exec(expr);
  if (!a && !b) return { applicable: false, why: NOT_COVERED };
  const agg = (a ? a[1] : b![2]).toLowerCase(), e = a ? a[2] : b![3], where = a ? a[3] : b![4], by = b ? b[1] : undefined;
  if (!LINEAR.test(e)) return { applicable: false, why: NOT_COVERED };
  const terms: { sign: 1 | -1; col?: string; lit?: Dec }[] = [];
  for (const m of e.replace(/\s+/g, "").matchAll(/([+-]?)([A-Za-z_]\w*|\d+(?:\.\d+)?)/g)) {
    const sign = m[1] === "-" ? -1 : 1;
    if (/^\d/.test(m[2])) terms.push({ sign, lit: decOfNumber(Number(m[2]))! });
    else if (map.shown.has(m[2])) terms.push({ sign, col: m[2] });
    else return { applicable: false, why: NOT_COVERED };
  }
  // totals recounted from the source rows, apart from collapse()
  const recounted = new Map<string, { index: KeyMap<number>; n: number[]; sums: Map<string, ExactSums> }>();
  for (const tab of j.order) {
    if (!tab.totals) continue;
    const src = raw.get(tab.name)!;
    let wm: Uint8Array | null = null;
    if (tab.totals.where) { try { wm = tableMask(src.data, bareWhere(tab.totals.where, tab.name)); } catch { return { applicable: false, why: NOT_COVERED }; } }
    const index = new KeyMap<number>(), n: number[] = [];
    const sums = tab.totals.sums, keys = tab.totals.keys;
    const keyRead = keys.map((c) => src.data.column(c));
    // each source row's key number, then the sums a column at a time
    const gOf = new Int32Array(src.data.length).fill(-1);
    for (let i = 0; i < src.data.length; i++) {
      if (wm && !wm[i]) continue;
      const kv = keyRead.map((f) => f(i));
      if (kv.some((v) => v === null || v === undefined)) continue;
      let g = index.get(kv);
      if (g === undefined) { g = n.length; n.push(0); index.set(kv, g); }
      n[g]++;
      gOf[i] = g;
    }
    const accs = new Map<string, ExactSums>();
    for (const c of sums) {
      const read = src.data.column(c), acc = new ExactSums(n.length);
      for (let i = 0; i < gOf.length; i++) { if (gOf[i] < 0) continue; const v = read(i); if (typeof v === "number") acc.add(gOf[i], v); }
      accs.set(c, acc);
    }
    recounted.set(tab.name, { index, n, sums: accs });
  }
  const pos = new Map(j.order.map((t, q) => [t.name, q]));
  const zero = decOfNumber(0)!;
  const groups = new KeyMap<{ group: unknown; sum: ExactSum; total?: Dec; n: number }>();
  let counted = 0;
  // each term once: the table it reads, its row number in the join, and whether it is a recounted total
  const plan = terms.map((term) => {
    if (term.lit) return { term, lit: term.lit };
    const shown = map.shown.get(term.col!)!;
    const tname = shown.slice(0, shown.indexOf(".")), col = shown.slice(shown.indexOf(".") + 1);
    const q = pos.get(tname)!, tab = j.order[q];
    const total = !!tab.totals && (tab.totals.sums.includes(col) || col === tab.totals.rowsColumn);
    return { term, shown, tname, col, q, tab, total };
  });
  const vals: (number | Dec | null)[] = new Array(plan.length);
  // a recounted total: added from its group's exact sum (no fraction per row)
  const accOf: (ExactSums | null)[] = new Array(plan.length).fill(null), gOfTerm = new Int32Array(plan.length);
  // the joined rows (for the where and the group) in parts, so a join too big for memory is checked too
  const PART = 10_000;
  let part: Record<string, unknown>[] = [], partStart = 0, mask: Uint8Array | null = null;
  for (let t = 0; t < j.count; t++) {
    if (t === partStart + part.length || t === 0) {
      partStart = t;
      part = (by || where) ? rowsOf(t, Math.min(j.count, t + PART)) : new Array(Math.min(PART, j.count - t));
      if (where) { try { mask = whereMask(part, where); } catch { return { applicable: false, why: NOT_COVERED }; } }
    }
    if (mask && !mask[t - partStart]) continue;
    // every group the rows make, even one whose rows all have a null term (its sum is 0, as the engine gives it)
    const group = by ? part[t - partStart][by] : null;
    let g = groups.get([group]);
    if (!g) { g = { group, sum: new ExactSum(), n: 0 }; groups.set([group], g); }
    let skip = false;
    for (let k = 0; k < plan.length && !skip; k++) {
      const pl = plan[k];
      accOf[k] = null;
      if (pl.lit) { vals[k] = pl.lit; continue; }
      const r = j.picks[pl.q!][t];
      const tab = pl.tab!;
      if (pl.total) {
        if (r < 0) { vals[k] = 0; continue; }
        const rc = recounted.get(pl.tname!)!;
        const g = rc.index.get(tab.totals!.keys.map((c) => tab.data.get(r, c)));
        if (g === undefined) return { applicable: true, ok: false, detail: `${pl.tname} has a total for a key with no rows`, rows: counted };
        if (pl.col === tab.totals!.rowsColumn) vals[k] = rc.n[g];
        else { accOf[k] = rc.sums.get(pl.col!)!; gOfTerm[k] = g; }
      } else {
        const x = r < 0 ? null : tab.data.get(r, pl.col!);
        if (x === null || x === undefined) skip = true;
        else if (typeof x === "number") vals[k] = x;
        else return { applicable: false, why: `${pl.shown} has values that are not numbers` };
      }
    }
    if (skip) continue;
    for (let k = 0; k < plan.length; k++) {
      const sign = plan[k].term.sign;
      if (accOf[k]) { accOf[k]!.addTo(g.sum, gOfTerm[k], sign); continue; }
      const v = vals[k]!;
      if (typeof v === "number") g.sum.add(v, sign); else g.sum.addDec(v, sign);
    }
    g.n++;
    counted++;
  }
  for (const g of groups.values()) g.total = g.sum.dec();
  const expected = (g: { total?: Dec; n: number }): Dec | null => (agg === "sum" ? g.total! : g.n ? div(g.total!, decOfNumber(g.n)!) : null);
  const same = (got: unknown, want: Dec | null): boolean => {
    if (want === null) return got === null || got === undefined;
    if (typeof got === "string") { const d = decOfNumber(Number(got)); return d !== null && (cmp(d, want) === 0 || toNumber(want).value === Number(got)); }
    if (typeof got !== "number") return false;
    const d = decOfNumber(got);
    return (d !== null && cmp(d, want) === 0) || toNumber(want).value === got;
  };
  if (!by) {
    const g = [...groups.values()][0] ?? { total: zero, n: 0 };
    const want = expected(g);
    if (!same(out.value, want) && !(agg === "sum" && g.n === 0 && (out.value === 0 || out.value === null))) {
      return { applicable: true, ok: false, detail: `the answer is ${JSON.stringify(out.value)}, the source rows give ${want ? decToText(want).text : "null"}`, rows: counted };
    }
    return { applicable: true, ok: true, detail: "", rows: counted };
  }
  const shownGroups = Array.isArray(out.groups) ? (out.groups as { group: unknown; value: unknown }[]) : null;
  if (!shownGroups) return { applicable: false, why: NOT_COVERED };
  for (const sg of shownGroups) {
    const g = groups.get([sg.group]);
    const want = g ? expected(g) : null;
    if (!g || (!same(sg.value, want) && !(agg === "sum" && g.n === 0 && (sg.value === 0 || sg.value === null)))) {
      return { applicable: true, ok: false, detail: `group ${JSON.stringify(sg.group)}: the answer is ${JSON.stringify(sg.value)}, the source rows give ${want ? decToText(want).text : "no rows"}`, rows: counted };
    }
  }
  if (typeof out.total_groups === "number" && out.total_groups !== groups.size) {
    return { applicable: true, ok: false, detail: `${out.total_groups} groups in the answer, ${groups.size} in the source rows`, rows: counted };
  }
  return { applicable: true, ok: true, detail: "", rows: counted };
}

// ------------------------------------------------------------------ fast exact sums and keys

/**
 * An exact sum of numbers as the decimals they are written as: an integer at the largest scale seen, kept in a
 * double while it is a safe integer and in a BigInt past that; anything else (exponents) as an exact fraction.
 */
export class ExactSum {
  private small = 0;
  private big: bigint | null = null;
  private scale = 0;
  private rest: Dec | null = null;
  private rescale(s: number): void {
    if (s <= this.scale) return;
    const k = s - this.scale;
    this.scale = s;
    if (this.big === null) {
      const v = this.small * 10 ** k;
      if (Number.isSafeInteger(v) && Math.abs(this.small) <= Number.MAX_SAFE_INTEGER / 10 ** k) { this.small = v; return; }
      this.big = BigInt(this.small);
    }
    this.big = this.big! * 10n ** BigInt(k);
  }
  /** Adds sign × i / 10^s (i a safe integer). */
  addInt(i: number, s: number, sign: number): void {
    this.rescale(s);
    const m = 10 ** (this.scale - s);
    if (this.big === null) {
      const v = this.small + sign * i * m;
      if (Number.isSafeInteger(v) && Number.isSafeInteger(i * m)) { this.small = v; return; }
      this.big = BigInt(this.small);
    }
    this.big = this.big! + BigInt(sign) * BigInt(i) * 10n ** BigInt(this.scale - s);
  }
  /** Adds sign × x; false when x is not a finite number. */
  add(x: number, sign = 1): boolean {
    if (Number.isSafeInteger(x)) { this.addInt(x, 0, sign); return true; }
    if (!Number.isFinite(x)) return false;
    const t = String(x);
    const dot = t.indexOf(".");
    if (dot >= 0 && t.indexOf("e") < 0) {
      const i = Number(t.slice(0, dot) + t.slice(dot + 1));
      if (Number.isSafeInteger(i)) { this.addInt(i, t.length - dot - 1, sign); return true; }
    }
    const d = decOfNumber(x)!;
    const sd = sign === 1 ? d : { n: -d.n, d: d.d };
    this.rest = this.rest ? add(this.rest, sd) : sd;
    return true;
  }
  /** Adds sign × another sum, exactly: as scaled integers while both are, else as fractions. */
  addSum(o: ExactSum, sign = 1): void {
    if (o.big === null && o.rest === null) { this.addInt(o.small, o.scale, sign); return; }
    if (o.rest) this.addDec(o.rest, sign);
    if (o.big !== null) {
      this.rescale(o.scale);
      if (this.big === null) this.big = BigInt(this.small);
      this.big = this.big + BigInt(sign) * o.big * 10n ** BigInt(this.scale - o.scale);
    } else this.addInt(o.small, o.scale, sign);
  }
  addDec(d: Dec, sign = 1): void {
    const sd = sign === 1 ? d : { n: -d.n, d: d.d };
    this.rest = this.rest ? add(this.rest, sd) : sd;
  }
  /** The sum as a row holds it: a number when one holds it exactly, else its decimal text (asValue). */
  value(): number | string {
    if (this.big === null && this.rest === null) {
      const n = scaledNumber(this.small, this.scale);
      if (n !== undefined) return n;
    }
    return asValue(this.dec());
  }
  dec(): Dec {
    const n = this.big ?? BigInt(this.small);
    const d = parseDec(`${n}e-${this.scale}`)!;
    return this.rest ? add(d, this.rest) : d;
  }
}

/** small / 10^scale as a number when the number writes it exactly, else undefined. */
function scaledNumber(small: number, scale: number): number | undefined {
  if (scale === 0) return small;
  const neg = small < 0;
  let digits = String(Math.abs(small)).padStart(scale + 1, "0");
  digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, "");
  const text = (neg && digits !== "0" ? "-" : "") + digits;
  const n = Number(text);
  return String(n) === text ? n : undefined;
}

/**
 * Exact sums for many groups at once, as ExactSum gives them: each group a scaled integer in a double while it is a
 * safe integer at one scale, and an ExactSum of its own from the first value that does not fit that (a BigInt, an
 * exponent, a scale past 255). No object per group for ordinary amounts.
 */
export class ExactSums {
  private small: Float64Array;
  private scale: Uint8Array;
  private over = new Map<number, ExactSum>();
  private isOver: Uint8Array;
  constructor(n: number) { this.small = new Float64Array(n); this.scale = new Uint8Array(n); this.isOver = new Uint8Array(n); }

  private escalate(g: number): ExactSum {
    const e = new ExactSum();
    e.addInt(this.small[g], this.scale[g], 1);
    this.over.set(g, e);
    this.isOver[g] = 1;
    return e;
  }

  /** Adds sign × x to group g; false when x is not a finite number. */
  add(g: number, x: number, sign = 1): boolean {
    if (this.isOver[g]) return this.over.get(g)!.add(x, sign);
    let i: number, s: number;
    if (Number.isSafeInteger(x)) { i = x; s = 0; }
    else {
      if (!Number.isFinite(x)) return false;
      const t = String(x);
      const dot = t.indexOf(".");
      if (dot < 0 || t.indexOf("e") >= 0) return this.escalate(g).add(x, sign);
      i = Number(t.slice(0, dot) + t.slice(dot + 1));
      s = t.length - dot - 1;
      if (!Number.isSafeInteger(i) || s > 255) return this.escalate(g).add(x, sign);
    }
    const cur = this.scale[g];
    let v = this.small[g];
    if (s > cur) {
      const k = 10 ** (s - cur);
      const w = v * k;
      if (!Number.isSafeInteger(w) || Math.abs(v) > Number.MAX_SAFE_INTEGER / k) return this.escalate(g).add(x, sign);
      v = w;
      this.scale[g] = s;
      this.small[g] = v;
    }
    const m = 10 ** (this.scale[g] - s);
    const im = i * m, nv = v + sign * im;
    if (!Number.isSafeInteger(nv) || !Number.isSafeInteger(im)) return this.escalate(g).add(x, sign);
    this.small[g] = nv;
    return true;
  }

  /** Group g's sum as a row holds it (ExactSum.value). */
  value(g: number): number | string {
    if (this.isOver[g]) return this.over.get(g)!.value();
    const n = scaledNumber(this.small[g], this.scale[g]);
    if (n !== undefined) return n;
    const e = new ExactSum();
    e.addInt(this.small[g], this.scale[g], 1);
    return e.value();
  }

  /** Adds sign × group g's sum to an ExactSum. */
  addTo(target: ExactSum, g: number, sign = 1): void {
    if (this.isOver[g]) target.addSum(this.over.get(g)!, sign);
    else target.addInt(this.small[g], this.scale[g], sign);
  }
}

const isPrim = (v: unknown) => v === null || v === undefined || typeof v !== "object";

/** A map keyed by a list of values: one primitive value is its own key, anything else its typed JSON. */
export class KeyMap<V> {
  private p = new Map<unknown, V>();
  private o = new Map<string, V>();
  get size(): number { return this.p.size + this.o.size; }
  get(vs: unknown[]): V | undefined { return vs.length === 1 && isPrim(vs[0]) ? this.p.get(vs[0]) : this.o.get(checkKey(vs)); }
  set(vs: unknown[], v: V): void { if (vs.length === 1 && isPrim(vs[0])) this.p.set(vs[0], v); else this.o.set(checkKey(vs), v); }
  values(): IterableIterator<V> { const a = [...this.p.values(), ...this.o.values()]; return a[Symbol.iterator](); }
}

// ------------------------------------------------------------------ unmatched and duplicates

const sourceOf = (t: JoinTable, r: Record<string, unknown>) => `${String(r[t.fileColumn])}:${String(r[t.lineColumn])}`;
/** Row r's file and line, as file:line. */
const sourceAt = (t: JoinTable, r: number) => `${t.data.fileOf(r)}:${t.data.lineOf(r)}`;
const LISTED = 20;

/** Exact totals of the columns whose values are all numbers, over the given rows. */
function numberTotals(t: JoinTable, rows: Record<string, unknown>[]): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  for (const c of t.columns) {
    if (c === t.fileColumn || c === t.lineColumn) continue;
    let sum: Dec | null = null, ok = true, seen = false;
    for (const r of rows) {
      const v = r[c];
      if (v === null || v === undefined) continue;
      if (typeof v !== "number") { ok = false; break; }
      seen = true;
      const d = decOfNumber(v);
      if (d) sum = sum ? add(sum, d) : d;
    }
    if (ok && seen && sum) out[`${t.name}.${c}`] = asValue(sum);
  }
  return out;
}

/** `unmatched payments vs invoices on payments.invoice_id = invoices.id [where ...]`: rows of the first with no match. */
function unmatchedStatement(ctx: { handle: string; version: number }, tables: Map<string, JoinTable>, raw: string, limits: JoinLimits): VirtualToolResult {
  const fail = (m: string): VirtualToolResult => ({ isError: true, text: `jdogo_query: ${m}` });
  const tk = tokens(raw);
  const usage = "write it as: unmatched payments vs invoices on payments.invoice_id = invoices.id [where ...] (rows of payments with no invoice)";
  if (tk[1]?.kind !== "word" || !["vs", "against", "in", "without"].includes(lower(tk[2])) || tk[3]?.kind !== "word" || lower(tk[4]) !== "on") return fail(usage);
  const a = tk[1].text, b = tk[3].text;
  const whereAt = tk.findIndex((t, i) => i > 4 && lower(t) === "where");
  const onText = raw.slice(tk[5]?.start ?? raw.length, whereAt > 0 ? tk[whereAt].start : raw.length).trim();
  const where = whereAt > 0 ? raw.slice(tk[whereAt].end).trim() : "";
  const p = parseFrom(`count from ${a} left join ${b} on ${onText}`, tables);
  if (!p) return fail(usage);
  if ("error" in p) return fail(p.error);
  if (p.rest !== "count") return fail(`the keys after on did not read as table.column = table.column pairs; ${usage}`);
  const A = tables.get(a)!, B = tables.get(b)!;
  let wm: Uint8Array | null = null;
  if (where) {
    const only = rewriteColumns(where, columnMap([A]), [a], [...tables.keys()]);
    if ("error" in only) return fail(`${only.error} (the where clause of unmatched is about ${a}'s rows)`);
    try { wm = tableMask(A.data, bareWhere(where, a)); } catch (e) { return fail((e as Error).message); }
  }
  const lim = reserve(limits, [A, B], "unmatched");
  if ("error" in lim) return fail(lim.error);
  const j = runJoin(tables, p.clause, lim);
  if ("error" in j) return { isError: true, text: j.error };
  const left: Record<string, unknown>[] = [];
  for (let t = 0; t < j.count; t++) {
    if (j.picks[1][t] >= 0) continue;
    const r = j.picks[0][t];
    if (wm && !wm[r]) continue;
    left.push(A.data.row(r));
  }
  // the check: B's keys as a set, A's rows tested one by one
  const step = p.clause.steps[0];
  const bKeys = new KeyMap<true>();
  const bRead = step.on.map((q) => B.data.column(q.right.column)), aRead = step.on.map((q) => A.data.column(q.left.column));
  for (let r = 0; r < B.data.length; r++) { const kv = bRead.map((f) => f(r)); if (!kv.some((v) => v === null || v === undefined)) bKeys.set(kv, true); }
  let recount = 0;
  for (let i = 0; i < A.data.length; i++) {
    if (wm && !wm[i]) continue;
    const kv = aRead.map((f) => f(i));
    if (kv.some((v) => v === null || v === undefined) || !bKeys.get(kv)) recount++;
  }
  const incomplete = [A, B].filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`);
  const verified = qualifyVerification(recount === left.length ? "passed" : `mismatch: ${left.length} rows found, ${recount} on a second count`, incomplete);
  const cols = A.columns.filter((c) => c !== A.fileColumn && c !== A.lineColumn);
  const outObj = {
    handle: ctx.handle, version: ctx.version, expr: raw, statement: "unmatched",
    value: left.length, rows_checked: wm ? wm.reduce((n, x) => n + x, 0) : A.data.length,
    totals: numberTotals(A, left),
    rows: left.slice(0, LISTED).map((r) => ({ source: sourceOf(A, r), ...Object.fromEntries(cols.map((c) => [`${a}.${c}`, r[c] ?? null])) })),
    ...(left.length > LISTED ? { rows_shown: LISTED } : {}),
    complete: !incomplete.length, verified, join: blockOut(j),
  };
  return { text: JSON.stringify(outObj), verified: verified === "passed" };
}

/** `duplicates payments on id[, other] [where ...]`: key values that occur more than once, with their rows. */
function duplicatesStatement(ctx: { handle: string; version: number }, tables: Map<string, JoinTable>, raw: string, limits?: JoinLimits): VirtualToolResult {
  const fail = (m: string): VirtualToolResult => ({ isError: true, text: `jdogo_query: ${m}` });
  const tk = tokens(raw);
  const usage = "write it as: duplicates payments on id (or on invoice_id, amount) [where ...]";
  const t = tk[1]?.kind === "word" ? tables.get(tk[1].text) : undefined;
  if (!t) return fail(tk[1]?.kind === "word" ? `there is no table ${tk[1].text} in this handle: the tables are ${[...tables.keys()].join(", ")}` : usage);
  if (!["on", "by"].includes(lower(tk[2]))) return fail(usage);
  const cols: string[] = [];
  let i = 3;
  for (; i < tk.length; i++) {
    const w = tk[i];
    if (w.kind === "word" && lower(w) !== "where") {
      const c = w.text.startsWith(`${t.name}.`) ? w.text.slice(t.name.length + 1) : w.text;
      if (!t.columns.includes(c)) return fail(`${t.name} has no column ${c} (its columns: ${t.columns.join(", ")})`);
      cols.push(c);
      if (tk[i + 1]?.text === ",") { i++; continue; }
      i++;
    }
    break;
  }
  if (!cols.length) return fail(usage);
  if (i < tk.length && lower(tk[i]) !== "where") return fail(usage);
  if (limits) { const lim = reserve(limits, [t], "duplicates"); if ("error" in lim) return fail(lim.error); }
  const where = i < tk.length ? raw.slice(tk[i].end).trim() : "";
  let wm: Uint8Array | null = null;
  if (where) { try { wm = tableMask(t.data, bareWhere(where, t.name)); } catch (e) { return fail((e as Error).message); } }
  // 4.7: each key a number (no object or list per key); one key column: the value is its own key
  const vals = cols.map((c) => t.data.values(c));
  const one = cols.length === 1;
  const ids = new Map<unknown, number>();
  const cnt: number[] = [], first: number[] = [];
  const keyed: number[] = []; // the rows with a key, for the check
  let nullKeys = 0, total = 0;
  for (let n = 0; n < t.data.length; n++) {
    if (wm && !wm[n]) continue;
    total++;
    let k: unknown;
    if (one) { k = vals[0][n]; if (k === null || k === undefined) { nullKeys++; continue; } if (!isPrim(k)) k = keyPart(k); }
    else {
      const kv = vals.map((a) => a[n]);
      if (kv.some((v) => v === null || v === undefined)) { nullKeys++; continue; }
      k = kv.map(keyPart).join("\u0001");
    }
    keyed.push(n);
    const g = ids.get(k);
    if (g === undefined) { ids.set(k, cnt.length); cnt.push(1); first.push(n); } else cnt[g]++;
  }
  const dupIds: number[] = [];
  for (let g = 0; g < cnt.length; g++) if (cnt[g] > 1) dupIds.push(g);
  dupIds.sort((x, y) => cnt[y] - cnt[x] || first[x] - first[y]);
  // the rows of the keys listed (their first 10), from a second pass
  const listedRows = new Map<number, number[]>(dupIds.slice(0, LISTED).map((g) => [g, []]));
  if (listedRows.size) {
    const idOf = (n: number): number | undefined => {
      if (one) { const k = vals[0][n]; return ids.get(isPrim(k) ? k : keyPart(k)); }
      return ids.get(vals.map((a) => a[n]).map(keyPart).join("\u0001"));
    };
    for (const n of keyed) { const g = idOf(n); const l = g === undefined ? undefined : listedRows.get(g); if (l && l.length < 10) l.push(n); }
  }
  const keyAt = (n: number) => (one ? vals[0][n] : vals.map((a) => a[n]));
  const dups = dupIds.map((g) => ({ key: keyAt(first[g]), rows: { length: cnt[g] } as { length: number }, listed: listedRows.get(g) ?? [] }));
  // the check: the rows sorted by key (type, then value), runs of equal keys counted; apart from the map above
  const rank = (v: unknown) => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : typeof v === "boolean" ? 2 : 3);
  const cmpVal = (a: unknown, b: unknown): number => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0) return (a as number) - (b as number);
    if (ra === 3) { const x = JSON.stringify(a), y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; }
    return a === b ? 0 : (a as string) < (b as string) ? -1 : 1;
  };
  const cmpRow = (x: number, y: number): number => { for (const a of vals) { const c = cmpVal(a[x], a[y]); if (c) return c; } return 0; };
  const sorted = Int32Array.from(keyed).sort(cmpRow);
  let runKeys = 0, runRows = 0;
  for (let q = 0; q < sorted.length;) {
    let e = q + 1;
    while (e < sorted.length && cmpRow(sorted[e], sorted[q]) === 0) e++;
    if (e - q > 1) { runKeys++; runRows += e - q; }
    q = e;
  }
  const inDups = dups.reduce((n, g) => n + g.rows.length, 0);
  const incomplete = t.incomplete ? [`${t.name}: ${t.incomplete}`] : [];
  const verified = qualifyVerification(runKeys === dups.length && runRows === inDups ? "passed" : `mismatch: ${dups.length} keys found, ${runKeys} on a second count`, incomplete);
  const outObj = {
    handle: ctx.handle, version: ctx.version, expr: raw, statement: "duplicates",
    key: cols.map((c) => `${t.name}.${c}`).join(", "),
    value: dups.length, rows_in_duplicates: inDups, total_rows: total, null_keys: nullKeys,
    keys: dups.slice(0, LISTED).map((g) => ({ key: g.key, count: g.rows.length, rows: g.listed.map((n) => sourceAt(t, n)) })),
    ...(dups.length > LISTED ? { keys_shown: LISTED } : {}),
    complete: !incomplete.length, verified,
  };
  return { text: JSON.stringify(outObj), verified: verified === "passed" };
}

// ------------------------------------------------------------------ totals(table)

/** A where clause over one table, its `table.column` names written bare (as that table's rows have them). */
function bareWhere(where: string, table: string): string {
  return tokens(where).filter((t) => t.kind === "word" && t.text.startsWith(`${table}.`)).reverse()
    .reduce((acc, t) => acc.slice(0, t.start) + t.text.slice(table.length + 1) + acc.slice(t.end), where);
}

/** A number or a number kept as text (long or exact digits) as an exact decimal; null for anything else. */
export function decOf(v: unknown): Dec | null {
  if (typeof v === "number") return decOfNumber(v);
  return null;
}

/** An exact decimal as the value a row holds: a number when it is one exactly, else its decimal text. */
function asValue(d: Dec): number | string {
  const n = toNumber(d);
  return n.exact ? n.value : decToText(d).text;
}

/**
 * totals(table [where ...]) for a join step: the table's rows (after its where) as one row per key, each column whose
 * values are all numbers summed exactly, with the number of rows in `_rows`. Rows with a null key are left out and
 * counted. Each total keeps its source rows.
 */
export function collapse(table: JoinTable, step: JoinStep): JoinTable | { error: string } {
  const keys = step.on.map((p) => p.right.column);
  let mask: Uint8Array | null = null;
  const where = step.totals?.where;
  if (where) {
    try { mask = tableMask(table.data, bareWhere(where, table.name)); } catch (e) {
      return { error: `totals(${table.name} where ${where}): ${(e as Error).message}` };
    }
  }
  const skip = new Set([...keys, table.fileColumn, table.lineColumn]);
  const numeric = table.columns.filter((c) => {
    if (skip.has(c)) return false;
    let seen = false;
    // judged on the whole table, so a where that keeps no rows still has the column (summed to 0)
    const read = table.data.column(c);
    for (let i = 0; i < table.data.length; i++) {
      const v = read(i);
      if (v === null || v === undefined) continue;
      if (typeof v !== "number") return false;
      seen = true;
    }
    return seen;
  });
  let rowsColumn = "_rows";
  for (let k = 2; table.columns.includes(rowsColumn); k++) rowsColumn = `_rows_${k}`;
  // each row's group: a key's number in the order keys are first seen (one key column: the value is its own key)
  const n = table.data.length;
  const groupOf = new Int32Array(n).fill(-1);
  // keys read as they are needed (no array of every key: most rows' keys are dropped once counted)
  const keyRead = keys.map((c) => table.data.column(c));
  const firstRow: number[] = [];
  const prim = new Map<unknown, number>(), other = new KeyMap<number>();
  let ng = 0, inRows = 0, nullKeys = 0;
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    inRows++;
    let g: number | undefined;
    if (keyRead.length === 1) {
      const v = keyRead[0](i);
      if (v === null || v === undefined) { nullKeys++; continue; }
      if (isPrim(v)) { g = prim.get(v); if (g === undefined) { g = ng++; prim.set(v, g); firstRow.push(i); } }
      else { g = other.get([v]); if (g === undefined) { g = ng++; other.set([v], g); firstRow.push(i); } }
    } else {
      const kv = keyRead.map((f) => f(i));
      if (kv.some((v) => v === null || v === undefined)) { nullKeys++; continue; }
      g = other.get(kv);
      if (g === undefined) { g = ng++; other.set(kv, g); firstRow.push(i); }
    }
    groupOf[i] = g;
  }
  // the sums, exactly, a column at a time
  const count = new Float64Array(ng);
  for (let i = 0; i < n; i++) if (groupOf[i] >= 0) count[groupOf[i]]++;
  const sums = numeric.map((c) => {
    const read = table.data.column(c), acc = new ExactSums(ng), seen = new Uint8Array(ng);
    for (let i = 0; i < n; i++) {
      const g = groupOf[i];
      if (g < 0) continue;
      const v = read(i);
      if (typeof v === "number" && acc.add(g, v)) seen[g] = 1;
    }
    return { acc, seen };
  });
  // the source rows of each total, grouped: a counting sort of the row numbers by group
  const srcStart = new Int32Array(ng + 1);
  for (let i = 0; i < n; i++) if (groupOf[i] >= 0) srcStart[groupOf[i] + 1]++;
  for (let g = 0; g < ng; g++) srcStart[g + 1] += srcStart[g];
  const fill = srcStart.slice(0, ng);
  const srcRows = new Int32Array(srcStart[ng]);
  for (let i = 0; i < n; i++) if (groupOf[i] >= 0) srcRows[fill[groupOf[i]]++] = i;
  // one row per key, in the order the keys were first seen
  const columns = [...keys, ...numeric, rowsColumn];
  const b = new ColumnTableBuilder({ columns, fileColumn: table.fileColumn, lineColumn: table.lineColumn, provenance: false });
  const row: Record<string, unknown> = {};
  for (let g = 0; g < ng; g++) {
    const r = firstRow[g];
    keys.forEach((c, q) => { row[c] = keyRead[q](r); });
    numeric.forEach((c, q) => { row[c] = sums[q].seen[g] ? sums[q].acc.value(g) : 0; });
    row[rowsColumn] = count[g];
    b.addRow(row);
  }
  return {
    ...table, data: b.finish(), columns,
    totals: { keys, sums: numeric, rowsColumn, inRows, nullKeys, ...(where ? { where } : {}), srcRows, srcStart, from: table },
  };
}

// ------------------------------------------------------------------ describe

/** Pairs of columns in different tables that look like join keys: names that fit and values that overlap. */
export function likelyKeys(tables: JoinTable[], limit = 6): { left: string; right: string; matching: string }[] {
  const out: { left: string; right: string; matching: string; share: number }[] = [];
  const distinct = (t: JoinTable, c: string) => {
    const s = new Set<string>();
    const read = t.data.column(c);
    for (let r = 0; r < t.data.length; r++) { const v = read(r); if (v !== null && v !== undefined) s.add(keyPart(v)); if (s.size > 200_000) break; }
    return s;
  };
  const cache = new Map<string, Set<string>>();
  const get = (t: JoinTable, c: string) => { const k = `${t.name}\0${c}`; if (!cache.has(k)) cache.set(k, distinct(t, c)); return cache.get(k)!; };
  const decimals = (t: JoinTable, c: string) => {
    let seen = 0;
    const read = t.data.column(c);
    for (let r = 0; r < t.data.length; r++) {
      const v = read(r);
      if (v === null || v === undefined) continue;
      if (typeof v === "number" && !Number.isInteger(v)) return true;
      if (++seen >= 1000) break;
    }
    return false;
  };
  const stem = (n: string) => n.toLowerCase().replace(/(?:ies)$/, "y").replace(/s$/, "");
  for (let a = 0; a < tables.length; a++) for (let b = 0; b < tables.length; b++) {
    if (a === b) continue;
    const A = tables[a], B = tables[b];
    for (const ca of A.columns) {
      if (ca === A.fileColumn || ca === A.lineColumn) continue;
      for (const cb of B.columns) {
        if (cb === B.fileColumn || cb === B.lineColumn) continue;
        const sameName = ca === cb && a < b;
        const fk = cb.toLowerCase() === "id" && [`${stem(B.name)}_id`, `${stem(B.name)}id`].includes(ca.toLowerCase());
        if (!sameName && !fk) continue;
        // a column of decimals is a measure, not a key: invoices.amount = payments.amount matched only because
        // amounts coincide (round 22's pilot, 2026-12-31)
        if (sameName && (decimals(A, ca) || decimals(B, cb))) continue;
        const va = get(A, ca), vb = get(B, cb);
        if (!va.size) continue;
        let hit = 0;
        for (const v of va) if (vb.has(v)) hit++;
        if (!hit) continue;
        out.push({ left: `${A.name}.${ca}`, right: `${B.name}.${cb}`, matching: `${hit} of ${va.size} distinct ${A.name}.${ca} values are in ${B.name}.${cb}`, share: hit / va.size + (fk ? 1 : 0) });
      }
    }
  }
  return out.sort((x, y) => y.share - x.share).slice(0, limit).map(({ share: _s, ...k }) => k);
}
