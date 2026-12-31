// Two more spellings models wrote in round 21 (2026-12-28) that the grammar has no form for:
//  - several aggregates in one query, `min(ts), max(ts) [where ...]`: each runs as its own query (its own check), and
//    the answer lists every value;
//  - `order by ...` at the end: a ranked group by is already in value order, so `order by count desc` (or the
//    aggregate, or `value`) changes nothing and `asc` turns top into bottom; any other order by is dropped, and the
//    answer says so in `ignored`, so a model never believes an order was applied that was not.
// Text in quotes is never read as either.

export interface QueryResult { text: string; isError?: boolean; verified?: boolean }

const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
const AGG_PART = /^(?:count|count\s+distinct\s*\(\s*[A-Za-z_][A-Za-z0-9_.]*\s*\)|(?:sum|avg|min|max|median)\s*\(\s*[A-Za-z_][A-Za-z0-9_.]*\s*\))$/i;
const MAX_PARTS = 8;

/** The expression with every quoted text blanked to the same length, so positions still line up. */
function blankQuotes(expr: string): string {
  return expr.replace(QUOTED, (q) => q[0] + " ".repeat(q.length - 2) + q[0]);
}

/** `order by X [asc|desc]` at the end: the query without it, and what was asked. Null when there is none. */
export function splitOrderBy(expr: string): { expr: string; by: string; dir: "asc" | "desc" | null } | null {
  const m = /\s+order\s+by\s+([^\s,]+(?:\s*\([^)]*\))?)(?:\s+(asc|desc))?\s*$/i.exec(blankQuotes(expr));
  if (!m) return null;
  return { expr: expr.slice(0, m.index).trim(), by: expr.slice(m.index, m.index + m[0].length).replace(/^\s*order\s+by\s+/i, "").replace(/\s+(asc|desc)\s*$/i, "").trim(), dir: m[2] ? (m[2].toLowerCase() as "asc" | "desc") : null };
}

/**
 * `min(ts), max(ts) where ...` as one query per aggregate, each with the same rest: the where, a trailing group by,
 * and on a handle of several tables the from clause (`sum(invoices.amount), sum(payments.amount) from invoices join
 * ...`, round 22's pilot). Null when it is not that.
 */
export function splitAggregates(expr: string): string[] | null {
  const blank = blankQuotes(expr);
  const w = /\s+(?:where|from|group\s+by)\s+/i.exec(blank);
  const head = w ? expr.slice(0, w.index) : expr;
  const where = w ? expr.slice(w.index).trim() : "";
  const parts: string[] = [];
  let depth = 0, start = 0;
  const hb = w ? blank.slice(0, w.index) : blank;
  for (let i = 0; i < hb.length; i++) {
    if (hb[i] === "(") depth++;
    else if (hb[i] === ")") depth--;
    else if (hb[i] === "," && depth === 0) { parts.push(head.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(head.slice(start).trim());
  if (parts.length < 2 || parts.length > MAX_PARTS || !parts.every((p) => AGG_PART.test(p))) return null;
  return parts.map((p) => (where ? `${p} ${where}` : p));
}

/** The aggregate of one part, without the rest it was given. */
const aggOf = (part: string) => part.replace(/\s+(?:where|from|group\s+by)\s+[\s\S]*$/i, "");

const isRankedValueOrder = (by: string, expr: string) => {
  const b = by.replace(/\s+/g, "").toLowerCase();
  if (b === "count" || b === "value" || b === "count(*)") return true;
  const agg = /\bwith\s+(count\s+distinct\s*\([^)]*\)|(?:sum|avg|min|max|median)\s*\([^)]*\)|count)/i.exec(expr);
  return !!agg && agg[1].replace(/\s+/g, "").toLowerCase() === b;
};

/**
 * Runs a query that uses one of these spellings; null when it uses neither (the caller runs it as it is).
 * `run` answers one query in the grammar, in memory or from disk.
 */
export function runSpelled(args: Record<string, unknown>, run: (args: Record<string, unknown>) => QueryResult): QueryResult | null {
  const asked = typeof args.expr === "string" ? args.expr.trim() : "";
  if (!asked) return null;
  let expr = asked;
  let ignored: string | undefined;
  const ob = splitOrderBy(expr);
  if (ob) {
    expr = ob.expr;
    const ranked = /^(?:rank|top|bottom)\b/i.test(expr) && /\bgroup\s+by\b/i.test(expr);
    if (ranked && isRankedValueOrder(ob.by, expr)) {
      if (ob.dir === "asc") {
        if (/^top\b/i.test(expr)) expr = expr.replace(/^top\b/i, "bottom");
        else if (/^bottom\b/i.test(expr)) expr = expr.replace(/^bottom\b/i, "top");
        else ignored = `order by ${ob.by} asc: rank lists groups from the highest value; use bottom N for the lowest`;
      } else if (/^bottom\b/i.test(expr) && ob.dir === "desc") {
        expr = expr.replace(/^bottom\b/i, "top");
      }
    } else {
      ignored = /\bgroup\s+by\b/i.test(expr)
        ? `order by ${ob.by}${ob.dir ? ` ${ob.dir}` : ""}: groups are listed by their value, highest first`
        : `order by ${ob.by}${ob.dir ? ` ${ob.dir}` : ""}: the answer is one value, so there is nothing to order`;
    }
  }
  const parts = splitAggregates(expr);
  const between = !parts && aggregateArithmetic(expr);
  if (between) return { isError: true, text: between };
  if (!parts && !ob) return null;
  if (!parts) return note(run({ ...args, expr }), asked, ignored);
  const answers: Record<string, unknown>[] = [];
  for (const p of parts) {
    const r = run({ ...args, expr: p });
    if (r.isError) return { ...r, text: `${r.text} (in ${JSON.stringify(p)}, one of the aggregates of ${JSON.stringify(asked)})` };
    let o: Record<string, unknown>;
    try { o = JSON.parse(r.text); } catch { return { ...r, text: `${r.text} (in ${JSON.stringify(p)})` }; }
    answers.push(o);
  }
  const first = answers[0];
  // on a handle of several tables every part runs over the same join: its block once, the one with a fan-out note if any
  const join = (answers.find((o) => o.join && JSON.stringify(o.join).includes('"fan_out"')) ?? first).join;
  const verdicts = answers.map((o) => o.verified);
  const allPassed = verdicts.every((v) => typeof v === "string" && v.startsWith("passed"));
  const incomplete = answers.some((o) => o.complete === false);
  const out: Record<string, unknown> = {
    handle: first.handle, version: first.version, expr: asked,
    values: answers.map((o, i) => ({
      aggregate: aggOf(parts[i]), value: o.value,
      ...(o.matched_rows !== undefined ? { matched_rows: o.matched_rows } : {}),
      ...(Array.isArray(o.groups) ? { groups: o.groups, total_groups: o.total_groups } : {}), verified: o.verified,
      ...(o.complete === false ? { complete: false, incomplete: o.incomplete } : {}),
    })),
    total_rows: first.total_rows,
    ...(incomplete ? { complete: false } : { complete: true }),
    verified: allPassed ? "passed" : `not all checked: ${verdicts.map((v, i) => `${aggOf(parts[i])}: ${v}`).join("; ")}`,
    ...(ignored ? { ignored } : {}),
    ...(join ? { join } : {}),
  };
  return { text: JSON.stringify(out), verified: allPassed && !incomplete };
}

const AGG_CALL = String.raw`(?:sum|avg|min|max|median|count(?:\s+distinct)?)\s*\([^()]*\)`;
const BETWEEN = new RegExp(String.raw`^\s*${AGG_CALL}\s*[-+*/]\s*${AGG_CALL}`, "i");

/**
 * `sum(a) - sum(b) ...` (round 22's pilot): arithmetic between aggregates has no form in the grammar. Instead of the
 * parser's "Unexpected character", the error says what to write. Null when the query is not that.
 */
function aggregateArithmetic(expr: string): string | null {
  const blank = blankQuotes(expr);
  if (!BETWEEN.test(blank)) return null;
  const join = /\bjoin\b/i.test(blank);
  return `jdogo_query: arithmetic between aggregates (${JSON.stringify(expr.slice(0, BETWEEN.exec(blank)![0].length).trim())}) has no form. ` +
    `Ask for both in one query and do the arithmetic yourself ("sum(a), sum(b) ..."), or put it inside one aggregate ("sum(a - b) ...")` +
    (join ? `. For balances over a join (invoices minus their payments), sum the many side per key first: 'sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id', with 'top N group by invoices.customer_id with ...' per customer` : "") + ".";
}

function note(r: QueryResult, asked: string, ignored: string | undefined): QueryResult {
  let o: Record<string, unknown>;
  try { o = JSON.parse(r.text); } catch {
    return ignored && !r.isError ? { ...r, text: `${r.text}\n(ignored: ${ignored})` } : r;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    out[k] = k === "expr" ? asked : v;
    if (k === "expr" && ignored) out.ignored = ignored;
  }
  if (ignored && !("ignored" in out)) out.ignored = ignored;
  return { ...r, text: JSON.stringify(out) };
}
