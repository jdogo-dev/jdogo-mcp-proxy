// 4.5D: time buckets in queries -- hour(ts), day(ts), month(ts), with an optional fixed offset: hour(ts, "+02:00").
//
// A query that names a bucket is run over a derived column holding each row's bucket label, so every query shape
// (count, group by one or several columns, where, count distinct) and its check work unchanged, in memory and on
// files read from disk. Rules:
//  - values are ISO 8601 text: 2026-12-23, 2026-12-23T16:05, 2026-12-23 16:05:09.123, with Z, +02:00 or +0200;
//  - a value with an offset is converted to the bucket's zone (UTC unless the call names an offset); a value without
//    one is read as UTC (the answer says how many there were);
//  - a value that is not such a time (numbers included: seconds or milliseconds cannot be told apart) has no bucket,
//    and makes the answer incomplete; a missing or null value has no bucket and is counted in the answer.
// Labels sort as text: hour "2026-12-23T16:00Z" (or "+02:00"), day "2026-12-23", month "2026-12".
// hour(ts) compared with a number (where hour(ts) = 14, hour(ts) >= 9) is the hour of the day, 0-23, in the call's
// zone: a label is never a number, so the two readings cannot meet. day() and month() compared with a number are an
// error that says what to write.

import { renameColumns, renameInText } from "./rename";

export type BucketFn = "hour" | "day" | "month" | "hour_of_day";

export interface Bucket {
  /** The call as written, for answers: hour(ts) or hour(ts, "+02:00"). */
  call: string;
  fn: BucketFn;
  /** The column holding the times. */
  source: string;
  /** The zone of the buckets, in minutes east of UTC. */
  offset: number;
  /** The derived column holding each row's label. */
  column: string;
}

/** What the values of one bucket column were like, for the answer. */
export interface BucketStats {
  rows: number;
  missing: number;
  unreadable: number;
  example?: string;
  without_zone: number;
  converted: number;
}

const NUMBER_AFTER = /^\s*(?:(?:=|!=|<>|>=|<=|<|>)\s*-?\d|(?:not\s+)?in\s*[([]\s*-?\d)/i;
const CALL = /\b(hour|day|month)\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(?:,\s*"([^"]*)"\s*)?\)/gi;
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
const TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d{1,9})?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** "+02:00", "-0530", "Z", "UTC" in minutes east of UTC; null when not an offset (at most ±18:00). */
export function parseOffset(text: string): number | null {
  if (/^(z|utc)$/i.test(text.trim())) return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(text.trim());
  if (!m || Number(m[3]) > 59) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return minutes > 18 * 60 ? null : (m[1] === "-" ? -minutes : minutes);
}

const two = (n: number) => String(n).padStart(2, "0");
const zoneText = (offset: number) => offset === 0 ? "Z" : `${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;

/**
 * The bucket calls of a query, replaced by derived columns. Null when it names none; an error when a call names a
 * column the rows do not have or an offset that is not one. Text in quotes is left alone.
 */
export function bucketQuery(expr: string, columns: Set<string>): { expr: string; buckets: Bucket[] } | { error: string } | null {
  const buckets: Bucket[] = [];
  let error: string | undefined;
  const taken = new Set(columns);
  // calls inside quoted text are text, not calls
  const quoted = [...expr.matchAll(QUOTED)].map((q) => [q.index!, q.index! + q[0].length]);
  const out = expr.replace(CALL, (whole: string, fn: string, source: string, zone: string | undefined, at: number) => {
    if (quoted.some(([a, b]) => at >= a && at < b)) return whole;
    const offset = zone === undefined ? 0 : parseOffset(zone);
    if (offset === null) { error ??= `${whole}: "${zone}" is not an offset (write "+02:00", "-05:30" or "UTC")`; return whole; }
    if (!columns.has(source)) { error ??= `${whole}: there is no column ${source}`; return whole; }
    const name = fn.toLowerCase();
    const numeric = NUMBER_AFTER.test(expr.slice(at + whole.length));
    if (numeric && name !== "hour") {
      error ??= `${whole} gives ${name === "day" ? 'dates like "2026-12-23"' : 'months like "2026-12"'}, not numbers: compare it with one in quotes, as in ${whole} = "${name === "day" ? "2026-12-23" : "2026-12"}"`;
      return whole;
    }
    const f = (numeric ? "hour_of_day" : name) as BucketFn;
    const known = buckets.find((b) => b.fn === f && b.source === source && b.offset === offset);
    if (known) return known.column;
    const short = f === "hour_of_day" ? "hod" : f;
    let column = `__${short}_${source.replace(/\W/g, "_")}${offset ? `_${offset < 0 ? "m" : "p"}${Math.abs(offset)}` : ""}`;
    for (let k = 2; taken.has(column); k++) column = `__${short}_${source.replace(/\W/g, "_")}_${k}`;
    taken.add(column);
    buckets.push({ call: zone === undefined ? `${name}(${source})` : `${name}(${source}, "${zone}")`, fn: f, source, offset, column });
    return column;
  });
  if (error) return { error };
  return buckets.length ? { expr: out, buckets } : null;
}

/** The label of a value's bucket; "missing" for null or no value, "unreadable" for anything that is not a time. */
export function bucketOf(v: unknown, b: Bucket): { label: string | number; zoned: boolean; converted: boolean } | "missing" | "unreadable" {
  if (v === null || v === undefined || v === "") return "missing";
  if (typeof v !== "string") return "unreadable";
  const m = TIME.exec(v.trim());
  if (!m) return "unreadable";
  const [y, mo, d, h = 0, mi = 0, s = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((x) => (x === undefined ? undefined : Number(x))) as number[];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 60) return "unreadable";
  const local = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(local);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return "unreadable"; // 2026-02-30
  const zone = m[7] === undefined ? null : parseOffset(m[7].length === 5 && !m[7].includes(":") ? `${m[7].slice(0, 3)}:${m[7].slice(3)}` : m[7]);
  if (m[7] !== undefined && zone === null) return "unreadable";
  const instant = local - (zone ?? 0) * 60_000;
  const t = new Date(instant + b.offset * 60_000);
  const day = `${t.getUTCFullYear()}-${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())}`;
  const label = b.fn === "hour_of_day" ? t.getUTCHours()
    : b.fn === "month" ? day.slice(0, 7) : b.fn === "day" ? day : `${day}T${two(t.getUTCHours())}:00${zoneText(b.offset)}`;
  return { label, zoned: zone !== null, converted: zone !== null && zone !== b.offset };
}

/** Adds each bucket's label to rows (new objects), counting what the values were like. */
export function addBuckets(rows: Record<string, unknown>[], buckets: Bucket[], stats: BucketStats[]): Record<string, unknown>[] {
  return rows.map((r) => {
    const o: Record<string, unknown> = { ...r };
    buckets.forEach((b, i) => {
      const s = stats[i];
      s.rows++;
      const v = valueAtPath(r, b.source);
      const got = bucketOf(v, b);
      if (got === "missing") { s.missing++; o[b.column] = null; return; }
      if (got === "unreadable") { s.unreadable++; s.example ??= JSON.stringify(v).slice(0, 60); o[b.column] = null; return; }
      if (!got.zoned) s.without_zone++;
      if (got.converted) s.converted++;
      o[b.column] = got.label;
    });
    return o;
  });
}

export const emptyStats = (buckets: Bucket[]): BucketStats[] => buckets.map(() => ({ rows: 0, missing: 0, unreadable: 0, without_zone: 0, converted: 0 }));

function valueAtPath(r: Record<string, unknown>, path: string): unknown {
  if (path in r || !path.includes(".")) return r[path];
  let cur: unknown = r;
  for (const p of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/**
 * An answer over bucket columns, told in the query's own words: the calls instead of the column names, the zone and
 * what the values were like, and `incomplete` when some values were not times (their rows have no bucket).
 */
export function withBuckets(inner: { text: string; isError?: boolean; verified?: boolean }, asked: string, buckets: Bucket[], stats: BucketStats[], rewritten?: string) {
  // generated names become the calls only where they are structure; data values are never changed (rename.ts)
  const names = new Map(buckets.map((b) => [b.column, b.call]));
  if (inner.isError) return { ...inner, text: renameInText(inner.text, names, rewritten, asked) };
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(inner.text); } catch { return { ...inner, text: renameInText(inner.text, names, rewritten, asked) }; }
  const unreadable = stats.reduce((n, s) => n + s.unreadable, 0);
  const deep = (v: unknown, k: string): unknown => renameColumns(v, names, k);
  const out: Record<string, unknown> = {};
  let verified = inner.verified;
  for (const [k, v] of Object.entries(payload)) {
    if (k === "expr") {
      out.expr = asked;
      out.time_buckets = buckets.map((b, i) => ({
        bucket: b.call, ...(b.fn === "hour_of_day" ? { compared_as: "hour of the day, 0-23" } : {}),
        zone: b.offset === 0 ? "UTC" : zoneText(b.offset), rows: stats[i].rows,
        ...(stats[i].converted ? { converted_from_other_offsets: stats[i].converted } : {}),
        ...(stats[i].without_zone ? { without_zone_read_as_utc: stats[i].without_zone } : {}),
        ...(stats[i].missing ? { missing: stats[i].missing } : {}),
        ...(stats[i].unreadable ? { not_times: stats[i].unreadable, example: stats[i].example } : {}),
      }));
      continue;
    }
    if (k === "verified" && unreadable && typeof v === "string" && v.startsWith("passed")) {
      out.verified = `incomplete: ${unreadable} value(s) of ${buckets.filter((_, i) => stats[i].unreadable).map((b) => b.source).join(", ")} are not times, so their rows have no bucket`;
      verified = false;
      continue;
    }
    out[k] = deep(v, k);
  }
  if (unreadable) out.complete = false;
  return { ...inner, verified, text: JSON.stringify(out) };
}
