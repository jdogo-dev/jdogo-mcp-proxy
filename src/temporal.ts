/**
 * Experimental (temporal, --temporal): address retained snapshots by observation time and by checkpoint label.
 *
 * The proxy knows a version's data only at the moments the source returned it (its observations). It never claims
 * to know the source between observations:
 *   - as_of T (match "exact", the default) answers only if the source was observed at T (within tolerance_seconds);
 *     otherwise NOT_OBSERVED_AT, naming the nearest observations, and no data.
 *   - as_of T with match "last_before" answers from the latest observation at or before T, and says when that was
 *     and that the state at T itself was not observed.
 *   - an observation whose version was evicted is NOT_RETAINED; before the first observation is
 *     BEFORE_FIRST_OBSERVATION; a time after now is IN_THE_FUTURE. None of these substitute other data.
 * Labels are per handle, so per session; a label on an evicted version resolves to NOT_RETAINED.
 */
import type { ContextEntry } from "./context";

export type Selector =
  | { version: number }
  | { as_of: string; match?: "exact" | "last_before"; tolerance_seconds?: number }
  | { label: string };

export type Resolution =
  | { ok: true; version: number; note: Record<string, unknown> }
  | { ok: false; code: string; text: string };

const LABEL_RE = /^[\w.:-]{1,64}$/;
const TZ_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const MAX_TOLERANCE_S = 3600;

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

/** Every known observation of the handle: [time, version, retained], oldest first. */
function observationsOf(entry: ContextEntry): Array<[number, number, boolean]> {
  const out: Array<[number, number, boolean]> = [];
  for (const ev of entry.evicted ?? []) for (const t of ev.observations) out.push([t, ev.version, false]);
  for (const [v, snap] of entry.versions) for (const t of snap.observations ?? [snap.createdAt]) out.push([t, v, true]);
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

export function parseTime(s: unknown): number | undefined {
  if (typeof s !== "string" || s.length > 40 || !TZ_RE.test(s.trim())) return undefined;
  const t = Date.parse(s.trim());
  return Number.isFinite(t) ? t : undefined;
}

export function isSelector(v: unknown): v is Selector {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(code: string, text: string): Resolution {
  return { ok: false, code, text: `${code}: ${text}` };
}

/** Resolves a selector on one handle to a retained version, or says exactly why it cannot. */
export function resolveSelector(entry: ContextEntry, sel: unknown, now: number): Resolution {
  if (!isSelector(sel)) return fail("BAD_SELECTOR", 'a selector is an object: {"as_of": "<ISO time with zone>"}, {"label": "<name>"} or {"version": N}.');
  const keys = Object.keys(sel).filter((k) => ["version", "as_of", "label"].includes(k));
  if (keys.length !== 1) return fail("BAD_SELECTOR", "name exactly one of version, as_of or label.");
  const tool = entry.tool || "the source";
  if ("version" in sel) {
    const v = Number(sel.version);
    if (entry.versions.has(v)) return { ok: true, version: v, note: { selector: { version: v }, resolved: `v${v}` } };
    if ((entry.evicted ?? []).some((e) => e.version === v)) return fail("NOT_RETAINED", `v${v} of ${tool} was evicted (the store keeps the last versions only).`);
    return fail("UNKNOWN_VERSION", `${entry.handle} has no v${v}.`);
  }
  if ("label" in sel) {
    const label = String(sel.label);
    const v = entry.labels?.[label];
    if (v === undefined) return fail("UNKNOWN_LABEL", `no checkpoint "${label}" on ${entry.handle}. op=history lists the labels.`);
    if (!entry.versions.has(v)) return fail("NOT_RETAINED", `checkpoint "${label}" points at v${v} of ${tool}, which was evicted.`);
    return { ok: true, version: v, note: { selector: { label }, resolved: `v${v}` } };
  }
  const t = parseTime(sel.as_of);
  if (t === undefined) return fail("BAD_TIME", `as_of needs an ISO 8601 time with a zone, e.g. "2026-12-28T10:05:00Z" (got ${JSON.stringify(sel.as_of)}).`);
  if (t > now) return fail("IN_THE_FUTURE", `${iso(t)} is later than now (${iso(now)}).`);
  const match = sel.match ?? "exact";
  if (match !== "exact" && match !== "last_before") return fail("BAD_SELECTOR", 'match is "exact" (default) or "last_before".');
  const tol = Math.min(MAX_TOLERANCE_S, Math.max(0, Number(sel.tolerance_seconds ?? 0) || 0)) * 1000;
  const obs = observationsOf(entry);
  if (!obs.length || t < obs[0][0] - tol) {
    return fail("BEFORE_FIRST_OBSERVATION", `${tool} was first observed at ${obs.length ? iso(obs[0][0]) : "no time"}; nothing is known about ${iso(t)}.`);
  }
  if (match === "exact") {
    const hit = obs.filter(([o]) => Math.abs(o - t) <= tol).sort((a, b) => Math.abs(a[0] - t) - Math.abs(b[0] - t))[0];
    if (!hit) {
      const before = [...obs].reverse().find(([o]) => o < t);
      const after = obs.find(([o]) => o > t);
      const near = [before && `v${before[1]} at ${iso(before[0])} (before)`, after && `v${after[1]} at ${iso(after[0])} (after)`].filter(Boolean).join(", ");
      return fail("NOT_OBSERVED_AT", `${tool} was not observed at ${iso(t)}; its state then is unknown. Nearest observations: ${near}. `
        + 'Pass "match": "last_before" for the last observation before that time, labelled as such.');
    }
    if (!hit[2]) return fail("NOT_RETAINED", `the observation of ${tool} at ${iso(hit[0])} (v${hit[1]}) is no longer retained.`);
    return { ok: true, version: hit[1], note: { selector: { as_of: iso(t) }, resolved: `v${hit[1]}`, class: "exact", observed_at: iso(hit[0]) } };
  }
  const last = [...obs].reverse().find(([o]) => o <= t);
  if (!last) return fail("BEFORE_FIRST_OBSERVATION", `${tool} was first observed at ${iso(obs[0][0])}.`);
  if (!last[2]) return fail("NOT_RETAINED", `the last observation of ${tool} before ${iso(t)} (v${last[1]} at ${iso(last[0])}) is no longer retained.`);
  return {
    ok: true, version: last[1],
    note: {
      selector: { as_of: iso(t), match: "last_before" }, resolved: `v${last[1]}`, class: "last_observed_before",
      observed_at: iso(last[0]),
      ...(last[0] === t ? {} : { warning: `the state at ${iso(t)} itself was not observed; this is the last observation before it` }),
    },
  };
}

/** op=history: the handle's known observations, retained or not, with labels. Times are UTC. */
export function historyText(entry: ContextEntry, now: number): string {
  const byVersion = new Map<number, { times: number[]; retained: boolean }>();
  for (const [t, v, retained] of observationsOf(entry)) {
    const r = byVersion.get(v) ?? { times: [], retained };
    r.times.push(t);
    byVersion.set(v, r);
  }
  const labels = new Map<number, string[]>();
  for (const [l, v] of Object.entries(entry.labels ?? {})) labels.set(v, [...(labels.get(v) ?? []), l]);
  const hhmm = (ms: number) => { const s = new Date(ms).toISOString(); return s.endsWith(":00.000Z") ? s.slice(11, 16) : s.slice(11, 19); };
  const day = new Date(now).toISOString().slice(0, 10);
  const lines = [...byVersion.entries()].sort((a, b) => a[0] - b[0]).map(([v, r]) =>
    `v${v}: observed ${r.times.map(hhmm).join(", ")}`
    + (labels.has(v) ? ` label=${labels.get(v)!.join(",")}` : "")
    + (v === entry.version ? " (current)" : "")
    + (r.retained ? "" : " (evicted: no data)"));
  return `History of ${entry.handle} (${entry.tool || "source"}), times UTC on ${day}, now ${hhmm(now)}:\n${lines.join("\n")}\n`
    + "Only these observation times are known; the source between observations was not observed. "
    + 'Use at={"as_of": "<time>"} (exact observation) or add "match": "last_before"; at={"label": "<name>"} for a checkpoint.';
}

/** op=checkpoint: labels a retained version (the current one unless `at` names another). */
export function checkpoint(entry: ContextEntry, label: unknown, at: unknown, now: number): { ok: boolean; text: string } {
  if (typeof label !== "string" || !LABEL_RE.test(label)) return { ok: false, text: "BAD_LABEL: a label is 1-64 characters of letters, digits, _ . : -" };
  let v = entry.version;
  let note = "";
  if (at !== undefined) {
    const r = resolveSelector(entry, at, now);
    if (!r.ok) return { ok: false, text: r.text };
    v = r.version;
    note = ` (resolved from ${JSON.stringify(r.note.selector)})`;
  }
  const snap = entry.versions.get(v);
  if (!snap) return { ok: false, text: `NOT_RETAINED: v${v} is not retained.` };
  const labels = entry.labels ?? (entry.labels = {});
  const moved = labels[label] !== undefined && labels[label] !== v ? ` (moved from v${labels[label]})` : "";
  labels[label] = v;
  const obs = snap.observations ?? [snap.createdAt];
  return { ok: true, text: `Checkpoint "${label}" = v${v} of ${entry.tool || "source"}${note}${moved}, observed ${obs.map(iso).join(", ")}.` };
}
