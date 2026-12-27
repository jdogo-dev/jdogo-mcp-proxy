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

// ------------------------------------------------------------------ 4.4 hardening

/**
 * Whether the proxy may call a listed tool again on its own. Annotations from a server are hints (MCP says not to
 * trust them from an untrusted server), so they can only take permission away: a tool is refreshed only when the
 * operator listed it, the server offers it, and nothing says it writes. Every tool also needs the operator's explicit
 * read-only confirmation (--refresh-read-only); a server's readOnlyHint true never replaces it.
 */
export type RefreshVerdict = "allowed" | "write_capable" | "destructive" | "needs_read_only_confirmation";

export function refreshVerdict(annotations: unknown, operatorConfirmedReadOnly: boolean): RefreshVerdict {
  const a = annotations && typeof annotations === "object" && !Array.isArray(annotations) ? annotations as Record<string, unknown> : {};
  if (a.destructiveHint === true) return "destructive";
  if (a.readOnlyHint === false) return "write_capable";
  // 4.4: a server's readOnlyHint true is not enough; every refreshable tool needs the operator's own confirmation.
  return operatorConfirmedReadOnly ? "allowed" : "needs_read_only_confirmation";
}

/** Why a verdict stops a refresh, in the words the answer and the event log use. */
export function verdictReason(tool: string, v: RefreshVerdict | undefined): string {
  switch (v) {
    case "write_capable": return `${tool} is declared as able to change data (readOnlyHint false); it is never refreshed automatically`;
    case "destructive": return `${tool} is declared destructive; it is never refreshed automatically`;
    case "needs_read_only_confirmation": return `${tool} is not confirmed read-only by the operator; every refreshed tool must also be listed in --refresh-read-only`;
    case undefined: return `${tool} is not in the server's current tool list; refresh waits until the server lists it`;
    default: return "";
  }
}

/**
 * One refresh decision, for the operator: why the proxy contacted (or did not contact) a source. Metadata only: no
 * rows, no argument values, no response text.
 */
export interface RefreshEvent {
  event: "refresh";
  tool: string;
  handle?: string;
  /** agent: freshness asked by the agent; policy: --refresh-policy max age passed; schema: the policy before a describe. */
  trigger: "agent" | "policy" | "schema";
  /** The policy rule that applied, e.g. "max_age:30s". */
  rule?: string;
  /**
   * success: the source answered and the handle was updated (changed says whether the data differed); failed: error
   * reply or unreadable result; timeout: no reply in time; late: a reply after its timeout (the store learned it, no
   * answer used it); joined: waited for a refresh already on its way; rate_limited, rejected, invalid_query: no call.
   */
  status: "success" | "failed" | "timeout" | "late" | "joined" | "rate_limited" | "rejected" | "invalid_query";
  previousVersion?: number;
  newVersion?: number;
  changed?: boolean;
  durationMs?: number;
  /** Size of the source's reply, in characters. */
  replyChars?: number;
  /** jdogo_ctx calls answered by this refresh. */
  waiters?: number;
  reason?: string;
}

/** Counts by status and trigger: the refresh numbers in Insights come from the events, so they always agree. */
export function summarizeRefreshEvents(events: readonly RefreshEvent[], dropped = 0): Record<string, unknown> {
  const byStatus: Record<string, number> = {};
  const byTrigger: Record<string, number> = {};
  let upstreamCalls = 0, newVersions = 0, unchanged = 0, replyChars = 0;
  const ms: number[] = [];
  for (const e of events) {
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    byTrigger[e.trigger] = (byTrigger[e.trigger] ?? 0) + 1;
    if (e.status === "success" || e.status === "failed" || e.status === "timeout") upstreamCalls++;
    if ((e.status === "success" || e.status === "late") && e.changed) newVersions++;
    if (e.status === "success" && e.changed === false) unchanged++;
    if (typeof e.replyChars === "number") replyChars += e.replyChars;
    if (typeof e.durationMs === "number" && (e.status === "success" || e.status === "failed")) ms.push(e.durationMs);
  }
  ms.sort((a, b) => a - b);
  const at = (q: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : null);
  return {
    events: events.length + dropped, ...(dropped ? { eventsNotKept: dropped } : {}),
    upstreamCalls, newVersions, unchanged, replyChars, byStatus, byTrigger,
    latency: { n: ms.length, medianMs: at(0.5), p90Ms: at(0.9), maxMs: ms.length ? ms[ms.length - 1] : null },
  };
}
