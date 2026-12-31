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
import { queryRows, type VirtualToolResult } from "./context";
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
}

export interface ColumnRef { table: string; column: string }
export interface JoinStep {
  kind: "inner" | "left";
  table: string;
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
    const t = tk[j + 1];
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
    steps.push({ kind, table: t.text, on, text: expr.slice(startTok.start, tk[j - 1].end) });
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
      let keyMismatch: string | undefined;
      for (const [k, n] of leftKeys) {
        const m = rightCount.get(k) ?? 0;
        if (m && (perKey.get(k) ?? 0) !== n * m) { keyMismatch = String(shownKey(k)); break; }
      }
      const recount = expected !== outCount ? `mismatch: ${outCount} joined rows, ${expected} expected from the key counts`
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
    for (const [c, f] of map.flat.get(tab.name)!) row[f] = src ? (src[c] ?? null) : null;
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
  const order = inClause.map((n) => tables.get(n)!);
  const map = columnMap(order);
  const rw = rewriteColumns(rest, map, inClause, names);
  if ("error" in rw) return fail(rw.error);
  const joined = runJoin(tables, clause, limits);
  if ("error" in joined) return { isError: true, text: joined.error };
  const rows = joinedRows(joined, map, limits);
  if ("error" in rows) return { isError: true, text: rows.error };
  const incomplete = order.filter((t) => t.incomplete).map((t) => `${t.name}: ${t.incomplete}`).join("; ") || undefined;
  const inner = queryRows({ ...ctx, ...(incomplete ? { incomplete } : {}) }, rows, { ...args, expr: rw.expr });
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
      verified = `not checked: fan-out (${fanned.map((t) => `${rowsAppear(joined.repeated.get(t)!, t)} more than once in the join`).join("; ")}, so the sum counts them once per match; sum the other table, or aggregate this one alone)`;
    }
  }
  if (verified !== undefined) out.verified = verified;
  return { text: JSON.stringify(out), verified: verified === undefined ? inner.verified : verified.startsWith("passed") };
}

function sourcesOf(j: Joined, t: number): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  j.order.forEach((tab, q) => {
    const r = j.picks[q][t];
    out[tab.name] = r < 0 ? null : `${String(tab.rows[r][tab.fileColumn])}:${String(tab.rows[r][tab.lineColumn])}`;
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
