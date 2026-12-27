// The MCP proxy's rules (spec 2.4), ported from the Java reference (jdogo-mcp McpProxy). Every decision and every
// output byte must match the shared vectors in spec/fixtures/mcp_proxy_vectors.json.
import { encode, decode } from "jdogo";
import { instructionFor, encodeVerbatim } from "jdogo/prompt";
import { Json, JsonObject, get, has, isNumber, isObject, parseJson, portable, sameValue } from "./json";
import { countTokens } from "./tokens";
import { pythonToJson } from "./python";
import {
  ContextStore, DEFAULT_LAZY_MIN_ROWS, DEFAULT_PRICE_PER_MILLION_TOKENS,
  DELTA_SESSION_NOTE, LAZY_SESSION_NOTE, RouteDecision, RouteMetrics,
  VIRTUAL_TOOLS, VIRTUAL_TOOLS_REFRESH, VIRTUAL_TOOL_NAMES, executeVirtualTool, extractRows,
  formatDeltaSync, formatLazyHandle, sha256, VirtualToolResult,
} from "./context";
import { FreshnessStatus, RefreshEvent, RefreshVerdict, cardFreshnessLine, freshnessBlock, observedAt, refreshVerdict, verdictReason, withFreshness } from "./freshness";
import { CallEvent, Recorder, verificationOf } from "./record";

export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
// Smaller results (schemas, a few rows) save few tokens, and models read them best as they came (agent benchmark, run 4)
export const DEFAULT_MIN_CHARS = 2000;
export const DEFAULT_MAX_BLOCK_CHARS = 1_000_000;
export const DEFAULT_MAX_PENDING_CALLS = 1024;
export const DEFAULT_PENDING_TTL_MILLIS = 10 * 60 * 1000;

export interface ProxyConfig {
  minChars: number;
  exclude: Set<string>;
  dryRun: boolean;
  maxFrameBytes: number;
  maxBlockChars: number;
  maxPendingCalls: number;
  pendingTtlMillis: number;
  tokenizer: string;
  /** readable (default): every value written in full, the form models read best; compact: the smallest form. */
  mode: "readable" | "compact";
  /** Rule 5.1: add SESSION_NOTE to the instructions the server gives when the session opens (default true). */
  sessionNote: boolean;
  /** Rule 3.11: a line after the last row that says the table has ended and how many rows it had (default false). */
  endMark: boolean;
  /** Rule 3.12: the longest text sent for one block, in characters; a longer table is cut to its first rows (0, the default: no limit). */
  maxResultChars: number;
  /** JDogo 4.0: offload tabular results >= this many JSON tokens to a Lazy Context Handle (0, the default: off). */
  lazyThresholdTokens: number;
  /** JDogo 4.0: minimum row count required before offloading to a Lazy Context Handle (default: 20). */
  lazyMinRows: number;
  /** JDogo 4.0: enable cross-turn stateful Delta Sync (UNCHANGED / typed row patches) for repeated tool calls (default: false). */
  deltaSync: boolean;
  /** JDogo 4.0 RC: optional directory for persisting context handles on disk. */
  contextDir?: string;
  /**
   * Session id for context handles. Handles are scoped to one session; by default each proxy process gets a new
   * random one, so persisted handles can only be reloaded after a restart when the same id is given again.
   */
  sessionId?: string;
  /** Most bytes of persisted handles kept in contextDir (default: 128 MiB). */
  contextMaxDiskBytes?: number;
  /** JDogo 4.0 Insights: USD per 1M input tokens used for estimated cost savings (default: 3.0). */
  pricePerMillionTokens: number;
  /** Experimental: jdogo_ctx answers and handle cards say which snapshot they use, when it was observed, and that it is not live. */
  freshnessInfo?: boolean;
  /**
   * Experimental: tools the proxy may call again, with the arguments the client used, when a jdogo_ctx call asks for
   * freshness "latest" or "max_age". Only the operator names them; nothing else is ever called again. Implies freshnessInfo.
   */
  refreshTools?: Set<string>;
  /** How long a refresh may take before the answer falls back to the retained snapshot (default 30 s). */
  refreshTimeoutMillis?: number;
  /**
   * Experimental (D3): the operator's refresh policy, tool -> maximum age in milliseconds. Before a jdogo_ctx answer
   * from such a tool's handle (describe included, so new columns are seen), the proxy calls the source again when the
   * last successful source observation is older than this, whatever the agent asked. An explicit historical query
   * (a `version`, or a diff `toVersion`) and freshness "snapshot" are never refreshed. Each tool must also be in
   * refreshTools. Querying a handle never counts as an observation.
   */
  refreshPolicy?: Map<string, number>;
  /** Refreshes per tool per minute while a refresh policy is set (default 6); more are answered from the snapshot. */
  refreshRateLimit?: number;
  /**
   * 4.4: tools in refreshTools the operator has checked only read data. Required for every refreshed tool, whatever
   * the server declares; a tool the server declares as writing or destructive is never refreshed, listed here or not.
   */
  refreshReadOnly?: Set<string>;
}

export const DEFAULT_REFRESH_RATE_LIMIT = 6;

export const DEFAULT_REFRESH_TIMEOUT_MILLIS = 30_000;

/** Why the proxy called a source again: the agent asked, the policy required it, or the policy before a describe. */
export type RefreshTrigger = "agent" | "policy" | "schema";

/** A jdogo_ctx call waiting for a refresh. */
interface RefreshWaiter {
  clientId: unknown;
  jsonrpc: string;
  name: string;
  args: Record<string, unknown>;
  trigger: RefreshTrigger;
}

/** The proxy's call to a source tool; concurrent calls for the same tool and arguments share it (deduplicated). */
interface PendingRefresh {
  waiters: RefreshWaiter[];
  handle: string;
  tool: string;
  argsKey: string;
  started: number; // timer clock
  /** 4.4 event log: what started this refresh. */
  trigger: RefreshTrigger;
  rule?: string;
  previousVersion?: number;
}

/**
 * Rule 5.1: what a client is told once, when the session opens. Without it, models asked for a file and, given a
 * table, read the file again (the agent benchmark: Codex up to three times in a row, each time the same table).
 */
export const SESSION_NOTE = "Results of this server's tools may arrive as JDogo: the same data as the JSON, written as a compact table. "
  + "Such a result begins with a sentence that explains how to read it. It holds every value of the original, so calling the tool "
  + "again returns the same data: read the table, do not fetch it again. When that sentence says the rows are one part of a larger "
  + "result, the rows before or after them are in the other parts. A result is several times shorter than the same data as JSON, "
  + "so a file that looks large by its size or its first lines often fits in one result: ask for the whole result first, and for "
  + "parts only when the whole is refused.";

export function defaultConfig(over: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    minChars: DEFAULT_MIN_CHARS, exclude: new Set(), dryRun: false, maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
    maxBlockChars: DEFAULT_MAX_BLOCK_CHARS, maxPendingCalls: DEFAULT_MAX_PENDING_CALLS,
    pendingTtlMillis: DEFAULT_PENDING_TTL_MILLIS, tokenizer: "o200k_base", mode: "readable", sessionNote: true, endMark: false, maxResultChars: 0,
    lazyThresholdTokens: 0, lazyMinRows: DEFAULT_LAZY_MIN_ROWS, deltaSync: false, pricePerMillionTokens: DEFAULT_PRICE_PER_MILLION_TOKENS, ...over,
  };
}

export interface ToolStats {
  calls: number;
  rewrittenBlocks: number;
  jsonTokens: number;
  jdogoTokensWithInstruction: number;
  savedTokens: number;
}

/** Calls waiting for a response and the session counters. The clock is in milliseconds. */
export class ProxyState {
  readonly pending = new Map<string, { tool: string; argsKey: string; pagedArgs?: string; started: number }>();
  readonly tools = new Map<string, ToolStats>();
  /** The ids of initialize requests waiting for their response (rule 5.1); a session has one, so at most 8 are held. */
  readonly initIds = new Set<string>();
  /** The ids of tools/list requests waiting for their response so virtual JDogo 4.0 tools can be injected. */
  readonly listIds = new Set<string>();
  /** Upstream tools that declared a strict MCP outputSchema (never rewritten into lazy handles/deltas). */
  readonly schemaProtectedTools = new Set<string>();
  readonly context: ContextStore;
  readonly routes: RouteMetrics = {
    json: 0, jdogo: 0, lazy_handle: 0, delta_unchanged: 0, delta_patch: 0,
    schemaProtectedPassthrough: 0, virtualToolCalls: 0, virtualQueryVerified: 0,
  };
  droppedCalls = 0;
  expiredCalls = 0;
  cancelledCalls = 0;
  oversizedFrames = 0;
  oversizedBlocks = 0;
  /** 4.3: the opt-in usage record (--record); undefined when off. */
  recorder?: Recorder;
  /** Handle -> the tool whose result it holds, so a recorded jdogo_ctx call can be charged to that tool (at most 4,096). */
  readonly handleTools = new Map<string, string>();
  /** Experimental refresh: the arguments of each call to a refreshable tool, by tool and argsKey (at most 256). */
  readonly callArgs = new Map<string, string>(); // exact compact text of the arguments ("" when the call had none)
  /** Experimental refresh: the proxy's own calls waiting for the server, by their request id. */
  readonly refreshes = new Map<string, PendingRefresh>();
  /** Refresh calls that timed out: their late replies update the store but are not sent to the client (at most 256). */
  readonly lateRefreshIds = new Set<string>();
  /** 4.4: what each timed-out refresh was, so its late reply is logged (same bound as lateRefreshIds). */
  readonly lateRefreshes = new Map<string, PendingRefresh>();
  readonly refreshStats = { requested: 0, refreshed: 0, failed: 0, timedOut: 0, notAllowed: 0 };
  /** D3 counters, only reported while a refresh policy is set. */
  readonly policyStats = {
    agent: 0, policy: 0, schema: 0, deduplicated: 0, rateLimited: 0, unchanged: 0, historicalAsks: 0, upstreamBytes: 0, latencyMs: [] as number[],
  };
  /** Per tool, when each recent refresh was sent (freshness clock), for the rate limit. */
  readonly refreshTimes = new Map<string, number[]>();
  /** 4.4: per listed refresh tool, what the server's current tools/list says about it (absent: not listed yet). */
  readonly refreshVerdicts = new Map<string, RefreshVerdict>();
  /** 4.4: refresh decisions, metadata only (the last 1,024; older ones are counted in refreshEventsDropped). */
  readonly refreshEvents: RefreshEvent[] = [];
  refreshEventsDropped = 0;
  /** Where operator warnings go (stderr in the CLI). */
  warn: (s: string) => void = (s) => process.stderr.write(s);
  private readonly warned = new Set<string>();
  private refreshSeq = 0;
  private readonly refreshNonce = Math.random().toString(36).slice(2, 10);

  nextRefreshId(): string {
    return `jdogo-refresh-${this.refreshNonce}-${++this.refreshSeq}`;
  }

  get freshnessEnabled(): boolean {
    return !!this.config.freshnessInfo || (this.config.refreshTools?.size ?? 0) > 0;
  }

  /**
   * Whether the proxy may call this handle's source again: the operator named the tool, the server's current tool
   * list offers it and does not declare it as writing, and its arguments are known in this session.
   */
  refreshable(tool: string, argsKey: string): boolean {
    return this.refreshAllowed(tool) && this.callArgs.has(`${tool}\0${argsKey}`);
  }

  /** 4.4 read-only gate: listed by the operator, and the server's current tools/list gives no reason to refuse it. */
  refreshAllowed(tool: string): boolean {
    return !!this.config.refreshTools?.has(tool) && this.refreshVerdicts.get(tool) === "allowed";
  }

  /** Why refreshAllowed is false for a listed tool. */
  refreshRefusal(tool: string): string {
    if (!this.config.refreshTools?.has(tool)) return `the proxy may not call ${tool || "this tool"} again`;
    return verdictReason(tool, this.refreshVerdicts.get(tool));
  }

  /** Reads the server's tools/list page: each listed refresh tool gets a verdict from its annotations. */
  noteToolList(tools: Array<{ name?: unknown; annotations?: unknown }>): void {
    const listed = this.config.refreshTools;
    if (!listed || listed.size === 0) return;
    for (const t of tools) {
      if (typeof t?.name !== "string" || !listed.has(t.name)) continue;
      const v = refreshVerdict(t.annotations, !!this.config.refreshReadOnly?.has(t.name));
      this.refreshVerdicts.set(t.name, v);
      if (v !== "allowed") this.warnOnce(`verdict:${t.name}:${v}`, `jdogo-mcp-proxy: refresh of ${verdictReason(t.name, v)}.\n`);
    }
  }

  /** The server's tools changed, or a new session began: no tool is refreshed until the server lists it again. */
  resetRefreshVerdicts(why: string): void {
    if (this.refreshVerdicts.size === 0) return;
    this.refreshVerdicts.clear();
    this.warnOnce(`reset:${why}`, `jdogo-mcp-proxy: ${why}; automatic refresh waits for the server's new tool list.\n`);
  }

  warnOnce(key: string, text: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    try { this.warn(text); } catch { /* never affects the session */ }
  }

  /** Keeps a refresh event and writes it to the usage record when --record is on. */
  emitRefresh(ev: Omit<RefreshEvent, "event">): void {
    const e: RefreshEvent = { event: "refresh", ...ev };
    this.refreshEvents.push(e);
    if (this.refreshEvents.length > 1024) { this.refreshEvents.shift(); this.refreshEventsDropped++; }
    if (this.recorder) this.recorder.write({ t: "refresh", ...e });
  }

  get policyEnabled(): boolean {
    return (this.config.refreshPolicy?.size ?? 0) > 0;
  }

  /**
   * `clock` dates data (handle observations, ages, the rate limit); `timerClock` times refreshes out. They differ only
   * when a benchmark drives `clock` from a file (--clock-file) while timeouts stay on the wall clock.
   */
  constructor(readonly config: ProxyConfig, readonly clock: () => number = () => Date.now(), readonly timerClock: () => number = clock) {
    this.context = new ContextStore({
      persistDir: config.contextDir, sessionId: config.sessionId, maxDiskBytes: config.contextMaxDiskBytes, clock,
    });
  }

  get adaptiveEnabled(): boolean {
    return this.config.lazyThresholdTokens > 0 || this.config.deltaSync;
  }

  get lazyEnabled(): boolean {
    return this.config.lazyThresholdTokens > 0;
  }

  addPending(id: string, tool: string, argsKey = "", pagedArgs?: string): void {
    const now = this.clock();
    for (const [k, v] of this.pending) { // oldest first: drop the expired ones
      if (now - v.started <= this.config.pendingTtlMillis) break;
      this.pending.delete(k);
      this.expiredCalls++;
    }
    this.pending.delete(id); // a reused id counts as the newest request
    this.pending.set(id, { tool, argsKey, pagedArgs, started: now });
    while (this.pending.size > this.config.maxPendingCalls) {
      this.pending.delete(this.pending.keys().next().value as string);
      this.droppedCalls++;
    }
  }

  takePendingInfo(id: string): { tool: string; argsKey: string; pagedArgs?: string } | null {
    const info = this.pending.get(id);
    if (!info) return null;
    this.pending.delete(id);
    if (this.clock() - info.started > this.config.pendingTtlMillis) {
      this.expiredCalls++;
      return null;
    }
    return { tool: info.tool, argsKey: info.argsKey, pagedArgs: info.pagedArgs };
  }

  takePending(id: string): string | null {
    const info = this.takePendingInfo(id);
    return info ? info.tool : null;
  }

  cancelPending(id: string): void {
    if (this.pending.delete(id)) this.cancelledCalls++;
  }

  stats(tool: string): ToolStats {
    let s = this.tools.get(tool);
    if (!s) this.tools.set(tool, (s = { calls: 0, rewrittenBlocks: 0, jsonTokens: 0, jdogoTokensWithInstruction: 0, savedTokens: 0 }));
    return s;
  }
}

// ------------------------------------------------------------------ ids and Jackson's text of a value

/**
 * The text Jackson 2.23 gives for a decimal node: the value with trailing zeros stripped (its default
 * STRIP_TRAILING_BIGDECIMAL_ZEROES), then BigDecimal.toString: plain when the exponent allows, else scientific.
 */
function javaDecimalText(t: string): string {
  const m = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(t)!;
  const frac = m[3] ?? "";
  let unscaled = BigInt(m[2] + frac).toString(); // BigInteger drops leading zeros
  let scale = frac.length - Number(m[4] ?? "0");
  if (unscaled === "0") return "0"; // a stripped zero is BigDecimal.ZERO
  const sign = m[1];
  while (unscaled.length > 1 && unscaled.endsWith("0")) { unscaled = unscaled.slice(0, -1); scale--; }
  const adjusted = -scale + (unscaled.length - 1);
  if (scale === 0) return sign + unscaled;
  if (scale > 0 && adjusted >= -6) {
    const digits = unscaled.padStart(scale + 1, "0");
    return sign + digits.slice(0, digits.length - scale) + "." + digits.slice(digits.length - scale);
  }
  const mant = unscaled.length > 1 ? unscaled[0] + "." + unscaled.slice(1) : unscaled;
  return sign + mant + "E" + (adjusted >= 0 ? "+" : "") + adjusted;
}

/** The text Jackson's asText() gives for a node. */
function asText(v: Json | undefined): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return String(v);
  if (isNumber(v)) return /[.eE]/.test(v.text) ? javaDecimalText(v.text) : BigInt(v.text).toString();
  return ""; // containers
}

function compact(v: Json): string {
  if (v === null || typeof v === "boolean") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(compact).join(",") + "]";
  if (isNumber(v)) return asText(v);
  return "{" + v.members.map(([k, x]) => JSON.stringify(k) + ":" + compact(x)).join(",") + "}";
}

/** The value as the client wrote it: numbers keep their text (1.50 stays 1.50), members keep their order. */
function verbatim(v: Json): string {
  if (v === null || typeof v === "boolean") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(verbatim).join(",") + "]";
  if (isNumber(v)) return v.text;
  return "{" + v.members.map(([k, x]) => JSON.stringify(k) + ":" + verbatim(x)).join(",") + "}";
}

/** The key a request is tracked by: numbers by their value text, strings by their value (1 and "1" differ). */
function idKey(v: Json | undefined): string | null {
  if (v === undefined || v === null) return null;
  if (isNumber(v)) return "n:" + asText(v);
  if (typeof v === "string") return "s:" + v;
  return "s:" + compact(v);
}

/** Jackson's asBoolean(false): true for true, a non-zero number, or the text "true". */
function asBoolean(v: Json | undefined): boolean {
  if (v === true) return true;
  if (isNumber(v)) return Number(v.text) !== 0;
  if (typeof v === "string") return v.trim() === "true";
  return false;
}

// ------------------------------------------------------------------ client side

const PAGINATION_KEYS = new Set([
  "limit", "offset", "page", "page_size", "pagesize", "per_page", "perpage",
  "cursor", "after", "before", "top", "first", "last", "max_results", "maxresults",
]);

function detectPagedArgs(argsNode: Json): string | undefined {
  if (!isObject(argsNode)) return undefined;
  const found: string[] = [];
  for (const [k, v] of argsNode.members) {
    if (PAGINATION_KEYS.has(k.toLowerCase()) && v !== null && v !== undefined) {
      found.push(`${k}=${compact(v)}`);
    }
  }
  return found.length > 0 ? found.join(", ") : undefined;
}

export function trackClientLine(st: ProxyState, line: string): void {
  if (!line) return;
  const call = line.includes('"tools/call"');
  const list = st.adaptiveEnabled && line.includes('"tools/list"');
  if (!call && !list && !line.includes('"notifications/cancelled"') && !line.includes('"initialize"')) return;
  let node: Json;
  try {
    node = parseJson(line);
  } catch {
    return; // forwarded unchanged
  }
  if (!isObject(node)) return;
  const method = asText(get(node, "method"));
  if (method === "notifications/cancelled") {
    const params = get(node, "params");
    const id = isObject(params) ? idKey(get(params, "requestId")) : null;
    if (id !== null) st.cancelPending(id);
    return;
  }
  if (method === "initialize") {
    const init = idKey(get(node, "id"));
    if (init !== null && st.initIds.size < 8) st.initIds.add(init);
    // 4.4: a stdio proxy has one client, so a new initialize is that client reconnecting (CLIs that run one process
    // per turn do this every turn). The calls it may repeat are kept, but no automatic refresh happens until the
    // server's tool list has been checked again (read-only rule, write and destructive declarations).
    st.resetRefreshVerdicts("a new MCP session began");
    return;
  }
  if (method === "tools/list" && st.adaptiveEnabled) {
    const lid = idKey(get(node, "id"));
    if (lid !== null && st.listIds.size < 32) st.listIds.add(lid);
    return;
  }
  if (method !== "tools/call") return;
  const id = idKey(get(node, "id"));
  if (id === null) return;
  const params = get(node, "params");
  const tool = isObject(params) && has(params, "name") ? asText(get(params, "name")) : "";
  let argsKey = "";
  let pagedArgs: string | undefined;
  if (st.adaptiveEnabled && isObject(params)) {
    const argsNode = get(params, "arguments");
    if (argsNode !== undefined) {
      argsKey = sha256(compact(argsNode));
      if (st.lazyEnabled) pagedArgs = detectPagedArgs(argsNode);
    }
    if (st.config.refreshTools?.has(tool)) {
      const k = `${tool}\0${argsKey}`;
      st.callArgs.delete(k);
      st.callArgs.set(k, argsNode === undefined ? "" : verbatim(argsNode));
      if (st.callArgs.size > 256) st.callArgs.delete(st.callArgs.keys().next().value as string);
    }
  }
  st.addPending(id, tool, argsKey, pagedArgs);
}

/** What to do with a client message: answer it here, or send this call to the server instead (a refresh). */
export interface ClientRoute { reply?: string; upstream?: string; absorbed?: true }

const ANSWER_OPS = new Set(["query", "lookup", "slice", "describe", "snapshot", "diff"]);
/** Ops a refresh can serve: describe reports versions and schema only, so it never calls the source. */
const REFRESH_OPS = new Set(["query", "lookup", "slice", "snapshot", "diff"]);
/** Ops the operator policy refreshes before: describe too, so a column added since the snapshot is seen. */
const POLICY_OPS = new Set(["query", "lookup", "slice", "snapshot", "diff", "describe"]);

/** An explicit request for an older version: never refreshed, so its meaning stays historical. */
function historicalAsk(op: string, args: Record<string, unknown>): boolean {
  if (op === "diff") return args.toVersion !== undefined && args.toVersion !== null;
  return args.version !== undefined && args.version !== null;
}

function opOf(name: string, args: Record<string, unknown>): string {
  return name === "jdogo_ctx" ? (typeof args.op === "string" ? args.op.trim().toLowerCase() : "") : name.replace(/^jdogo_/, "");
}

function replyLine(jsonrpc: string, id: unknown, res: VirtualToolResult): string {
  return JSON.stringify({
    jsonrpc, id: id ?? null,
    result: { content: [{ type: "text", text: res.text }], ...(res.isError ? { isError: true } : {}) },
  });
}

/** The arguments without the refresh options, so the answer itself runs as an ordinary jdogo_ctx call. */
function answerArgs(args: Record<string, unknown>, dropVersion: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  delete out.freshness;
  delete out.max_age_seconds;
  if (dropVersion) delete out.version;
  return out;
}

/**
 * Runs a jdogo_ctx call and, with freshness on, adds which snapshot it used, when it was observed and that it is not
 * live. `status` forces "refreshed" or "refresh_failed"; otherwise an older version is "historical", the newest
 * "unverified".
 */
function answerWithFreshness(
  st: ProxyState, name: string, args: Record<string, unknown>, reason?: string, status?: FreshnessStatus,
  extra: Record<string, unknown> = {},
): VirtualToolResult {
  const op = opOf(name, args);
  const latest = args.freshness === "latest" || args.freshness === "max_age" || status === "refreshed";
  const run = answerArgs(args, latest);
  const res = executeVirtualTool(st.context, name, run, st.config.mode);
  const handle = typeof run.handle === "string" ? run.handle.trim() : "";
  if (res.isError && (status === "refreshed" || status === "refresh_failed")) {
    // 4.4 (H3): the call failed, but a refresh happened (or was tried) first: say so, so nobody has to infer it.
    const entry = st.context.get(handle);
    if (entry) {
      const block = freshnessBlock(entry, entry.version, status, st.clock(), st.refreshable(entry.tool, entry.argsKey), reason, st.policyEnabled);
      if (block) {
        const trig = typeof extra.trigger === "string" ? `, trigger ${extra.trigger}` : "";
        const line = status === "refreshed"
          ? `Freshness: refreshed, v${block.version} of ${block.source} observed ${block.observed_at}${trig}. The call below failed on the refreshed data.`
          : `Freshness: refresh_failed (${reason ?? "unknown reason"})${trig}; v${block.version} of ${block.source} observed ${block.observed_at} was used. The call below failed.`;
        return { ...res, text: `${line}\n${res.text}` };
      }
    }
  }
  if (res.isError) {
    const tool = st.handleTools.get(handle);
    if (tool && /not found or expired/.test(res.text)) {
      const named = res.text.replace("Re-run the original tool", `Re-run ${tool}`);
      return { ...res, text: named !== res.text ? named : `${res.text} Re-run ${tool} to get current data.` };
    }
    return res;
  }
  if (!ANSWER_OPS.has(op)) return res;
  const entry = st.context.get(handle);
  if (!entry) return res;
  const asked = op === "diff"
    ? (typeof run.toVersion === "number" ? run.toVersion : entry.version)
    : (typeof run.version === "number" ? run.version : entry.version);
  const s: FreshnessStatus = status ?? (asked < entry.version ? "historical" : "unverified");
  const block = freshnessBlock(entry, asked, s, st.clock(), st.refreshable(entry.tool, entry.argsKey), reason, st.policyEnabled);
  return withFreshness(res, block, extra);
}

/**
 * 4.4 (H1): a call that names an older version and also asks for current data contradicts itself. Before, the
 * version was dropped and the answer was the current data, labelled refreshed; now the agent is asked to choose.
 */
export const CONFLICTING_FRESHNESS_REQUEST = "CONFLICTING_FRESHNESS_REQUEST";

function conflictingFreshness(name: string, args: Record<string, unknown>): VirtualToolResult | undefined {
  const mode = args.freshness;
  if (mode !== "latest" && mode !== "max_age") return undefined;
  const op = opOf(name, args);
  if (!historicalAsk(op, args)) return undefined;
  const field = op === "diff" ? "toVersion" : "version";
  const v = op === "diff" ? args.toVersion : args.version;
  return {
    isError: true,
    text: `jdogo_ctx error ${CONFLICTING_FRESHNESS_REQUEST}: ${field} ${JSON.stringify(v)} asks for a past snapshot and freshness "${String(mode)}" asks for current data. `
      + `Send one of them: omit "${field}" for current data, or omit "freshness" to read that version.`,
  };
}

/** Errors no data can fix: a parse error or a missing parameter. "Unknown column" is not one: new data may add it. */
const INPUT_ERROR = /^(Missing required parameter|Unknown JDogo virtual tool)|^jdogo_query error on \S+ \(v\d+\): Parse error/;

/** 4.4 (H2): runs the call on the retained data first; an input error is returned without contacting the source. */
function invalidBeforeRefresh(st: ProxyState, name: string, args: Record<string, unknown>): VirtualToolResult | undefined {
  const op = opOf(name, args);
  if (op !== "query" && op !== "lookup") return undefined;
  const res = executeVirtualTool(st.context, name, answerArgs(args, true), st.config.mode);
  return res.isError && INPUT_ERROR.test(res.text) ? res : undefined;
}

type RefreshPlan =
  | { refresh: true; tool: string; argsKey: string; handle: string; pagedArgs?: string; trigger: RefreshTrigger; rule?: string }
  | { refresh: false; reason?: string; required?: boolean };

/**
 * Whether a jdogo_ctx call makes the proxy call the source again, and why not when it may not. The agent asks with
 * freshness "latest" or "max_age"; with a refresh policy (D3) the proxy also decides on its own. `required` marks a
 * refresh the policy needed but could not make: that answer is labelled refresh_failed, never as current.
 */
function refreshPlan(st: ProxyState, name: string, args: Record<string, unknown>): RefreshPlan {
  const mode = args.freshness;
  const op = opOf(name, args);
  const explicit = mode === "latest" || mode === "max_age";
  const handle = typeof args.handle === "string" ? args.handle.trim() : "";
  const entry = handle ? st.context.get(handle) : undefined;
  const now = st.clock();
  // An observation dated after now means the clock went back: the age is unknown, so it is treated as too old.
  const youngerThan = (at: number | undefined, ms: number) => at !== undefined && at <= now && now - at <= ms;
  if (!explicit) {
    const maxAge = entry && st.config.refreshPolicy?.get(entry.tool);
    if (!entry || maxAge === undefined || !st.config.refreshTools?.has(entry.tool)) return { refresh: false };
    if (historicalAsk(op, args)) {
      st.policyStats.historicalAsks++;
      return { refresh: false };
    }
    if (mode === "snapshot" || !POLICY_OPS.has(op)) return { refresh: false };
    if (youngerThan(observedAt(entry, entry.version), maxAge)) return { refresh: false };
    const trigger: RefreshTrigger = op === "describe" ? "schema" : "policy";
    const base = { tool: entry.tool, handle: entry.handle, trigger, rule: `max_age:${Math.round(maxAge / 1000)}s`, previousVersion: entry.version };
    if (!st.refreshAllowed(entry.tool)) {
      st.refreshStats.notAllowed++;
      const reason = st.refreshRefusal(entry.tool);
      st.emitRefresh({ ...base, status: "rejected", reason });
      return { refresh: false, reason, required: true };
    }
    if (!st.callArgs.has(`${entry.tool}\0${entry.argsKey}`)) {
      st.refreshStats.notAllowed++;
      const reason = "the original call is not known in this session";
      st.emitRefresh({ ...base, status: "rejected", reason });
      return { refresh: false, reason, required: true };
    }
    if (!pendingFor(st, entry.tool, entry.argsKey) && !withinRateLimit(st, entry.tool)) {
      st.policyStats.rateLimited++;
      const reason = `rate limit of ${st.config.refreshRateLimit ?? DEFAULT_REFRESH_RATE_LIMIT} refreshes per minute for ${entry.tool} reached`;
      st.emitRefresh({ ...base, status: "rate_limited", reason });
      return { refresh: false, reason, required: true };
    }
    return { refresh: true, tool: entry.tool, argsKey: entry.argsKey, handle: entry.handle, pagedArgs: entry.pagedArgs, trigger, rule: base.rule };
  }
  if (!REFRESH_OPS.has(op)) return { refresh: false };
  if (!entry) return { refresh: false };
  const base = { tool: entry.tool, handle: entry.handle, trigger: "agent" as const, previousVersion: entry.version };
  if (!st.refreshAllowed(entry.tool)) {
    st.refreshStats.notAllowed++;
    const reason = st.refreshRefusal(entry.tool);
    if (st.config.refreshTools?.has(entry.tool)) st.emitRefresh({ ...base, status: "rejected", reason });
    return { refresh: false, reason };
  }
  if (!st.callArgs.has(`${entry.tool}\0${entry.argsKey}`)) {
    st.refreshStats.notAllowed++;
    const reason = "the original call is not known in this session";
    st.emitRefresh({ ...base, status: "rejected", reason });
    return { refresh: false, reason };
  }
  if (mode === "max_age") {
    const max = typeof args.max_age_seconds === "number" && args.max_age_seconds >= 0 ? args.max_age_seconds : undefined;
    if (max === undefined) return { refresh: false, reason: "max_age needs max_age_seconds" };
    if (youngerThan(observedAt(entry, entry.version), max * 1000)) return { refresh: false, reason: `observed within ${max} s; not checked again` };
  }
  if (st.policyEnabled && !pendingFor(st, entry.tool, entry.argsKey) && !withinRateLimit(st, entry.tool)) {
    st.policyStats.rateLimited++;
    const reason = `rate limit of ${st.config.refreshRateLimit ?? DEFAULT_REFRESH_RATE_LIMIT} refreshes per minute for ${entry.tool} reached`;
    st.emitRefresh({ ...base, status: "rate_limited", reason });
    return { refresh: false, reason };
  }
  return { refresh: true, tool: entry.tool, argsKey: entry.argsKey, handle: entry.handle, pagedArgs: entry.pagedArgs, trigger: "agent" };
}

function pendingFor(st: ProxyState, tool: string, argsKey: string): boolean {
  for (const rf of st.refreshes.values()) if (rf.tool === tool && rf.argsKey === argsKey) return true;
  return false;
}

/** D3 rate limit: at most N refreshes of one tool in the last minute (freshness clock). Counts the refresh when allowed. */
function withinRateLimit(st: ProxyState, tool: string): boolean {
  const limit = st.config.refreshRateLimit ?? DEFAULT_REFRESH_RATE_LIMIT;
  const now = st.clock();
  const times = (st.refreshTimes.get(tool) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= limit) {
    st.refreshTimes.set(tool, times);
    return false;
  }
  times.push(now);
  st.refreshTimes.set(tool, times);
  return true;
}

/**
 * JDogo 4.0: answers client calls to the virtual deterministic tools (jdogo_ctx and the single-op names) from
 * ProxyState.context without forwarding them. Experimental: with --refresh-tools, a jdogo_ctx call that asks for
 * freshness "latest" (or "max_age" past its age) becomes the client's original call to the source tool, sent to the
 * server under the proxy's own id; the answer follows when the server replies (routeServerLine). With
 * allowUpstream false (callers that cannot send to the server) such a call is answered from the retained snapshot.
 */
export function routeClientLine(st: ProxyState, line: string, allowUpstream = true): ClientRoute | null {
  if (!st.adaptiveEnabled || st.config.dryRun || !line || !line.includes('"tools/call"')) return null;
  if (!line.includes('"jdogo_')) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.method !== "tools/call") return null;
  const params = parsed.params as Record<string, unknown> | undefined;
  const name = typeof params?.name === "string" ? params.name : "";
  if (!VIRTUAL_TOOL_NAMES.has(name)) return null;
  const rawArgs = params?.arguments;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};
  const jsonrpc = typeof parsed.jsonrpc === "string" ? parsed.jsonrpc : "2.0";
  st.routes.virtualToolCalls++;
  let res: VirtualToolResult;
  if (st.freshnessEnabled) {
    const conflict = conflictingFreshness(name, args);
    if (conflict) res = conflict;
    else {
      const plan = refreshPlan(st, name, args);
      const invalid = plan.refresh && allowUpstream ? invalidBeforeRefresh(st, name, args) : undefined;
      if (plan.refresh && allowUpstream && invalid) {
        // 4.4 (H2): a call that cannot run on any data is answered now; the source is not contacted for it.
        st.emitRefresh({ tool: plan.tool, handle: plan.handle, trigger: plan.trigger, ...(plan.rule ? { rule: plan.rule } : {}), status: "invalid_query", reason: invalid.text.slice(0, 200) });
        res = { ...invalid, text: `${invalid.text}\nNo refresh was made: the call is not valid on any data, so ${plan.tool} was not called again.` };
      } else if (plan.refresh && allowUpstream) {
        const waiter: RefreshWaiter = { clientId: parsed.id ?? null, jsonrpc, name, args, trigger: plan.trigger };
        if (st.policyEnabled) {
          st.policyStats[plan.trigger]++;
          for (const rf of st.refreshes.values()) { // one call per source and arguments: later asks wait for it
            if (rf.tool === plan.tool && rf.argsKey === plan.argsKey) {
              rf.waiters.push(waiter);
              st.policyStats.deduplicated++;
              st.emitRefresh({ tool: plan.tool, handle: plan.handle, trigger: plan.trigger, ...(plan.rule ? { rule: plan.rule } : {}), status: "joined" });
              return { absorbed: true };
            }
          }
        }
        const id = st.nextRefreshId();
        const key = "s:" + id; // the form idKey gives the server's reply id
        const prevVersion = st.context.get(plan.handle)?.version;
        st.refreshes.set(key, {
          waiters: [waiter], handle: plan.handle, tool: plan.tool, argsKey: plan.argsKey, started: st.timerClock(),
          trigger: plan.trigger, rule: plan.rule, previousVersion: prevVersion,
        });
        st.addPending(key, plan.tool, plan.argsKey, plan.pagedArgs);
        st.refreshStats.requested++;
        const argText = st.callArgs.get(`${plan.tool}\0${plan.argsKey}`) ?? "";
        const upstream = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":{"name":${JSON.stringify(plan.tool)}`
          + (argText ? `,"arguments":${argText}` : "") + "}}";
        return { upstream };
      } else {
        const why = plan.refresh ? "this caller cannot refresh" : plan.reason;
        res = answerWithFreshness(st, name, args, why, !plan.refresh && plan.required ? "refresh_failed" : undefined);
      }
    }
  } else {
    res = executeVirtualTool(st.context, name, args, st.config.mode);
  }
  if (res.verified) st.routes.virtualQueryVerified++;
  if (st.recorder) {
    const op = opOf(name, args);
    const handle = typeof args.handle === "string" ? args.handle.trim() : "";
    const tool = st.handleTools.get(handle);
    st.recorder.write({
      t: "ctx", op: op.slice(0, 32) || "unknown", ...(tool !== undefined ? { tool } : {}),
      verified: verificationOf(res.text, res.isError),
      argTokens: countTokensSafe(JSON.stringify(rawArgs ?? {})), replyTokens: countTokensSafe(res.text),
    });
  }
  return { reply: replyLine(jsonrpc, parsed.id, res) };
}

/**
 * JDogo 4.0: intercepts client calls to virtual deterministic tools (jdogo_query, jdogo_slice, jdogo_lookup)
 * and evaluates them directly against ProxyState.context without forwarding to the upstream MCP server.
 * Returns the JSON-RPC 2.0 response line (without trailing newline), or null if the message should be forwarded.
 */
export function interceptClientLine(st: ProxyState, line: string): string | null {
  return routeClientLine(st, line, false)?.reply ?? null;
}

/** 4.4: the server says its tools changed; their annotations may have too, so refresh waits for the new list. */
function noteServerNotification(st: ProxyState, line: string): void {
  if (st.refreshVerdicts.size === 0 || !line.includes("notifications/tools/list_changed")) return;
  try {
    const o = JSON.parse(line) as { method?: unknown };
    if (o && o.method === "notifications/tools/list_changed") st.resetRefreshVerdicts("the server's tool list changed");
  } catch { /* not a message */ }
}

/** Why a refresh reply is not usable data: a JSON-RPC error or a tool error. */
function refreshFailure(line: string): string | undefined {
  try {
    const o = JSON.parse(line) as { error?: { message?: string }; result?: { isError?: boolean } };
    if (o.error) return `the server answered with an error${o.error.message ? `: ${String(o.error.message).slice(0, 120)}` : ""}`;
    if (o.result?.isError) return "the tool returned an error";
  } catch {
    return "the reply could not be read";
  }
  return undefined;
}

function responseIdOf(line: string): string | null {
  if (!line.includes('"id"')) return null;
  try {
    const root = parseJson(line);
    if (!isObject(root) || has(root, "method")) return null;
    return idKey(get(root, "id"));
  } catch {
    return null;
  }
}

/**
 * One server message: what rewriteServerLine sends, except for the proxy's own refresh calls. Their reply updates
 * the handle as any result does, is not passed on, and the waiting jdogo_ctx call is answered over the new version
 * instead. null: send nothing (the reply to a refresh that already timed out).
 */
export function routeServerLine(st: ProxyState, line: string): string | null {
  noteServerNotification(st, line);
  if (st.refreshes.size === 0 && st.lateRefreshIds.size === 0) return rewriteServerLine(st, line);
  const id = responseIdOf(line);
  if (id === null) return rewriteServerLine(st, line);
  const rf = st.refreshes.get(id);
  if (!rf) {
    const late = st.lateRefreshes.get(id);
    if (st.lateRefreshIds.delete(id)) {
      const prevV = late ? st.context.getByCall(late.tool, late.argsKey)?.version : undefined;
      rewriteServerLine(st, line); // the store still learns the newer data
      if (late) {
        st.lateRefreshes.delete(id);
        const now = st.context.getByCall(late.tool, late.argsKey);
        const failure = refreshFailure(line);
        st.emitRefresh({
          tool: late.tool, handle: now?.handle ?? late.handle, trigger: late.trigger, ...(late.rule ? { rule: late.rule } : {}),
          status: "late", previousVersion: prevV, ...(now && !failure ? { newVersion: now.version, changed: now.version !== prevV } : {}),
          durationMs: st.timerClock() - late.started, replyChars: line.length, ...(failure ? { reason: failure } : {}),
        });
      }
      return null;
    }
    return rewriteServerLine(st, line);
  }
  st.refreshes.delete(id);
  const prev = st.context.getByCall(rf.tool, rf.argsKey);
  const before = prev?.putSeq ?? 0;
  const beforeVersion = prev?.version;
  const failure = refreshFailure(line);
  rewriteServerLine(st, line);
  const after = st.context.getByCall(rf.tool, rf.argsKey);
  const ok = !failure && !!after && (after.putSeq ?? 0) > before;
  if (st.policyEnabled) {
    st.policyStats.upstreamBytes += line.length;
    const ms = st.timerClock() - rf.started;
    if (st.policyStats.latencyMs.length < 4096) st.policyStats.latencyMs.push(ms);
    if (ok && after!.handle === rf.handle && after!.version === beforeVersion) st.policyStats.unchanged++;
  }
  if (failure || !ok) st.refreshStats.failed++;
  else st.refreshStats.refreshed++;
  st.emitRefresh({
    tool: rf.tool, handle: after?.handle ?? rf.handle, trigger: rf.trigger, ...(rf.rule ? { rule: rf.rule } : {}),
    status: failure || !ok ? "failed" : "success", previousVersion: beforeVersion,
    ...(ok ? { newVersion: after!.version, changed: !(after!.handle === rf.handle && after!.version === beforeVersion) } : {}),
    durationMs: st.timerClock() - rf.started, replyChars: line.length, waiters: rf.waiters.length,
    ...(failure ? { reason: failure } : !ok ? { reason: "the new result could not be read as a table" } : {}),
  });
  const out: string[] = [];
  for (const w of rf.waiters) {
    let res: VirtualToolResult;
    const trig = st.policyEnabled ? { trigger: w.trigger } : {};
    if (failure) {
      res = answerWithFreshness(st, w.name, w.args, failure, "refresh_failed", trig);
    } else if (!ok) {
      res = answerWithFreshness(st, w.name, w.args, "the new result could not be read as a table", "refresh_failed", trig);
    } else {
      const extra = after!.handle !== rf.handle ? { handle_changed: { from: rf.handle, to: after!.handle }, ...trig } : trig;
      res = answerWithFreshness(st, w.name, { ...w.args, handle: after!.handle }, undefined, "refreshed", extra);
    }
    if (res.verified) st.routes.virtualQueryVerified++;
    out.push(replyLine(w.jsonrpc, w.clientId, res));
  }
  return out.join("\n");
}

/** Refreshes past their time: each waiting jdogo_ctx call is answered from the retained snapshot. */
export function expireRefreshes(st: ProxyState): string[] {
  const out: string[] = [];
  const limit = st.config.refreshTimeoutMillis ?? DEFAULT_REFRESH_TIMEOUT_MILLIS;
  const now = st.timerClock();
  for (const [id, rf] of [...st.refreshes]) {
    if (now - rf.started < limit) continue;
    st.refreshes.delete(id);
    st.lateRefreshIds.add(id);
    st.lateRefreshes.set(id, rf);
    if (st.lateRefreshIds.size > 256) {
      const old = st.lateRefreshIds.values().next().value as string;
      st.lateRefreshIds.delete(old);
      st.lateRefreshes.delete(old);
    }
    st.refreshStats.timedOut++;
    st.emitRefresh({
      tool: rf.tool, handle: rf.handle, trigger: rf.trigger, ...(rf.rule ? { rule: rf.rule } : {}), status: "timeout",
      previousVersion: rf.previousVersion, durationMs: now - rf.started, waiters: rf.waiters.length,
      reason: `no reply within ${Math.round(limit / 1000)} s`,
    });
    for (const w of rf.waiters) {
      const trig = st.policyEnabled ? { trigger: w.trigger } : {};
      const res = answerWithFreshness(st, w.name, w.args, `no reply from ${rf.tool} within ${Math.round(limit / 1000)} s`, "refresh_failed", trig);
      out.push(replyLine(w.jsonrpc, w.clientId, res));
    }
  }
  return out;
}

// ------------------------------------------------------------------ server side

interface BlockEdit { index: number; text: string; meta: string; original: string }

/** Rewrites one server-to-client message (text without its terminator); returns the same string when nothing changes. */
export function rewriteServerLine(st: ProxyState, line: string): string {
  if (!line || !line.includes('"id"')) return line;
  let rec: CallEvent | null = null; // 4.3: what --record writes for this call
  try {
    let root: Json;
    try {
      root = parseJson(line);
    } catch {
      return line;
    }
    if (!isObject(root) || has(root, "method")) return line;
    const id = idKey(get(root, "id"));
    if (id === null) return line;
    if (st.initIds.delete(id)) {
      // Rule 5.1: the response to initialize gains the session note
      if (!st.config.sessionNote || st.config.dryRun) return line;
      const result = get(root, "result");
      if (!isObject(result)) return line;
      const old = get(result, "instructions");
      if (old !== undefined && typeof old !== "string") return line;
      const note = SESSION_NOTE
        + (st.config.lazyThresholdTokens > 0 ? LAZY_SESSION_NOTE : "")
        + (st.config.deltaSync ? DELTA_SESSION_NOTE : "");
      return spliceNote(line, old === undefined ? note : old + "\n\n" + note, old !== undefined, result.members.length === 0) ?? line;
    }
    if (st.listIds.delete(id)) {
      // JDogo 4.0 RC: record tools with strict MCP outputSchema and inject virtual tools on the final page only
      if (!st.adaptiveEnabled || st.config.dryRun) return line;
      try {
        const obj = JSON.parse(line) as {
          result?: { tools?: Array<{ name?: string; outputSchema?: unknown; annotations?: unknown }>; nextCursor?: string };
        };
        if (obj?.result && Array.isArray(obj.result.tools)) {
          st.noteToolList(obj.result.tools);
          const existing = new Set<string>();
          for (const t of obj.result.tools) {
            if (typeof t?.name === "string") {
              existing.add(t.name);
              if (t.outputSchema !== undefined && t.outputSchema !== null) {
                st.schemaProtectedTools.add(t.name);
              }
            }
          }
          // Only inject virtual tools when lazy handles are enabled (prevents invented-handle errors when lazy is off)
          // and only on the last page (no nextCursor) to avoid duplicates during pagination.
          if (st.lazyEnabled && !obj.result.nextCursor) {
            let added = false;
            for (const vt of ((st.config.refreshTools?.size ?? 0) > 0 ? VIRTUAL_TOOLS_REFRESH : VIRTUAL_TOOLS)) {
              if (!existing.has(vt.name)) {
                obj.result.tools.push(vt as unknown as { name?: string });
                added = true;
              }
            }
            if (added) return JSON.stringify(obj);
          }
        }
      } catch {
        // leave unchanged
      }
      return line;
    }
    const pendingInfo = st.takePendingInfo(id);
    if (pendingInfo === null) return line;
    const { tool, argsKey, pagedArgs } = pendingInfo;
    const stats = st.stats(tool);
    stats.calls++;
    if (st.recorder) {
      rec = {
        t: "call", tool, blocks: 0, chars: 0, measured: 0, jsonTokens: 0, sentTokens: 0, plainTokens: 0,
        routes: {}, notExact: 0, maxTokens: 0, maxRows: 0,
      };
    }

    const error = get(root, "error");
    if (error !== undefined && error !== null) { if (rec) rec.error = true; return line; }
    const result = get(root, "result");
    if (!isObject(result)) return line;
    if (asBoolean(get(result, "isError"))) { if (rec) rec.error = true; return line; }
    if (st.config.exclude.has(tool)) return line;
    const content = get(result, "content");
    if (!Array.isArray(content)) return line;

    const edits: BlockEdit[] = [];
    let rewrittenAny = false;
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!isObject(block)) continue;
      if (asText(get(block, "type")) !== "text") continue;
      const meta = get(block, "_meta");
      if (isObject(meta) && has(meta, "jdogo")) continue; // never overwrite the server's own _meta.jdogo
      const textNode = get(block, "text");
      if (typeof textNode !== "string") continue;
      const original = textNode;
      if (rec) { rec.blocks++; rec.chars += original.length; }
      if (original.length < st.config.minChars) continue;
      if (original.length > st.config.maxBlockChars) {
        st.oversizedBlocks++;
        continue;
      }
      // A JSON object or array (rule 3.1), the same value written as a Python literal (rule 3.7), or a few
      // lines of text and then JSON to the end (rule 3.8). Anything else is left untouched.
      const cand = candidateOrPart(original);
      if (!cand) continue;
      const value = portable(cand.json);
      if (value === undefined) continue;
      let jdogo: string;
      try {
        // Rule 3.3: readable by default, every value written in full, no prefix or suffix taken out; compact on request, smaller but with
        // prefixes, differences and dictionaries a model has to undo
        jdogo = st.config.mode === "compact" ? encode(value) : encodeVerbatim(value);
      } catch {
        continue;
      }
      if (!jdogo) continue;
      try {
        if (!sameValue(value, decode(jdogo))) { if (rec) rec.notExact++; continue; }
      } catch {
        if (rec) rec.notExact++;
        continue;
      }
      let instruction: string | undefined = instructionFor(jdogo);
      if (cand.source === "part") {
        // Rule 3.10: the table is a part, and the instruction must not call it complete
        instruction = partInstruction(instruction, (cand.json as Json[]).length);
        if (instruction === undefined) continue;
      }
      // Rule 3.11: a table of two or more rows can end with a line that says so
      const end = st.config.endMark ? endMark(instruction, cand) : "";
      let replacement = cand.kept + instruction + "\n" + jdogo + end + (cand.tail ? "\n" + cand.tail : "");
      // Rule 3.12: a table longer than the limit is cut to its first rows, and the instruction says which rows are missing
      let cutTo = 0;
      if (st.config.maxResultChars > 0 && replacement.length > st.config.maxResultChars && Array.isArray(value)) {
        const c = cutToFit(st.config, cand, value, original);
        if (c) {
          replacement = c.text;
          jdogo = c.jdogo;
          cutTo = c.rows;
        }
      }
      const jsonTokens = countTokens(original); // throws on special-token text: the message passes unchanged
      let sentTokens = countTokens(replacement);
      const plainTokens = Math.min(jsonTokens, sentTokens); // what the proxy without adaptive mode sends
      let route: RouteDecision = "jdogo";
      let contextHandle: string | undefined;
      let tableRows = -1;

      // JDogo 4.0 Adaptive Router: Delta Sync (unchanged/patch) -> Lazy Context Handle -> JDogo -> JSON passthrough
      // Never convert tools that declared a strict MCP outputSchema into lazy handles/deltas.
      if (st.adaptiveEnabled && cand.source !== "part") {
        if (st.schemaProtectedTools.has(tool)) {
          st.routes.schemaProtectedPassthrough++;
        } else {
        const extracted = extractRows(value);
        tableRows = extracted ? extracted.rows.length : 0;
        if (extracted) {
          const { entry, delta } = st.context.put(
            tool, argsKey, value, extracted.rows, extracted.wrapperKey, original, jsonTokens, pagedArgs,
          );
          let chosen = false;
          if (st.config.deltaSync && delta) {
            const deltaText = cand.kept + formatDeltaSync(delta, tool, st.config.mode) + (cand.tail ? "\n" + cand.tail : "");
            const deltaTokens = countTokens(deltaText);
            if (deltaTokens < Math.min(jsonTokens, sentTokens)) {
              replacement = deltaText;
              sentTokens = deltaTokens;
              route = delta.kind === "unchanged" ? "delta_unchanged" : "delta_patch";
              contextHandle = entry.handle;
              chosen = true;
            }
          }
          if (
            !chosen &&
            st.config.lazyThresholdTokens > 0 &&
            jsonTokens >= st.config.lazyThresholdTokens &&
            extracted.rows.length >= st.config.lazyMinRows
          ) {
            const fresh = st.freshnessEnabled ? cardFreshnessLine(entry, st.refreshable(tool, argsKey)) : undefined;
            const lazyText = cand.kept + formatLazyHandle(entry, st.config.mode, pagedArgs, fresh) + (cand.tail ? "\n" + cand.tail : "");
            const lazyTokens = countTokens(lazyText);
            if (lazyTokens < Math.min(jsonTokens, sentTokens)) {
              replacement = lazyText;
              sentTokens = lazyTokens;
              route = "lazy_handle";
              contextHandle = entry.handle;
            }
          }
        }
        }
      }

      if (rec) {
        if (tableRows < 0) tableRows = jsonTokens >= 1000 ? extractRows(value)?.rows.length ?? 0 : 0;
        const r: RouteDecision = sentTokens >= jsonTokens ? "json" : route;
        rec.measured++;
        rec.jsonTokens += jsonTokens;
        rec.sentTokens += Math.min(jsonTokens, sentTokens);
        rec.plainTokens += plainTokens;
        rec.routes[r] = (rec.routes[r] ?? 0) + 1;
        if (jsonTokens > rec.maxTokens) { rec.maxTokens = jsonTokens; rec.maxRows = tableRows; }
      }
      if (contextHandle && sentTokens < jsonTokens) {
        st.handleTools.delete(contextHandle);
        st.handleTools.set(contextHandle, tool);
        if (st.handleTools.size > 4096) st.handleTools.delete(st.handleTools.keys().next().value as string);
      }
      if (sentTokens >= jsonTokens) {
        st.routes.json++;
        continue;
      }
      st.routes[route]++;
      const jdogoTokens = route === "jdogo" ? countTokens(jdogo) : sentTokens;
      const instructionTokens = route === "jdogo" ? sentTokens - jdogoTokens : 0;
      const savedTokens = jsonTokens - sentTokens;
      stats.rewrittenBlocks++;
      stats.jsonTokens += jsonTokens;
      stats.jdogoTokensWithInstruction += sentTokens;
      stats.savedTokens += savedTokens;
      rewrittenAny = true;
      if (!st.config.dryRun) {
        const extraMeta = st.adaptiveEnabled
          ? `,"route":${JSON.stringify(route)}${contextHandle ? `,"handle":${JSON.stringify(contextHandle)}` : ""}`
          : "";
        edits.push({
          index: i, text: replacement, original,
          meta: `{"jsonTokens":${jsonTokens},"jdogoTokens":${jdogoTokens},"instructionTokens":${instructionTokens},"savedTokens":${savedTokens},"tokenizer":${JSON.stringify(st.config.tokenizer)}${cand.source ? `,"source":${JSON.stringify(cand.source)}` : ""}${cutTo ? `,"rows":${(value as unknown[]).length},"sentRows":${cutTo}` : ""}${extraMeta}}`,
        });
      }
    }
    if (rewrittenAny && edits.length) {
      // Rule 3.9: a server may send a block's text again as a string member of result.structuredContent (the
      // filesystem server: {"content": text}), and some clients show the model that copy only. Such a member
      // gets the block's new text; any other structuredContent is kept as it is.
      const copies: CopyEdit[] = [];
      const structured = get(result, "structuredContent");
      if (isObject(structured)) {
        structured.members.forEach(([, v], index) => {
          if (typeof v !== "string") return;
          const e = edits.find((x) => x.original === v);
          if (e) copies.push({ index, text: e.text });
        });
      }
      const spliced = splice(line, edits, copies);
      return spliced ?? line;
    }
    return line;
  } catch {
    return line;
  } finally {
    if (rec && st.recorder) st.recorder.write(rec);
  }
}

function countTokensSafe(s: string): number {
  try { return countTokens(s); } catch { return Math.ceil(s.length / 4); }
}

// ------------------------------------------------------------------ what a block holds (rules 3.1, 3.7, 3.8)

/** At most this many lines of text before the JSON are kept (rule 3.8)... */
export const MAX_KEPT_LINES = 3;
/** ...and at most this many characters, line breaks included. */
export const MAX_KEPT_CHARS = 1000;

export interface Candidate { json: Json; kept: string; source?: "python" | "lines" | "part"; tail?: string }

/** Rule 3.10: at most this many places in the text are tried as the first whole row of a part of an array. */
export const MAX_PART_STARTS = 64;
/** ...and the cut text kept before the rows, and after them, is at most this long: a cut row can be as long as a row. */
export const MAX_PART_KEPT_CHARS = 4000;
/** What the instruction says about a table that holds all rows, and what it says about a part (rule 3.10). */
const allRows = (n: number) => "all " + n + " rows (the complete result; nothing was left out)";
const partRows = (n: number) => n + " rows (one part of a larger result; the rows before or after it are not in this table)";

/**
 * Rule 3.11: the line after the last row of a table, or "" when the instruction does not count the rows (fewer than
 * two rows, or a value that is not an array of rows). A model that cannot count 200 lines by eye sees where they end.
 */
function endMark(instruction: string, cand: Candidate): string {
  if (!Array.isArray(cand.json)) return "";
  const n = cand.json.length;
  if (cand.source === "part") return instruction.includes(partRows(n)) ? "\n(end of this part: " + n + " rows)" : "";
  return instruction.includes(allRows(n)) ? "\n(end of the table: " + n + " rows)" : "";
}

/** The instruction for a part of an array: the count text changed, or undefined when it is not there exactly once. */
export function partInstruction(instruction: string, rows: number): string | undefined {
  const a = allRows(rows);
  const i = instruction.indexOf(a);
  if (i < 0 || instruction.indexOf(a, i + 1) >= 0) return undefined;
  return instruction.slice(0, i) + partRows(rows) + instruction.slice(i + a.length);
}

/** What the instruction says about a table cut to its first k of n rows (rule 3.12), whole result and part. */
const cutRows = (k: number, n: number, lines: string) => "the first " + k + " of " + n + " rows (the result was cut to fit a size limit; rows "
  + (k + 1) + " to " + n + " are not in this table: ask the tool for a smaller part to read them" + lines + ")";
const cutPartRows = (k: number, n: number) => "the first " + k + " of " + n
  + " rows of one part of a larger result (cut to fit a size limit; the other rows of this part, and the rows before or after it, are not in this table)";

/**
 * Rule 3.12: the first rows of a table that is longer than config.maxResultChars, as many as fit, with an instruction
 * that says how many rows there are and which are missing. A client that refuses a long result shows the model an
 * error and none of the data (Claude Code, above about 50,000 characters); the model then asks for parts without knowing how
 * large a part may be. Undefined when fewer than two rows fit: the result then goes out whole.
 */
function cutToFit(config: ProxyConfig, cand: Candidate, rows: unknown[], original: string): { text: string; jdogo: string; rows: number } | undefined {
  const n = rows.length;
  const build = (k: number): { text: string; jdogo: string } | undefined => {
    const first = rows.slice(0, k);
    let j: string;
    try {
      j = config.mode === "compact" ? encode(first) : encodeVerbatim(first);
      if (!j || !sameValue(first, decode(j))) return undefined;
    } catch {
      return undefined;
    }
    const ins = instructionFor(j);
    const a = allRows(k);
    const i = ins.indexOf(a);
    if (i < 0 || ins.indexOf(a, i + 1) >= 0) return undefined;
    const said = cand.source === "part" ? cutPartRows(k, n) : cutRows(k, n, cand.source === undefined ? lineNote(original, k) : "");
    return { text: cand.kept + ins.slice(0, i) + said + ins.slice(i + a.length) + "\n" + j, jdogo: j };
  };
  let lo = 2, hi = n - 1;
  let best: { text: string; jdogo: string; rows: number } | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = build(mid);
    if (b && b.text.length <= config.maxResultChars) {
      best = { ...b, rows: mid };
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

/**
 * Where the first k rows end in the original text, for a model that asks the server for parts by line: "; in the
 * original text of T lines, these rows are lines 1 to L". Empty when the text is not an array of objects written
 * over several lines each.
 */
export function lineNote(t: string, k: number): string {
  let i = 0;
  while (i < t.length && isWs(t[i])) i++;
  if (t[i] !== "[") return "";
  i++;
  for (let r = 0; r < k; r++) {
    while (i < t.length && (isWs(t[i]) || t[i] === ",")) i++;
    if (t[i] !== "{") return "";
    i = objectEnd(t, i);
    if (i < 0) return "";
  }
  const count = (end: number) => {
    let c = 1;
    for (let j = 0; j < end; j++) if (t[j] === "\n") c++;
    return c;
  };
  let end = t.length;
  while (end > 0 && isWs(t[end - 1])) end--;
  const last = count(i);
  if (last < 2 * k) return "";
  return "; in the original text of " + count(end) + " lines, these rows are lines 1 to " + last;
}

const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";

/** The index after the object that starts at i (strings and nesting followed, nothing else checked), or -1 when it does not end. */
function objectEnd(t: string, i: number): number {
  let depth = 0;
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    if (c === '"') {
      for (j++; j < t.length && t[j] !== '"'; j++) if (t[j] === "\\") j++;
      if (j >= t.length) return -1;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (--depth === 0) return j + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * Rule 3.10: a part of a JSON array of objects, as a server gives it when it cuts its output by lines or characters
 * (the filesystem server's head and tail, the fetch server's pages). Whole rows are found between an incomplete
 * start and an incomplete end; both stay as they came (kept and tail, each at most MAX_PART_KEPT_CHARS).
 */
function part(text: string): Candidate | undefined {
  let tried = 0;
  let prev = ""; // the last character before j that is not white space
  for (let j = 0; j < text.length && j <= MAX_PART_KEPT_CHARS && tried < MAX_PART_STARTS; j++) {
    const c = text[j];
    if (isWs(c)) continue;
    if (c === "{" && (prev === "" || prev === "," || prev === "[")) {
      tried++;
      const rows: Json[] = [];
      let at = j, last = j;
      for (;;) {
        const end = objectEnd(text, at);
        if (end < 0) break;
        let v: Json;
        try {
          v = parseJson(text.slice(at, end));
        } catch {
          break;
        }
        rows.push(v);
        last = end;
        let k = end;
        while (k < text.length && isWs(text[k])) k++;
        if (text[k] !== ",") break;
        k++;
        while (k < text.length && isWs(text[k])) k++;
        if (text[k] !== "{") break;
        at = k;
      }
      let close = last;
      while (close < text.length && isWs(text[close])) close++;
      if (prev === "[" && text[close] === "]") {
        // The array that opens before this row closes after the last one: it is whole, not a part. It is a
        // list inside a cut row, or the whole value with text after it (rule 3.1). The search goes on after it.
        j = close;
        prev = "]";
        continue;
      }
      let endOfText = text.length;
      while (endOfText > 0 && isWs(text[endOfText - 1])) endOfText--;
      // An array that opens before this row and closes at the end of the text, with a row in it that is not
      // rewritable (a duplicate key), is whole too: the block stays as it came.
      if (prev === "[" && text[endOfText - 1] === "]") return undefined;
      if (rows.length >= 2 && text.length - last <= MAX_PART_KEPT_CHARS) {
        return { json: rows, kept: text.slice(0, j), source: "part", tail: text.slice(last) };
      }
    }
    prev = c;
  }
  return undefined;
}

/** The text as a JSON object or array with no duplicate key and nothing after it, or undefined. */
function container(text: string): Json | undefined {
  try {
    const v = parseJson(text);
    return isObject(v) || Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The JSON object or array a text block holds, or undefined: the text itself as JSON (rule 3.1); the text as a
 * Python literal (rule 3.7, source "python"); or one to MAX_KEPT_LINES lines of text, none starting with '[' or
 * '{', then JSON that runs to the end of the text (rule 3.8, source "lines"). Nothing may follow the value.
 */
export function candidate(text: string): Candidate | undefined {
  let n = container(text);
  if (n !== undefined) return { json: n, kept: "" };
  const py = pythonToJson(text);
  if (py !== null) {
    n = container(py);
    if (n !== undefined) return { json: n, kept: "", source: "python" };
  }
  let start = 0;
  for (let k = 1; k <= MAX_KEPT_LINES; k++) {
    const nl = text.indexOf("\n", start);
    if (nl < 0) return undefined;
    const first = start < text.length ? text[start] : "";
    if (first === "[" || first === "{") return undefined; // a line that starts like JSON is not text to keep
    start = nl + 1;
    if (start > MAX_PART_KEPT_CHARS) return undefined;
    const next = start < text.length ? text[start] : "";
    if (next === "[" || next === "{") {
      n = container(text.slice(start));
      if (n !== undefined) return { json: n, kept: text.slice(0, start), source: "lines" };
    }
  }
  return undefined;
}

/** candidate(), then a part of an array (rule 3.10) when the text is none of those. */
export function candidateOrPart(text: string): Candidate | undefined {
  return candidate(text) ?? part(text);
}

// ------------------------------------------------------------------ splice (rule 3.4)

interface Member { key: string; start: number; end: number }

/** A member of result.structuredContent that repeats a rewritten block's text (rule 3.9): its position and the new text. */
interface CopyEdit { index: number; text: string }

function splice(s: string, edits: BlockEdit[], copies: CopyEdit[] = []): string | null {
  try {
    const ws = (i: number) => { while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++; return i; };
    const skip = (i: number): number => {
      const c = s[i];
      if (c === '"') {
        let j = i + 1;
        for (;;) {
          const d = s[j];
          if (d === "\\") j += 2;
          else if (d === '"') return j + 1;
          else j++;
        }
      }
      if (c === "{" || c === "[") {
        const close = c === "{" ? "}" : "]";
        let j = ws(i + 1);
        if (s[j] === close) return j + 1;
        for (;;) {
          if (c === "{") {
            j = ws(skip(j));
            if (s[j] !== ":") throw new Error("expected :");
            j = ws(j + 1);
          }
          j = ws(skip(j));
          if (s[j] === ",") { j = ws(j + 1); continue; }
          if (s[j] === close) return j + 1;
          throw new Error("bad container");
        }
      }
      let j = i;
      while (j < s.length && "{}[],: \t\r\n".indexOf(s[j]) < 0) j++;
      if (j === i) throw new Error("empty value");
      return j;
    };
    const members = (i: number): Member[] => {
      if (s[i] !== "{") throw new Error("not an object");
      const out: Member[] = [];
      i = ws(i + 1);
      if (s[i] === "}") return out;
      for (;;) {
        const keyEnd = skip(i);
        const key = JSON.parse(s.slice(i, keyEnd)) as string;
        i = ws(keyEnd);
        if (s[i] !== ":") throw new Error("expected :");
        const vs = ws(i + 1), ve = skip(vs);
        out.push({ key, start: vs, end: ve });
        i = ws(ve);
        if (s[i] === ",") { i = ws(i + 1); continue; }
        if (s[i] === "}") return out;
        throw new Error("expected , or }");
      }
    };
    const elements = (i: number): [number, number][] => {
      if (s[i] !== "[") throw new Error("not an array");
      const out: [number, number][] = [];
      i = ws(i + 1);
      if (s[i] === "]") return out;
      for (;;) {
        const end = skip(i);
        out.push([i, end]);
        i = ws(end);
        if (s[i] === ",") { i = ws(i + 1); continue; }
        if (s[i] === "]") return out;
        throw new Error("expected , or ]");
      }
    };
    const find = (ms: Member[], k: string) => ms.find((m) => m.key === k);
    const need = (ms: Member[], k: string) => { const m = find(ms, k); if (!m) throw new Error("no " + k); return m; };

    const result = need(members(ws(0)), "result");
    const resultMembers = members(result.start);
    const content = need(resultMembers, "content");
    const els = elements(content.start);
    const ops: [number, number, string][] = [];
    for (const e of edits) {
      const [start, end] = els[e.index];
      const ms = members(start);
      const text = need(ms, "text");
      const meta = find(ms, "_meta");
      ops.push([text.start, text.end, JSON.stringify(e.text)]);
      if (meta && s[meta.start] === "{") {
        const close = meta.end - 1;
        ops.push([close, close, (members(meta.start).length ? "," : "") + '"jdogo":' + e.meta]);
      } else if (meta) {
        ops.push([meta.start, meta.end, '{"jdogo":' + e.meta + "}"]);
      } else {
        ops.push([end - 1, end - 1, ',"_meta":{"jdogo":' + e.meta + "}"]);
      }
    }
    if (copies.length) {
      const sm = members(need(resultMembers, "structuredContent").start);
      for (const c of copies) {
        const m = sm[c.index];
        if (s[m.start] !== '"') throw new Error("not a string");
        ops.push([m.start, m.end, JSON.stringify(c.text)]);
      }
    }
    ops.sort((a, b) => b[0] - a[0]);
    let out = s;
    for (const [a, b, ins] of ops) out = out.slice(0, a) + ins + out.slice(b);
    return out;
  } catch {
    return null;
  }
}

/**
 * Rule 5.1: the response to initialize with result.instructions set to text, every other byte kept. The value is
 * replaced when the member exists; otherwise the member is added as the last one of result.
 */
function spliceNote(s: string, text: string, exists: boolean, emptyResult: boolean): string | null {
  try {
    const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
    const ws = (i: number) => { while (i < s.length && isSpace(s[i])) i++; return i; };
    const str = (i: number) => { // the index after the string that starts at i
      if (s[i] !== '"') throw new Error("not a string");
      for (i++; s[i] !== '"'; i++) { if (i >= s.length) throw new Error("open string"); if (s[i] === "\\") i++; }
      return i + 1;
    };
    const value = (i: number): number => { // the index after the value that starts at i
      if (s[i] === '"') return str(i);
      if (s[i] === "{" || s[i] === "[") { const e = objectEnd(s, i); if (e < 0) throw new Error("open value"); return e; }
      let j = i;
      while (j < s.length && "{}[],:".indexOf(s[j]) < 0 && !isSpace(s[j])) j++;
      if (j === i) throw new Error("empty value");
      return j;
    };
    const member = (obj: number, key: string): [number, number, number] => { // value start, value end, object end
      if (s[obj] !== "{") throw new Error("not an object");
      let i = ws(obj + 1);
      let found: [number, number] | undefined;
      while (s[i] !== "}") {
        const ke = str(i);
        const k = JSON.parse(s.slice(i, ke)) as string;
        i = ws(ke);
        if (s[i] !== ":") throw new Error("expected :");
        const vs = ws(i + 1), ve = value(vs);
        if (k === key) found = [vs, ve];
        i = ws(ve);
        if (s[i] === ",") i = ws(i + 1);
        else if (s[i] !== "}") throw new Error("expected , or }");
      }
      return found ? [found[0], found[1], i] : [-1, -1, i];
    };
    const [rs] = member(ws(0), "result");
    if (rs < 0) return null;
    const [vs, ve, close] = member(rs, "instructions");
    if (exists) return vs < 0 ? null : s.slice(0, vs) + JSON.stringify(text) + s.slice(ve);
    if (vs >= 0) return null;
    return s.slice(0, close) + (emptyResult ? "" : ",") + '"instructions":' + JSON.stringify(text) + s.slice(close);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ messages as bytes (rule 1.1)

const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

export function terminatorLength(m: Uint8Array): number {
  const n = m.length;
  if (n > 0 && m[n - 1] === 0x0a) return n > 1 && m[n - 2] === 0x0d ? 2 : 1;
  return 0;
}

function strictText(m: Uint8Array, len: number): string | null {
  try {
    return utf8.decode(m.subarray(0, len));
  } catch {
    return null;
  }
}

/** One server message: the same bytes unless a tools/call result was rewritten, keeping its terminator. */
export function rewriteServerMessage(st: ProxyState, message: Uint8Array): Uint8Array {
  const term = terminatorLength(message);
  const text = strictText(message, message.length - term);
  if (text === null) return message;
  const out = rewriteServerLine(st, text);
  if (out === text) return message;
  const body = enc.encode(out);
  const res = new Uint8Array(body.length + term);
  res.set(body);
  res.set(message.subarray(message.length - term), body.length);
  return res;
}

const TOOLS_CALL = enc.encode("tools/call");
const TOOLS_LIST = enc.encode("tools/list");
const CANCELLED = enc.encode("notifications/cancelled");
const INITIALIZE = enc.encode("initialize");
const LIST_CHANGED = enc.encode("notifications/tools/list_changed");

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

/** Notes a client message; the message itself is always forwarded as received. */
export function trackClientMessage(st: ProxyState, message: Uint8Array): void {
  if (
    !contains(message, TOOLS_CALL) &&
    !(st.adaptiveEnabled && contains(message, TOOLS_LIST)) &&
    !contains(message, CANCELLED) &&
    !contains(message, INITIALIZE)
  ) return;
  const text = strictText(message, message.length - terminatorLength(message));
  if (text !== null) trackClientLine(st, text);
}

/**
 * JDogo 4.0: intercepts virtual tool calls at the byte-frame level, preserving line terminator.
 * Returns response bytes if handled directly by the proxy, or null to forward to upstream server.
 */
export function interceptClientMessage(st: ProxyState, message: Uint8Array): Uint8Array | null {
  if (!st.adaptiveEnabled || st.config.dryRun || !contains(message, TOOLS_CALL)) return null;
  const term = terminatorLength(message);
  const text = strictText(message, message.length - term);
  if (text === null) return null;
  const reply = interceptClientLine(st, text);
  if (reply === null) return null;
  const body = enc.encode(reply);
  const termBytes = term > 0 ? message.subarray(message.length - term) : enc.encode("\n");
  const out = new Uint8Array(body.length + termBytes.length);
  out.set(body);
  out.set(termBytes, body.length);
  return out;
}

function withTerminator(text: string, message: Uint8Array): Uint8Array {
  const term = terminatorLength(message);
  const body = enc.encode(text);
  const termBytes = term > 0 ? message.subarray(message.length - term) : enc.encode("\n");
  const out = new Uint8Array(body.length + termBytes.length);
  out.set(body);
  out.set(termBytes, body.length);
  return out;
}

/** Byte-level routeClientLine: an answer for the client, a call for the server, or null to forward the message. */
export function routeClientMessage(st: ProxyState, message: Uint8Array): { toClient?: Uint8Array; toServer?: Uint8Array; absorbed?: true } | null {
  if (!st.adaptiveEnabled || st.config.dryRun || !contains(message, TOOLS_CALL)) return null;
  const text = strictText(message, message.length - terminatorLength(message));
  if (text === null) return null;
  const r = routeClientLine(st, text);
  if (!r) return null;
  if (r.upstream !== undefined) return { toServer: withTerminator(r.upstream, message) };
  if (r.reply !== undefined) return { toClient: withTerminator(r.reply, message) };
  if (r.absorbed) return { absorbed: true };
  return null;
}

/** Byte-level routeServerLine: the bytes for the client, or null to send nothing. */
export function routeServerMessage(st: ProxyState, message: Uint8Array): Uint8Array | null {
  if (st.refreshVerdicts.size > 0 && contains(message, LIST_CHANGED)) {
    const t = strictText(message, message.length - terminatorLength(message));
    if (t !== null) noteServerNotification(st, t);
  }
  if (st.refreshes.size === 0 && st.lateRefreshIds.size === 0) return rewriteServerMessage(st, message);
  const term = terminatorLength(message);
  const text = strictText(message, message.length - term);
  if (text === null) return message;
  const out = routeServerLine(st, text);
  if (out === null) return null;
  if (out === text) return message;
  return withTerminator(out, message);
}

/** Byte-level expireRefreshes. */
export function expireRefreshMessages(st: ProxyState): Uint8Array[] {
  return expireRefreshes(st).map((t) => enc.encode(t + "\n"));
}

export type { JsonObject };
export { VIRTUAL_TOOLS, VIRTUAL_TOOL_NAMES } from "./context";
export type { ContextEntry, DeltaDiff, RouteDecision, RouteMetrics } from "./context";
