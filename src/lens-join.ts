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
import { qualifyVerification, queryRows, type VirtualToolResult } from "./context";
import { matchingRows } from "./aggregate";
import { type Dec, add, cmp, decOfNumber, decToText, div, sub, toNumber } from "./decimal";
import { estimateOneRowBytes } from "./table";

export interface JoinTable {
  /** The name queries use: a key of lens_open's `paths`. */
  name: string;
  /** The path or pattern it was opened from. */
  source: string;
  /** Rows, each with its file and line in `fileColumn` and `lineColumn`. */
  rows: Record<string, unknown>[];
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
  sources: string[][];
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
  /** Bytes the joined rows may take (pairs of row numbers, then the rows the query reads). */
  maxBytes: number;
  /** Epoch milliseconds after which the join stops. */
  deadline: number;
  timeoutSeconds: number;
  cancelled?: () => boolean;
}

export const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Duplicate keys named in a join block. */
const KEY_EXAMPLES = 5;
/** Rows between checks of the deadline and the client's cancel. */
const CHECK_EVERY = 4096;
/** The hidden first column of joined rows: unique, ends in _id, so the engine's row references are joined row numbers. */
export const JOIN_ROW_ID = "_join_row_id";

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
  duplicate_keys_left: { count: number; examples: unknown[] };
  duplicate_keys_right: { count: number; examples: unknown[] };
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

/** The clause's hash joins, left to right; an error when a limit is reached. */
export function runJoin(tables: Map<string, JoinTable>, clause: JoinClause, limits: JoinLimits): Joined | { error: string } {
  const order = [tables.get(clause.from)!, ...clause.steps.map((s) => tables.get(s.table)!)];
  const pos = new Map(order.map((t, i) => [t.name, i]));
  let picks: Int32Array[] = [Int32Array.from(order[0].rows.keys())];
  let count = order[0].rows.length;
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
      const rKey = (r: Record<string, unknown>) => {
        const vs = step.on.map((p) => r[p.right.column]);
        return vs.some((v) => v === null || v === undefined) ? null : vs.map(keyPart).join("\u0001");
      };
      const lKey = (t: number) => {
        const vs: unknown[] = [];
        for (const p of step.on) {
          const row = picks[pos.get(p.left.table)!][t];
          const v = row < 0 ? null : order[pos.get(p.left.table)!].rows[row][p.left.column];
          if (v === null || v === undefined) return null;
          vs.push(v);
        }
        return vs.map(keyPart).join("\u0001");
      };
      const shownKey = (k: string) => {
        const parts = k.split("\u0001").map((p) => { const c = p.indexOf(":"); const ty = p.slice(0, c), v = p.slice(c + 1); return ty === "number" ? Number(v) : ty === "boolean" ? v === "true" : v; });
        return parts.length === 1 ? parts[0] : parts;
      };
      // build: the new table's rows by key
      const build = new Map<string, number[]>();
      let nullRight = 0;
      const rTypes = step.on.map(() => new Set<string>()), lTypes = step.on.map(() => new Set<string>());
      for (let r = 0; r < right.rows.length; r++) {
        check(`hashing ${right.name}`);
        const row = right.rows[r];
        step.on.forEach((p, i) => { const k = kindOf(row[p.right.column]); if (k) rTypes[i].add(k); });
        const k = rKey(row);
        if (k === null) { nullRight++; continue; }
        const list = build.get(k);
        if (list) list.push(r); else build.set(k, [r]);
      }
      // probe: the rows joined so far, in order
      const out: number[][] = order.slice(0, s + 2).map(() => []);
      const usedRight = new Uint8Array(right.rows.length);
      const leftKeys = new Map<string, number>();
      let matchedLeft = 0, unmatchedLeft = 0, nullLeft = 0, outCount = 0;
      const tupleBytes = 4 * (s + 2) + 16;
      for (let t = 0; t < count; t++) {
        check(`joining ${right.name}`);
        step.on.forEach((p, i) => {
          const row = picks[pos.get(p.left.table)!][t];
          const k = row < 0 ? null : kindOf(order[pos.get(p.left.table)!].rows[row][p.left.column]);
          if (k) lTypes[i].add(k);
        });
        const k = lKey(t);
        const matches = k === null ? undefined : build.get(k);
        if (k === null) nullLeft++;
        else leftKeys.set(k, (leftKeys.get(k) ?? 0) + 1);
        const emit = (r: number) => {
          check(`joining ${right.name}`); // per joined row: one key can match many rows
          for (let q = 0; q <= s; q++) out[q].push(picks[q][t]);
          out[s + 1].push(r);
          outCount++;
          if (outCount * tupleBytes > limits.maxBytes) {
            throw new JoinStop(`The join of ${leftNames.join(", ")} with ${right.name} gives more than ${Math.floor(limits.maxBytes / tupleBytes)} rows, more than half of --max-memory-mb holds. Filter the tables first (where), join on more keys, or raise --max-memory-mb.`);
          }
        };
        if (matches) { matchedLeft++; for (const r of matches) { usedRight[r] = 1; emit(r); } }
        else { unmatchedLeft++; if (step.kind === "left") emit(-1); }
      }
      // the recount: rows per key from a second pass over the inputs, not from the hash table
      const rightCount = new Map<string, number>();
      for (const row of right.rows) { const k = rKey(row); if (k !== null) rightCount.set(k, (rightCount.get(k) ?? 0) + 1); }
      let expected = step.kind === "left" ? nullLeft : 0;
      for (const [k, n] of leftKeys) { const m = rightCount.get(k) ?? 0; expected += n * (m || (step.kind === "left" ? 1 : 0)); }
      const perKey = new Map<string, number>();
      for (let t = 0; t < outCount; t++) {
        const r = out[s + 1][t];
        if (r >= 0) { const k = rKey(right.rows[r]); if (k !== null) perKey.set(k, (perKey.get(k) ?? 0) + 1); }
      }
      // every pair the join made has equal keys, compared value by value (type and value), not by the hash key
      let badPair: string | undefined;
      for (let t = 0; t < outCount && badPair === undefined; t++) {
        const r = out[s + 1][t];
        if (r < 0) continue;
        for (const p of step.on) {
          const lq = pos.get(p.left.table)!;
          const lr = out[lq][t];
          const a = lr < 0 ? null : order[lq].rows[lr][p.left.column], b = right.rows[r][p.right.column];
          if (a === null || a === undefined || typeof a !== typeof b || (typeof a === "object" ? JSON.stringify(a) !== JSON.stringify(b) : a !== b)) {
            badPair = `${p.left.table}.${p.left.column} ${JSON.stringify(a)} paired with ${p.right.table}.${p.right.column} ${JSON.stringify(b)}`;
            break;
          }
        }
      }
      let keyMismatch: string | undefined;
      for (const [k, n] of leftKeys) {
        const m = rightCount.get(k) ?? 0;
        if (m && (perKey.get(k) ?? 0) !== n * m) { keyMismatch = String(shownKey(k)); break; }
      }
      const recount = badPair !== undefined ? `mismatch: ${badPair}`
        : expected !== outCount ? `mismatch: ${outCount} joined rows, ${expected} expected from the key counts`
        : keyMismatch !== undefined ? `mismatch: key ${keyMismatch} gives a different number of rows than its counts` : "passed";
      const dupRight = [...rightCount].filter(([, n]) => n > 1);
      const dupLeft = [...leftKeys].filter(([, n]) => n > 1);
      let usedR = 0;
      for (const u of usedRight) usedR += u;
      const mixed = step.on.map((p, i) => {
        const a = [...lTypes[i]].sort().join("/"), b = [...rTypes[i]].sort().join("/");
        return a && b && a !== b ? `${p.left.table}.${p.left.column} is ${a}, ${p.right.table}.${p.right.column} is ${b}: values match only when both are the same type ("42" does not match 42)` : "";
      }).filter(Boolean);
      blocks.push({
        left: leftNames.join(" + "), right: right.name, kind: step.kind,
        on: step.on.map((p) => `${p.right.table}.${p.right.column} = ${p.left.table}.${p.left.column}`).join(" and "),
        left_rows: count, right_rows: right.rows.length,
        matched_left: matchedLeft, unmatched_left: unmatchedLeft,
        matched_right: usedR, unmatched_right: right.rows.length - usedR,
        output_rows: outCount,
        duplicate_keys_left: { count: dupLeft.length, examples: dupLeft.slice(0, KEY_EXAMPLES).map(([k]) => shownKey(k)) },
        duplicate_keys_right: { count: dupRight.length, examples: dupRight.slice(0, KEY_EXAMPLES).map(([k]) => shownKey(k)) },
        null_keys: { left: nullLeft, right: nullRight },
        ...(mixed.length ? { key_types: mixed.join("; ") } : {}),
        ...(right.totals ? { totals: { rows: right.totals.inRows, keys: right.rows.length, null_keys: right.totals.nullKeys, ...(right.totals.where ? { where: right.totals.where } : {}), summed: right.totals.sums.map((c) => `${right.name}.${c}`) } } : {}),
        recount,
      });
      picks = out.map((a) => Int32Array.from(a));
      count = outCount;
    }
  } catch (e) {
    if (e instanceof JoinStop) return { error: e.message };
    throw e;
  }
  const repeated = new Map<string, number>();
  order.forEach((t, q) => {
    const seen = new Uint32Array(t.rows.length);
    let n = 0;
    for (const r of picks[q]) if (r >= 0 && ++seen[r] === 2) n++;
    if (n) repeated.set(t.name, n);
  });
  return { order, picks, count, blocks, repeated };
}

/** The joined rows with their flat column names (JOIN_ROW_ID first), or an error when they would not fit. */
export function joinedRows(j: Joined, map: ColumnMap, limits: JoinLimits): Record<string, unknown>[] | { error: string } {
  const first = materialize(j, map, 0);
  if (first && j.count * (estimateOneRowBytes(first) + 64) > limits.maxBytes) {
    return { error: `The ${j.count} joined rows need more than half of --max-memory-mb. Filter the tables first (where), or raise --max-memory-mb.` };
  }
  const rows: Record<string, unknown>[] = new Array(j.count);
  for (let t = 0; t < j.count; t++) {
    if (t % CHECK_EVERY === 0 && t) {
      if (limits.cancelled?.()) return { error: "Cancelled by the client while building the joined rows." };
      if (Date.now() > limits.deadline) return { error: `Stopped after ${limits.timeoutSeconds} s (--query-timeout-seconds) while building the joined rows. Filter first or raise --query-timeout-seconds.` };
    }
    rows[t] = materialize(j, map, t)!;
  }
  return rows;
}

function materialize(j: Joined, map: ColumnMap, t: number): Record<string, unknown> | null {
  if (t >= j.count) return null;
  const row: Record<string, unknown> = { [JOIN_ROW_ID]: t };
  j.order.forEach((tab, q) => {
    const r = j.picks[q][t];
    // no row (a left join's unmatched side): its columns are null, as a union's missing columns are
    const src = r >= 0 ? tab.rows[r] : undefined;
    const zero = !src && tab.totals ? new Set([...tab.totals.sums, tab.totals.rowsColumn]) : undefined;
    for (const [c, f] of map.flat.get(tab.name)!) row[f] = src ? (src[c] ?? null) : zero?.has(c) ? 0 : null;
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
  if (head === "duplicates") return duplicatesStatement(ctx, tables, raw);
  let parsed = parseFrom(raw, tables);
  if (parsed && "error" in parsed) return fail(parsed.error);
  if (!parsed) {
    // no from clause: the one table the query names, if it names one
    const used = new Set<string>();
    for (const t of tokens(raw)) if (t.kind === "word" && t.text.includes(".")) { const n = t.text.slice(0, t.text.indexOf(".")); if (tables.has(n)) used.add(n); }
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
  const inClause = [clause.from, ...clause.steps.map((s) => s.table)];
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
  const rows = joinedRows(joined, map, limits);
  if ("error" in rows) return { isError: true, text: rows.error };
  const incomplete = order.filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`).join("; ") || undefined;
  // no joined rows: the engine finds columns in rows, so arithmetic inside an aggregate cannot be read; the answer over
  // no rows does not depend on it (sum 0, no groups), so the argument becomes a plain column
  const expr = rows.length ? rw.expr : rw.expr.replace(/\b(sum|avg|min|max|median)\s*\(([^()]*[-+*/][^()]*)\)/gi, "$1(__no_rows)");
  const inner = queryRows({ ...ctx, ...(incomplete ? { incomplete } : {}) }, rows, { ...args, expr });
  if (inner.isError) return { ...inner, text: renameText(inner.text, map).replace(rw.expr, rest) };
  let out: Record<string, unknown>;
  try { out = JSON.parse(inner.text); } catch { return { ...inner, text: renameText(inner.text, map) }; }
  out = tellBack(out, map, false) as Record<string, unknown>;
  out.expr = raw;
  if (Array.isArray(out.row_refs)) {
    out.row_refs = (out.row_refs as unknown[]).map((ref) => typeof ref === "number" && ref >= 0 && ref < joined.count ? sourcesOf(joined, ref) : ref);
  }
  if (joined.blocks.length) out.join = blockOut(joined);
  if (!rows.length && joined.blocks.length) {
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
      const mc = moneyCheck(joined, map, rw.expr, rows, out, tables);
      if (!mc.applicable) verified = `not checked: ${mc.why}`;
      else if (!mc.ok) verified = `mismatch: per-key money check (${mc.detail})`;
      else out.money_check = `passed: ${mc.rows} joined rows recomputed from the source rows${order.some((t) => t.totals) ? ", each total recounted from its rows" : ""}`;
    }
  }
  if (verified !== undefined) out.verified = verified;
  return { text: JSON.stringify(out), verified: verified === undefined ? inner.verified : verified.startsWith("passed") };
}

function sourcesOf(j: Joined, t: number): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  j.order.forEach((tab, q) => {
    const r = j.picks[q][t];
    if (r < 0) out[tab.name] = null;
    else if (tab.totals) { const src = tab.totals.sources[r]; out[tab.name] = src.length <= 5 ? src.join(", ") : `${src.slice(0, 5).join(", ")} and ${src.length - 5} more`; }
    else out[tab.name] = `${String(tab.rows[r][tab.fileColumn])}:${String(tab.rows[r][tab.lineColumn])}`;
  });
  return out;
}

function blockOut(j: Joined): unknown {
  const blocks = j.blocks.map((b) => {
    const fan = [b.left.split(" + ").filter((n) => j.repeated.has(n)), j.repeated.has(b.right) ? [b.right] : []].flat();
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
/** A key as text for the check: its own encoding, not the join's. */
const checkKey = (vs: unknown[]) => JSON.stringify(vs.map((v) => [typeof v, v]));

/**
 * Recomputes a sum or average over joined rows from the source rows: each operand read from its table's own row (a
 * totals(table) operand summed again from that table's rows), each row's value as an exact decimal, summed per
 * group, and compared exactly with the answer. Which rows count is the where clause, evaluated by the engine.
 */
export function moneyCheck(j: Joined, map: ColumnMap, expr: string, rows: Record<string, unknown>[], out: Record<string, unknown>, raw: Map<string, JoinTable>): Check {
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
  let mask: Uint8Array | null = null;
  if (where) { try { mask = matchingRows(rows, where); } catch { return { applicable: false, why: NOT_COVERED }; } }
  // totals recounted from the source rows, apart from collapse()
  const recounted = new Map<string, Map<string, { sums: Map<string, Dec>; n: number }>>();
  for (const tab of j.order) {
    if (!tab.totals) continue;
    const src = raw.get(tab.name)!;
    let wm: Uint8Array | null = null;
    if (tab.totals.where) { try { wm = matchingRows(src.rows, bareWhere(tab.totals.where, tab.name)); } catch { return { applicable: false, why: NOT_COVERED }; } }
    const m = new Map<string, { sums: Map<string, Dec>; n: number }>();
    src.rows.forEach((r, i) => {
      if (wm && !wm[i]) return;
      const kv = tab.totals!.keys.map((c) => r[c]);
      if (kv.some((v) => v === null || v === undefined)) return;
      const k = checkKey(kv);
      let g = m.get(k);
      if (!g) { g = { sums: new Map(), n: 0 }; m.set(k, g); }
      g.n++;
      for (const c of tab.totals!.sums) { const d = decOf(r[c]); if (d) g.sums.set(c, g.sums.has(c) ? add(g.sums.get(c)!, d) : d); }
    });
    recounted.set(tab.name, m);
  }
  const pos = new Map(j.order.map((t, q) => [t.name, q]));
  const zero = decOfNumber(0)!;
  const groups = new Map<string, { group: unknown; total: Dec; n: number }>();
  let counted = 0;
  for (let t = 0; t < j.count; t++) {
    if (mask && !mask[t]) continue;
    const group = by ? rows[t][by] : null;
    const gk = checkKey([group]);
    if (!groups.has(gk)) groups.set(gk, { group, total: zero, n: 0 });
    let v: Dec | null = zero;
    for (const term of terms) {
      let d: Dec | null;
      if (term.lit) d = term.lit;
      else {
        const shown = map.shown.get(term.col!)!;
        const tname = shown.slice(0, shown.indexOf(".")), col = shown.slice(shown.indexOf(".") + 1);
        const tab = j.order[pos.get(tname)!];
        const r = j.picks[pos.get(tname)!][t];
        if (tab.totals && (tab.totals.sums.includes(col) || col === tab.totals.rowsColumn)) {
          if (r < 0) d = zero;
          else {
            const g = recounted.get(tname)!.get(checkKey(tab.totals.keys.map((c) => tab.rows[r][c])));
            if (!g) return { applicable: true, ok: false, detail: `${tname} has a total for a key with no rows`, rows: counted };
            d = col === tab.totals.rowsColumn ? decOfNumber(g.n) : (g.sums.get(col) ?? zero);
          }
        } else {
          const x = r < 0 ? null : tab.rows[r][col];
          if (x === null || x === undefined) d = null;
          else if (typeof x === "number") d = decOfNumber(x);
          else return { applicable: false, why: `${shown} has values that are not numbers` };
        }
      }
      if (d === null) { v = null; break; }
      v = term.sign === 1 ? add(v!, d) : sub(v!, d);
    }
    if (v === null) continue;
    const g = groups.get(gk)!;
    g.total = add(g.total, v);
    g.n++;
    counted++;
  }
  const expected = (g: { total: Dec; n: number }): Dec | null => (agg === "sum" ? g.total : g.n ? div(g.total, decOfNumber(g.n)!) : null);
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
    const g = groups.get(checkKey([sg.group]));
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

// ------------------------------------------------------------------ unmatched and duplicates

const sourceOf = (t: JoinTable, r: Record<string, unknown>) => `${String(r[t.fileColumn])}:${String(r[t.lineColumn])}`;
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
    try { wm = matchingRows(A.rows, bareWhere(where, a)); } catch (e) { return fail((e as Error).message); }
  }
  const j = runJoin(tables, p.clause, limits);
  if ("error" in j) return { isError: true, text: j.error };
  const left: Record<string, unknown>[] = [];
  for (let t = 0; t < j.count; t++) {
    if (j.picks[1][t] >= 0) continue;
    const r = j.picks[0][t];
    if (wm && !wm[r]) continue;
    left.push(A.rows[r]);
  }
  // the check: B's keys as a set, A's rows tested one by one
  const step = p.clause.steps[0];
  const bKeys = new Set<string>();
  for (const r of B.rows) { const kv = step.on.map((q) => r[q.right.column]); if (!kv.some((v) => v === null || v === undefined)) bKeys.add(checkKey(kv)); }
  let recount = 0;
  A.rows.forEach((r, i) => {
    if (wm && !wm[i]) return;
    const kv = step.on.map((q) => r[q.left.column]);
    if (kv.some((v) => v === null || v === undefined) || !bKeys.has(checkKey(kv))) recount++;
  });
  const incomplete = [A, B].filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`);
  const verified = qualifyVerification(recount === left.length ? "passed" : `mismatch: ${left.length} rows found, ${recount} on a second count`, incomplete);
  const cols = A.columns.filter((c) => c !== A.fileColumn && c !== A.lineColumn);
  const outObj = {
    handle: ctx.handle, version: ctx.version, expr: raw, statement: "unmatched",
    value: left.length, rows_checked: wm ? wm.reduce((n, x) => n + x, 0) : A.rows.length,
    totals: numberTotals(A, left),
    rows: left.slice(0, LISTED).map((r) => ({ source: sourceOf(A, r), ...Object.fromEntries(cols.map((c) => [`${a}.${c}`, r[c] ?? null])) })),
    ...(left.length > LISTED ? { rows_shown: LISTED } : {}),
    complete: !incomplete.length, verified, join: blockOut(j),
  };
  return { text: JSON.stringify(outObj), verified: verified === "passed" };
}

/** `duplicates payments on id[, other] [where ...]`: key values that occur more than once, with their rows. */
function duplicatesStatement(ctx: { handle: string; version: number }, tables: Map<string, JoinTable>, raw: string): VirtualToolResult {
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
  const where = i < tk.length ? raw.slice(tk[i].end).trim() : "";
  let wm: Uint8Array | null = null;
  if (where) { try { wm = matchingRows(t.rows, bareWhere(where, t.name)); } catch (e) { return fail((e as Error).message); } }
  const groups = new Map<string, { key: unknown; rows: number[] }>();
  const encoded: string[] = [];
  let nullKeys = 0, total = 0;
  t.rows.forEach((r, n) => {
    if (wm && !wm[n]) return;
    total++;
    const kv = cols.map((c) => r[c]);
    if (kv.some((v) => v === null || v === undefined)) { nullKeys++; return; }
    const k = kv.map(keyPart).join("\u0001");
    encoded.push(checkKey(kv));
    const g = groups.get(k);
    if (g) g.rows.push(n); else groups.set(k, { key: kv.length === 1 ? kv[0] : kv, rows: [n] });
  });
  const dups = [...groups.values()].filter((g) => g.rows.length > 1).sort((x, y) => y.rows.length - x.rows.length || x.rows[0] - y.rows[0]);
  // the check: the keys sorted, runs of equal keys counted
  encoded.sort();
  let runKeys = 0, runRows = 0;
  for (let q = 0; q < encoded.length;) {
    let e = q + 1;
    while (e < encoded.length && encoded[e] === encoded[q]) e++;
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
    keys: dups.slice(0, LISTED).map((g) => ({ key: g.key, count: g.rows.length, rows: g.rows.slice(0, 10).map((n) => sourceOf(t, t.rows[n])) })),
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
    try { mask = matchingRows(table.rows, bareWhere(where, table.name)); } catch (e) {
      return { error: `totals(${table.name} where ${where}): ${(e as Error).message}` };
    }
  }
  const skip = new Set([...keys, table.fileColumn, table.lineColumn]);
  const numeric = table.columns.filter((c) => {
    if (skip.has(c)) return false;
    let seen = false;
    // judged on the whole table, so a where that keeps no rows still has the column (summed to 0)
    for (let i = 0; i < table.rows.length; i++) {
      const v = table.rows[i][c];
      if (v === null || v === undefined) continue;
      if (typeof v !== "number") return false;
      seen = true;
    }
    return seen;
  });
  let rowsColumn = "_rows";
  for (let k = 2; table.columns.includes(rowsColumn); k++) rowsColumn = `_rows_${k}`;
  const groups = new Map<string, { key: unknown[]; sums: (Dec | null)[]; n: number; src: string[] }>();
  let inRows = 0, nullKeys = 0;
  for (let i = 0; i < table.rows.length; i++) {
    if (mask && !mask[i]) continue;
    const r = table.rows[i];
    inRows++;
    const kv = keys.map((c) => r[c]);
    if (kv.some((v) => v === null || v === undefined)) { nullKeys++; continue; }
    const k = kv.map(keyPart).join("\u0001");
    let g = groups.get(k);
    if (!g) { g = { key: kv, sums: numeric.map(() => null), n: 0, src: [] }; groups.set(k, g); }
    g.n++;
    g.src.push(`${String(r[table.fileColumn])}:${String(r[table.lineColumn])}`);
    numeric.forEach((c, q) => {
      const d = decOf(r[c]);
      if (d) g!.sums[q] = g!.sums[q] ? add(g!.sums[q]!, d) : d;
    });
  }
  const rows: Record<string, unknown>[] = [];
  const sources: string[][] = [];
  for (const g of groups.values()) {
    const row: Record<string, unknown> = {};
    keys.forEach((c, q) => { row[c] = g.key[q]; });
    numeric.forEach((c, q) => { row[c] = g.sums[q] ? asValue(g.sums[q]!) : 0; });
    row[rowsColumn] = g.n;
    rows.push(row);
    sources.push(g.src);
  }
  return {
    ...table, rows, columns: [...keys, ...numeric, rowsColumn],
    totals: { keys, sums: numeric, rowsColumn, inRows, nullKeys, ...(where ? { where } : {}), sources },
  };
}

// ------------------------------------------------------------------ describe

/** Pairs of columns in different tables that look like join keys: names that fit and values that overlap. */
export function likelyKeys(tables: JoinTable[], limit = 6): { left: string; right: string; matching: string }[] {
  const out: { left: string; right: string; matching: string; share: number }[] = [];
  const distinct = (t: JoinTable, c: string) => {
    const s = new Set<string>();
    for (const r of t.rows) { const v = r[c]; if (v !== null && v !== undefined) s.add(keyPart(v)); if (s.size > 200_000) break; }
    return s;
  };
  const cache = new Map<string, Set<string>>();
  const get = (t: JoinTable, c: string) => { const k = `${t.name}\0${c}`; if (!cache.has(k)) cache.set(k, distinct(t, c)); return cache.get(k)!; };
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
