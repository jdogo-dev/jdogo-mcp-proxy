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
  for (const [k, v] of Object.entries(o)) {
    if (k === "handle" || k === "version") continue;
    if (k === "time_buckets" && plainUtc) { out.time_zone = "UTC"; continue; }
    if (TIE_REPEATS.includes(k) && groupsHaveScores) continue;
    out[k] = v;
  }
  return out;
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
  return text.slice(0, start) + JSON.stringify(compactAnswerObject(o as Record<string, unknown>)) + (end < 0 ? "" : text.slice(end));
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

/** The text the server sends for one tool result. */
export function compactForModel(tool: string, text: string, isError: boolean | undefined): string {
  if (isError) return text;
  if (tool === "jdogo_ctx") return compactAnswerText(text);
  if (tool !== "lens_open") return text;
  if (text.includes("\nQuery: ")) return answeredCard(compactAnswerText(text));
  let out = text;
  const ex = cardExamples(out);
  if (ex) {
    const use = /^Use `jdogo_ctx`.*$/m.exec(out);
    out = use ? out.slice(0, use.index + use[0].length) + "\n" + ex + out.slice(use.index + use[0].length) : out;
  }
  return out;
}
