// Freshness of handle answers (experimental, off unless --freshness-info or --refresh-tools is given).
//
// The long-session benchmark found that agents query a handle they already hold as if it were live data: 18 of 28
// stale Haiku answers came from querying a handle without calling the source tool again. A handle is a retained
// snapshot. These helpers make every jdogo_ctx answer say which snapshot it used, when the source returned it, and
// that it is not live. Freshness is "unverified" unless the proxy itself called the source again for this answer.

import type { ContextEntry, VirtualToolResult } from "./context";

export type FreshnessStatus = "unverified" | "historical" | "refreshed" | "refresh_failed";

export interface FreshnessBlock {
  status: FreshnessStatus;
  source: string;
  version: number;
  latest_version: number;
  observed_at: string;
  age_seconds: number;
  refreshable: boolean;
  note: string;
}

/** When the source last returned this version's data: an UNCHANGED reply confirms it again. */
export function observedAt(entry: ContextEntry, version: number): number | undefined {
  const snap = entry.versions.get(version);
  return snap ? snap.confirmedAt ?? snap.createdAt : undefined;
}

export function freshnessBlock(
  entry: ContextEntry,
  version: number,
  status: FreshnessStatus,
  now: number,
  refreshable: boolean,
  reason?: string,
  policy = false,
): FreshnessBlock | undefined {
  const at = observedAt(entry, version);
  if (at === undefined) return undefined;
  const tool = entry.tool || "the source tool";
  const again = `call ${tool} again for current values${refreshable ? ', or pass freshness="latest"' : ""}`;
  let note: string;
  if (status === "refreshed") note = `${tool} was called again for this answer.`;
  else if (status === "historical") note = policy
    ? `Historical version v${version}, NOT current: the latest retained is v${entry.version}. Omit version for current data.`
    : `Historical version v${version} (latest retained: v${entry.version}); not live: ${again}.`;
  else if (status === "refresh_failed") note = `Refresh failed${reason ? ` (${reason})` : ""}; answered from the retained snapshot, not live: ${again}.`;
  else note = `Retained snapshot, not live data${reason ? ` (${reason})` : ""}: ${again}.`;
  return {
    status,
    source: tool,
    version,
    latest_version: entry.version,
    observed_at: new Date(at).toISOString(),
    age_seconds: Math.max(0, Math.round((now - at) / 1000)),
    refreshable,
    note,
  };
}

/**
 * Adds the block to an answer: a "freshness" field for JSON answers, a first line for text answers (slice, lookup,
 * diff, snapshot), so the rows that follow are unchanged.
 */
export function withFreshness(res: VirtualToolResult, block: FreshnessBlock | undefined, extra: Record<string, unknown> = {}): VirtualToolResult {
  if (!block || res.isError) return res;
  const t = res.text.trimStart();
  if (t.startsWith("{")) {
    try {
      const obj = JSON.parse(res.text) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return { ...res, text: JSON.stringify({ ...obj, ...extra, freshness: block }) };
    } catch { /* not one JSON object: a text answer */ }
  }
  const line = `Freshness: ${block.status}, v${block.version} of ${block.source} observed ${block.observed_at} (${block.age_seconds} s ago). ${block.note}`
    + (Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : "");
  return { ...res, text: `${line}\n${res.text}` };
}

/** The handle card's extra line: the card is what the agent remembers, so it says up front that it is a snapshot. */
export function cardFreshnessLine(entry: ContextEntry, refreshable: boolean): string {
  const at = observedAt(entry, entry.version);
  const when = at === undefined ? "" : ` taken ${new Date(at).toISOString()}`;
  return `Snapshot${when} (v${entry.version}): retained data, not live. Call ${entry.tool || "the tool"} again for current values`
    + (refreshable ? `, or pass freshness="latest" to jdogo_ctx.` : ".");
}
