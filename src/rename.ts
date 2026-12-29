// Telling an answer over generated columns (time buckets, group keys) in the query's own words, without ever
// touching the data: generated names are renamed only where they are structure, never inside values.
//
//  - an object key equal to a generated name is a column name (group tuples, hints): renamed exactly;
//  - an entry of `group_columns` is a column name: renamed exactly;
//  - message fields (verified, incomplete_reason, error text) name columns in prose: whole names only, longest
//    first, and never inside quoted text (a query's literal "__hour_ts" stays as written);
//  - everything else -- group values, labels, row values, hints' values -- is data and is left exactly as it was.
// Generated names never equal a column the rows have (they are chosen to avoid them), so an exact key match is ours.

const MESSAGE_FIELDS = new Set(["verified", "incomplete_reason", "incomplete", "partial_warning", "rewritten_expr", "formula", "error", "message"]);
const COLUMN_LISTS = new Set(["group_columns", "columns"]);
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replaces whole generated names in prose, outside quoted text. `rewritten` is first put back as `asked`. */
export function renameInText(text: string, names: Map<string, string>, rewritten?: string, asked?: string): string {
  if (rewritten && asked !== undefined) text = text.split(rewritten).join(asked);
  if (!names.size) return text;
  const alt = [...names.keys()].sort((a, b) => b.length - a.length).map(escape).join("|");
  const word = new RegExp(`(?<![A-Za-z0-9_])(?:${alt})(?![A-Za-z0-9_])`, "g");
  let out = "", last = 0;
  for (const q of text.matchAll(QUOTED)) {
    out += text.slice(last, q.index).replace(word, (m) => names.get(m)!) + q[0];
    last = q.index! + q[0].length;
  }
  return out + text.slice(last).replace(word, (m) => names.get(m)!);
}

/** The payload with generated names renamed where they are structure (see above); values untouched. */
export function renameColumns(v: unknown, names: Map<string, string>, field?: string): unknown {
  if (typeof v === "string") {
    if (field && COLUMN_LISTS.has(field)) return names.get(v) ?? v;
    if (field && MESSAGE_FIELDS.has(field)) return renameInText(v, names);
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => renameColumns(x, names, field));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[names.get(k) ?? k] = renameColumns(x, names, k);
    return o;
  }
  return v;
}
