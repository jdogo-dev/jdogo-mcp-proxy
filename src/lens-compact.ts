// What the lens server sends a model, made shorter to read (round 21, 2026-12-28): Gemini spent about twice shell's
// thinking tokens, most of it before writing a query in a grammar it does not know and before reading a dense answer.
// Applied by the server only: Lens.call (tests, the replay, other callers) still returns the full answer.
//  - answers: no handle or version (the model has them), plain UTC buckets as one time_zone, and a tie told once
//    (groups with every score, tied, tied_at_cutoff) instead of three times;
//  - lens_open cards: example queries in the grammar, built from the file's own columns and sample row.

const TIE_REPEATS = ["leaders", "tied_at_position", "cutoff_score", "tied_at_cutoff_count"];

/** One answer object, shorter; nothing a model needs to read the answer is dropped. */
export function compactAnswerObject(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const buckets = Array.isArray(o.time_buckets) ? (o.time_buckets as Record<string, unknown>[]) : null;
  const plainUtc = buckets && buckets.every((b) => b.zone === "UTC" && Object.keys(b).every((k) => ["bucket", "zone", "rows"].includes(k)));
  const groupsHaveScores = Array.isArray(o.groups) && (o.groups as unknown[]).every((g) => g !== null && typeof g === "object" && "score" in (g as object));
  // two group columns with every group listed: a table, one row per value of the first column (round 21: Haiku read
  // a service's week out of 30 groups in value order, or asked for it service by service)
  const cols = Array.isArray(o.group_columns) ? (o.group_columns as string[]) : null;
  const gs = Array.isArray(o.groups) ? (o.groups as Record<string, unknown>[]) : null;
  let table: Record<string, Record<string, unknown>> | null = null;
  if (cols && cols.length === 2 && gs && gs.length === o.total_groups && gs.every((g) => g.group && typeof g.group === "object" && "value" in g)) {
    table = {};
    const keys = [...gs].sort((a, b) => {
      const [x, y] = [a.group as Record<string, unknown>, b.group as Record<string, unknown>];
      return String(x[cols[0]]).localeCompare(String(y[cols[0]])) || String(x[cols[1]]).localeCompare(String(y[cols[1]]));
    });
    for (const g of keys) {
      const k = g.group as Record<string, unknown>;
      (table[String(k[cols[0]])] ??= {})[String(k[cols[1]])] = g.value;
    }
  }
  for (const [k, v] of Object.entries(o)) {
    if (k === "handle" || k === "version") continue;
    if (k === "groups" && table) { out[`table_by_${cols![0]}`] = table; continue; }
    if (k === "time_buckets" && plainUtc) { out.time_zone = "UTC"; continue; }
    if (TIE_REPEATS.includes(k) && groupsHaveScores) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The answer in one plain line, for an answer that passed, is complete and has no tie (round 21: Gemini thought more
 * than shell before its final answer, reading the JSON). It repeats only what the JSON says; anything else gets none.
 */
export function answerLine(o: Record<string, unknown>): string | null {
  if (o.verified !== "passed" || o.complete === false || o.tied || o.listing) return null;
  const show = (v: unknown): string | null => {
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") return String(v);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const parts = Object.values(v as Record<string, unknown>).map(show);
      return parts.every((p) => p !== null) ? parts.join(" / ") : null;
    }
    return null;
  };
  if (Array.isArray(o.values) && !("value" in o)) {
    const parts = (o.values as Record<string, unknown>[]).map((p) => (p && typeof p.aggregate === "string" && p.verified === "passed" && show(p.value) !== null ? `${p.aggregate} = ${show(p.value)}` : null));
    return parts.length && parts.every((p) => p !== null) ? `Answer: ${parts.join("; ")} (exact, checked)` : null;
  }
  if (Array.isArray(o.value)) {
    if (!Array.isArray(o.groups)) return null;
    const groups = o.groups as Record<string, unknown>[];
    const parts = (o.value as unknown[]).map((v) => {
      const g = groups.find((x) => JSON.stringify(x.group) === JSON.stringify(v));
      const name = show(v), val = g ? show(g.value ?? g.score) : null;
      return name !== null && val !== null ? `${name} (${val})` : null;
    });
    return parts.length && parts.every((p) => p !== null) ? `Answer: ${parts.join(", ")} (exact, checked)` : null;
  }
  const v = show(o.value);
  return v === null || (o.value !== null && typeof o.value === "object") ? null : `Answer: ${v} (exact, checked)`;
}

/** A jdogo_ctx answer (JSON) or a lens_open card followed by `Query: ...` and its answer, with the answer compacted. */
export function compactAnswerText(text: string): string {
  const at = text.startsWith("{") ? 0 : text.lastIndexOf("\n{");
  if (at < 0) return text;
  const start = at === 0 ? 0 : at + 1;
  const end = text.indexOf("\n", start);
  const json = end < 0 ? text.slice(start) : text.slice(start, end);
  let o: unknown;
  try { o = JSON.parse(json); } catch { return text; }
  if (!o || typeof o !== "object" || Array.isArray(o) || !("expr" in (o as object))) return text;
  const line = answerLine(o as Record<string, unknown>);
  return text.slice(0, start) + (line ? `${line}\n` : "") + JSON.stringify(compactAnswerObject(o as Record<string, unknown>)) + (end < 0 ? "" : text.slice(end));
}

const ID_LIKE = /(?:^|_)(?:id|uuid|key|guid)$|id$/i;
const TIME_LIKE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?/;

/** Example queries for a card, from its `Schema:` and `Sample(...)` lines; null when the card has neither. */
export function cardExamples(card: string): string | null {
  const schema = /^Schema: (.+)$/m.exec(card);
  const sample = /^Sample\([^)]*\): @(.+)\n(.+)$/m.exec(card);
  if (!schema) return null;
  const cols = schema[1].split(",").map((c) => { const i = c.lastIndexOf(":"); return { name: c.slice(0, i), type: c.slice(i + 1) }; });
  const values = new Map<string, string>();
  if (sample && !/"/.test(sample[2])) {
    const names = sample[1].split(","), vals = sample[2].split(",");
    if (names.length === vals.length) names.forEach((n, i) => values.set(n, vals[i]));
  }
  const plain = (n: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !n.startsWith("_");
  const nums = cols.filter((c) => c.type === "num" && plain(c.name) && !ID_LIKE.test(c.name));
  const time = cols.find((c) => c.type === "str" && plain(c.name) && TIME_LIKE.test(values.get(c.name) ?? ""));
  const cat = cols.find((c) => c.type === "str" && plain(c.name) && c !== time && !ID_LIKE.test(c.name));
  const ex: string[] = [];
  if (nums[0]) ex.push(values.has(nums[0].name) && /^-?\d+(?:\.\d+)?$/.test(values.get(nums[0].name)!) ? `count where ${nums[0].name} >= ${values.get(nums[0].name)}` : `count where ${nums[0].name} > 0`);
  if (cat) ex.push(`top 5 group by ${cat.name} with count`);
  if (time) ex.push(`top 3 group by day(${time.name}) with count`);
  const avgCol = nums[1] ?? nums[0];
  if (avgCol && cat && values.has(cat.name) && /^[^"\\]{1,40}$/.test(values.get(cat.name)!)) ex.push(`avg(${avgCol.name}) where ${cat.name} = "${values.get(cat.name)}"`);
  if (cat && time) ex.push(`top 3 group by ${cat.name}, hour(${time.name}) with count`);
  return ex.length >= 2 ? `Queries look like: ${ex.join(" | ")}` : null;
}

/**
 * A card whose query is answered (round 21: the card was over half of what Gemini read before its final answer): the
 * handle, schema and how to ask more stay; the sample row, the per-file list and the notes go (jdogo_ctx has them).
 * An answer that did not pass or is not complete keeps the whole card.
 */
export function answeredCard(text: string): string {
  const q = text.indexOf("\nQuery: ");
  const answer = text.slice(q + 1);
  const json = /\n(\{.*\})\s*$/s.exec(answer);
  if (!json) return text;
  let o: Record<string, unknown>;
  try { o = JSON.parse(json[1]); } catch { return text; }
  if (o.verified !== "passed" || o.complete === false) return text;
  // only the known lines go, so a note about the data (ragged rows, long numbers, skipped files) always stays
  const lines = text.slice(0, q).split("\n");
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^Sample\(\d+\/\d+\): @/.test(l)) { i++; continue; } // the sample's header and its row
    if (/^Queries look like: /.test(l) || /^Files \(\d+\): /.test(l) || /^Each row has _file /.test(l)) continue;
    keep.push(l);
  }
  return `${keep.join("\n").replace(/\n+$/, "")}\n\n${answer}`;
}

/** Card and error lines that point to jdogo_ctx, pointed to lens_open's handle instead (when it is the only tool). */
export function toLensOpen(text: string): string {
  return text
    .replace(/^Use `jdogo_ctx` \(handle="(ctx_[0-9a-f]{16})", op=[^)]*\)\.$/m, 'More queries: lens_open with {"handle": "$1", "query": "..."}.')
    .replace(/retry with jdogo_ctx on (ctx_[0-9a-f]{16})\./, 'retry with lens_open {"handle": "$1", "query": "..."}.');
}

/** MCP content for a result: an answer that is JSON stays JSON in the first block (clients parse it), its line second. */
export function toContent(text: string): { type: "text"; text: string }[] {
  const split = /^(Answer: [^\n]*)\n(\{[\s\S]*\})$/.exec(text);
  return split ? [{ type: "text", text: split[2] }, { type: "text", text: split[1] }] : [{ type: "text", text }];
}

/** The text the server sends for one tool result. */
export function compactForModel(tool: string, text: string, isError: boolean | undefined, oneTool = false): string {
  const point = (t: string) => (oneTool ? toLensOpen(t) : t);
  if (isError) return point(text);
  if (tool === "jdogo_ctx" || (tool === "lens_open" && text.startsWith("{"))) return compactAnswerText(text);
  if (tool !== "lens_open") return text;
  if (text.includes("\nQuery: ")) return point(answeredCard(compactAnswerText(text)));
  let out = point(text);
  const ex = cardExamples(out);
  if (ex) {
    const use = /^(?:Use `jdogo_ctx`|More queries: lens_open).*$/m.exec(out);
    out = use ? out.slice(0, use.index + use[0].length) + "\n" + ex + out.slice(use.index + use[0].length) : out;
  }
  return out;
}
