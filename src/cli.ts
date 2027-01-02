#!/usr/bin/env node
// npx @jdogo/mcp-proxy [options] -- <server command> [args...]
// Same options, rules and report as the Java proxy (java -jar jdogo-cli.jar mcp proxy).
import { readFileSync, writeFileSync } from "fs";
import { spawnServer } from "./spawn";
import {
  DEFAULT_MAX_BLOCK_CHARS, DEFAULT_MAX_FRAME_BYTES, DEFAULT_MAX_PENDING_CALLS, DEFAULT_PENDING_TTL_MILLIS,
  ProxyConfig, ProxyState, defaultConfig, routeClientMessage, routeServerMessage, expireRefreshMessages, trackClientMessage,
  DEFAULT_REFRESH_TIMEOUT_MILLIS,
} from "./proxy";
import { DEFAULT_ADAPTIVE_LAZY_THRESHOLD_TOKENS, DEFAULT_LAZY_MIN_ROWS, SESSION_ID_RE } from "./context";
import { runInitCli } from "./init";
import { runLens } from "./lens";
import { EndEvent, Recorder, SessionEvent, defaultRecordPath, proxyVersion, serverNameFromCommand } from "./record";
import { runReport } from "./report";
import { runDoctor } from "./doctor";
import { setEncoding } from "./tokens";
import { summarizeRefreshEvents } from "./freshness";

const HELP = `JDogo MCP Optimization Proxy
Usage:
  npx @jdogo/mcp-proxy [options] -- <server command> [args...]
  npx @jdogo/mcp-proxy init --client <claude-desktop|cursor|codex> [options]
  npx @jdogo/mcp-proxy lens --root <folder> [options]   (an MCP server over CSV/TSV/JSON/JSONL files; lens --help)
  npx @jdogo/mcp-proxy unwrap --client <claude-desktop|cursor|codex> [options]
  npx @jdogo/mcp-proxy report [options]   (what the proxy did, from the usage record; report --help)
  npx @jdogo/mcp-proxy doctor [options]   (checks the setup and advises from the record; doctor --help)
  npx @jdogo/mcp-proxy --version   (the proxy version and the jdogo version it uses)

Options:
  --min-chars <N>                Smallest JSON text to consider (default: 2000)
  --exclude <a,b>                Tool names never rewritten
  --mode <readable|compact>      readable (default): every value in full, best for models;
                                 compact: smallest, values as prefixes, differences, dictionaries
  --encoding <o200k_base|cl100k_base> Tokenizer encoding (default: o200k_base)
  --report                       Print tool savings report to stderr on exit
  --dry-run                      Measure and report but forward everything unchanged
  --no-session-note              Do not add the note about JDogo to the server's instructions
  --end-mark                     End each table with a line that gives its row count
  --max-result-chars <N>         Longest text sent for one result; a longer table is cut to its
                                 first rows and says so (default: 0, no limit)
  --max-frame-bytes <N>          Messages longer than this pass through unparsed (default: ${DEFAULT_MAX_FRAME_BYTES})
  --max-block-chars <N>          Text blocks longer than this are never rewritten (default: ${DEFAULT_MAX_BLOCK_CHARS})
  --max-pending <N>              Most tool calls awaiting a response (default: ${DEFAULT_MAX_PENDING_CALLS})
  --pending-ttl-seconds <N>      Responses later than this pass through unchanged (default: ${DEFAULT_PENDING_TTL_MILLIS / 1000})
  --adaptive                     Enable JDogo 4.0 Adaptive Engine (lazy handles >= ${DEFAULT_ADAPTIVE_LAZY_THRESHOLD_TOKENS} tokens + delta sync)
  --lazy-threshold <N>           Offload tabular results >= N JSON tokens to a Lazy Context Handle (default: 0, off)
  --lazy-min-rows <N>            Minimum rows required for a Lazy Context Handle (default: ${DEFAULT_LAZY_MIN_ROWS})
  --delta-sync                   Enable cross-turn Delta Sync (UNCHANGED / typed row patches)
  --freshness-info               Experimental: handle answers say which snapshot they use, when it was observed,
                                 and that it is not live
  --refresh-tools <a,b>          Experimental: tools the proxy may call again, with the client's own arguments,
                                 when jdogo_ctx asks for freshness "latest" or "max_age" (implies --freshness-info)
  --refresh-timeout-seconds <N>  How long a refresh may take before the answer uses the retained snapshot (default: 30)
  --refresh-policy <t=max_age:S,...>
                                 Experimental: the proxy refreshes these tools itself before a jdogo_ctx answer when
                                 the last source observation is older than S seconds; explicit historical queries are
                                 kept (each tool must be in --refresh-tools)
  --refresh-rate-limit <N>       Most refreshes per tool per minute with --refresh-policy (default: 6)
  --refresh-read-only <a,b>      Your confirmation that repeating these tools is safe (they only read data).
                                 Required for every tool in --refresh-tools, whatever the server declares; a tool
                                 the server marks as writing or destructive is never refreshed
  --clock-file <path>            Tests and benchmarks only: read the clock for data ages from this file
                                 (milliseconds since 1970); never in production
  --context-dir <path>           Keep context handles on disk (files 0600, oldest evicted past --context-max-mb)
  --session-id <id>              Session for context handles; give the same id with --context-dir to reload
                                 handles after a restart (default: a new random id per process)
  --context-max-mb <N>           Most disk space for this proxy's own persisted handles in MiB (default: 128)
  --price-per-m <N>              USD per 1M input tokens for Insights savings report (default: 3.00)
  --insights-json <path>         Write structured JDogo Insights JSON telemetry to file on exit
  --record [path]                Append one line per tool call to a local usage record for \`report\` and
                                 \`doctor\`: tool names, token counts, routes, check outcomes, no payloads
                                 (default path: ${defaultRecordPath()})
  --name <label>                 The server's name in the record (default: taken from the command)
  --                             Command separator (required; child command follows)

Token counts use OpenAI's tokenizers. For other models (Claude, Gemini, ...) they are estimates:
the savings are real, the exact numbers differ.
`;

export interface Parsed { config: ProxyConfig; report: boolean; insightsJson?: string; record?: string; name?: string; clockFile?: string; command: string[] }

/** Parses the options; prints help or an error to stderr and returns null when the proxy should not start. */
export function parseArgs(args: string[], err: (s: string) => void = (s) => process.stderr.write(s)): Parsed | null {
  if (args.some((a) => a === "-h" || a === "--help" || a === "help") && !args.includes("--")) { err(HELP); return null; }
  const sep = args.indexOf("--");
  if (sep === -1 || sep === args.length - 1) {
    err("Error: Missing target server command separator '--'.\nUsage: npx @jdogo/mcp-proxy [options] -- <server command> [args...]\n");
    return null;
  }
  const cfg = defaultConfig();
  let report = false;
  let insightsJson: string | undefined;
  let record: string | undefined;
  let nameOpt: string | undefined;
  let clockFile: string | undefined;
  let readOnlyTools: string[] | undefined;
  let policyText: string | undefined;
  const value = (i: number, name: string): [string, number] | null => {
    const a = args[i];
    if (a.includes("=")) return [a.slice(a.indexOf("=") + 1), i];
    if (i + 1 < sep) return [args[i + 1], i + 1];
    err(`Error: Missing value for ${name}\n`);
    return null;
  };
  for (let i = 0; i < sep; i++) {
    const a = args[i];
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (name === "--min-chars") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (!/^-?\d+$/.test(v[0])) { err(`Error: Invalid number for --min-chars: ${v[0]}\n`); return null; }
      cfg.minChars = Number(v[0]);
    } else if (name === "--max-result-chars") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (!/^\d+$/.test(v[0])) { err(`Error: Invalid number for --max-result-chars: ${v[0]}\n`); return null; }
      cfg.maxResultChars = Number(v[0]);
    } else if (name === "--exclude") {
      const v = value(i, name); if (!v) return null; i = v[1];
      for (const t of v[0].split(",")) if (t.trim()) cfg.exclude.add(t.trim());
    } else if (name === "--mode") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (v[0] !== "readable" && v[0] !== "compact") { err(`Error: Unsupported mode: ${v[0]} (expected readable or compact)\n`); return null; }
      cfg.mode = v[0];
    } else if (name === "--encoding") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const e = v[0].toLowerCase();
      if (e !== "o200k_base" && e !== "cl100k_base") { err(`Error: Unsupported encoding: ${v[0]} (expected o200k_base or cl100k_base)\n`); return null; }
      cfg.tokenizer = e;
    } else if (["--max-frame-bytes", "--max-block-chars", "--max-pending", "--pending-ttl-seconds"].includes(name)) {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = /^\d+$/.test(v[0]) ? Number(v[0]) : -1;
      if (n <= 0 || n > 2147483647) { err(`Error: ${name} needs a positive whole number: ${v[0]}\n`); return null; }
      if (name === "--max-frame-bytes") cfg.maxFrameBytes = n;
      else if (name === "--max-block-chars") cfg.maxBlockChars = n;
      else if (name === "--max-pending") cfg.maxPendingCalls = n;
      else cfg.pendingTtlMillis = n * 1000;
    } else if (a === "--report") report = true;
    else if (a === "--dry-run") cfg.dryRun = true;
    else if (a === "--no-session-note") cfg.sessionNote = false;
    else if (a === "--end-mark") cfg.endMark = true;
    else if (a === "--adaptive") {
      if (cfg.lazyThresholdTokens === 0) cfg.lazyThresholdTokens = DEFAULT_ADAPTIVE_LAZY_THRESHOLD_TOKENS;
      cfg.deltaSync = true;
    } else if (a === "--delta-sync") cfg.deltaSync = true;
    else if (a === "--freshness-info") cfg.freshnessInfo = true;
    else if (name === "--refresh-tools") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const tools = v[0].split(",").map((t) => t.trim()).filter(Boolean);
      if (tools.length === 0 || !tools.every((t) => /^[\w.\/:-]{1,128}$/.test(t))) { err(`Error: --refresh-tools needs a comma-separated list of tool names: ${v[0]}\n`); return null; }
      cfg.refreshTools = new Set(tools);
      cfg.freshnessInfo = true;
    } else if (name === "--refresh-read-only") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const tools = v[0].split(",").map((t) => t.trim()).filter(Boolean);
      if (tools.length === 0 || !tools.every((t) => /^[\w.\/:-]{1,128}$/.test(t))) { err(`Error: --refresh-read-only needs a comma-separated list of tool names: ${v[0]}\n`); return null; }
      readOnlyTools = tools;
    } else if (name === "--refresh-timeout-seconds") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = /^\d+$/.test(v[0]) ? Number(v[0]) : -1;
      if (n <= 0 || n > 600) { err(`Error: --refresh-timeout-seconds needs a whole number from 1 to 600: ${v[0]}\n`); return null; }
      cfg.refreshTimeoutMillis = n * 1000;
    } else if (name === "--refresh-policy") {
      const v = value(i, name); if (!v) return null; i = v[1];
      policyText = v[0];
    } else if (name === "--refresh-rate-limit") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = /^\d+$/.test(v[0]) ? Number(v[0]) : -1;
      if (n <= 0 || n > 1000) { err(`Error: --refresh-rate-limit needs a whole number from 1 to 1000: ${v[0]}\n`); return null; }
      cfg.refreshRateLimit = n;
    } else if (name === "--clock-file") {
      const v = value(i, name); if (!v) return null; i = v[1];
      clockFile = v[0];
    }
    else if (name === "--lazy-threshold") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (!/^\d+$/.test(v[0])) { err(`Error: Invalid number for --lazy-threshold: ${v[0]}\n`); return null; }
      cfg.lazyThresholdTokens = Number(v[0]);
    } else if (name === "--lazy-min-rows") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = /^\d+$/.test(v[0]) ? Number(v[0]) : -1;
      if (n <= 0) { err(`Error: --lazy-min-rows needs a positive whole number: ${v[0]}\n`); return null; }
      cfg.lazyMinRows = n;
    } else if (name === "--price-per-m") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = Number(v[0]);
      if (!Number.isFinite(n) || n < 0) { err(`Error: Invalid number for --price-per-m: ${v[0]}\n`); return null; }
      cfg.pricePerMillionTokens = n;
    } else if (name === "--insights-json") {
      const v = value(i, name); if (!v) return null; i = v[1];
      insightsJson = v[0];
    } else if (name === "--record") {
      // the path is optional: a bare --record (followed by another option or by --) uses the default file
      if (a.includes("=")) record = a.slice(a.indexOf("=") + 1);
      else if (i + 1 < sep && !args[i + 1].startsWith("--")) record = args[++i];
      else record = defaultRecordPath();
      if (!record) { err("Error: Missing value for --record\n"); return null; }
    } else if (name === "--name") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (!/^[\w.@/:+-]{1,80}$/.test(v[0])) { err(`Error: --name must be 1-80 letters, digits or . _ @ / : + -: ${v[0]}\n`); return null; }
      nameOpt = v[0];
    } else if (name === "--context-dir") {
      const v = value(i, name); if (!v) return null; i = v[1];
      cfg.contextDir = v[0];
    } else if (name === "--session-id") {
      const v = value(i, name); if (!v) return null; i = v[1];
      if (!SESSION_ID_RE.test(v[0])) { err(`Error: --session-id must be 1-64 letters, digits, '.', '_' or '-': ${v[0]}\n`); return null; }
      cfg.sessionId = v[0];
    } else if (name === "--context-max-mb") {
      const v = value(i, name); if (!v) return null; i = v[1];
      const n = Number(v[0]);
      if (!Number.isFinite(n) || n <= 0) { err(`Error: --context-max-mb needs a positive number: ${v[0]}\n`); return null; }
      cfg.contextMaxDiskBytes = Math.floor(n * 1024 * 1024);
    } else if (a === "-h" || a === "--help" || a === "help") { err(HELP); return null; }
    else { err(`Error: Unknown proxy option: ${a}\n${HELP}`); return null; }
  }
  if (readOnlyTools) {
    for (const t of readOnlyTools) if (!cfg.refreshTools?.has(t)) { err(`Error: --refresh-read-only names ${t}, which is not in --refresh-tools\n`); return null; }
    cfg.refreshReadOnly = new Set(readOnlyTools);
  }
  if (cfg.refreshTools) {
    const unconfirmed = [...cfg.refreshTools].filter((t) => !cfg.refreshReadOnly?.has(t));
    if (unconfirmed.length) {
      err(`Error: confirm that ${unconfirmed.join(", ")} only read data: add --refresh-read-only ${[...cfg.refreshTools].join(",")} (every tool in --refresh-tools must be confirmed; server annotations are not enough)\n`);
      return null;
    }
  }
  if (policyText !== undefined) {
    const policy = new Map<string, number>();
    for (const part of policyText.split(",").map((p) => p.trim()).filter(Boolean)) {
      const m = /^([\w.\/:-]{1,128})=max_age:(\d{1,6})$/.exec(part);
      if (!m) { err(`Error: --refresh-policy entries look like tool=max_age:SECONDS: ${part}\n`); return null; }
      if (!cfg.refreshTools?.has(m[1])) { err(`Error: --refresh-policy names ${m[1]}, which is not in --refresh-tools\n`); return null; }
      policy.set(m[1], Number(m[2]) * 1000);
    }
    if (policy.size === 0) { err("Error: --refresh-policy needs at least one tool=max_age:SECONDS\n"); return null; }
    cfg.refreshPolicy = policy;
  }
  return { config: cfg, report, insightsJson, record, name: nameOpt, clockFile, command: args.slice(sep + 1) };
}

/**
 * Splits a byte stream into messages at '\n' only, keeping every byte. A message longer than maxBytes is handed on
 * as it arrives, marked partial, and never parsed, so memory stays bounded (spec 2.4 rule 1.3).
 */
export class Framer {
  private buf: Buffer[] = [];
  private size = 0;
  private streaming = false;

  constructor(private readonly maxBytes: number, private readonly emit: (m: Buffer, partial: boolean) => void) {}

  push(chunk: Buffer): void {
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      const end = nl < 0 ? chunk.length : nl + 1;
      if (this.streaming) {
        this.emit(chunk.subarray(pos, end), true);
        if (nl >= 0) this.streaming = false;
        pos = end;
        continue;
      }
      if (this.size + (end - pos) > this.maxBytes) {
        this.buf.push(chunk.subarray(pos, end));
        this.emit(Buffer.concat(this.buf), true);
        this.buf = []; this.size = 0;
        this.streaming = nl < 0;
        pos = end;
        continue;
      }
      this.buf.push(chunk.subarray(pos, end));
      this.size += end - pos;
      pos = end;
      if (nl >= 0) {
        this.emit(Buffer.concat(this.buf), false);
        this.buf = []; this.size = 0;
      }
    }
  }

  end(): void {
    if (this.size > 0) this.emit(Buffer.concat(this.buf), false);
    this.buf = []; this.size = 0;
    this.streaming = false;
  }
}

const n0 = (x: number) => x.toLocaleString("en-US");
const pad = (s: string, w: number, left = false) => (left ? s.padEnd(w) : s.padStart(w));

/** Structured JDogo 4.0 Insights telemetry snapshot. */
export function insightsSummary(st: ProxyState): Record<string, unknown> {
  let calls = 0, rewrittenBlocks = 0, jsonTokens = 0, sentTokens = 0, savedTokens = 0;
  const tools: Record<string, unknown> = {};
  for (const [name, t] of st.tools.entries()) {
    tools[name] = { ...t, savedPct: t.jsonTokens > 0 ? Number(((t.savedTokens / t.jsonTokens) * 100).toFixed(2)) : 0 };
    calls += t.calls; rewrittenBlocks += t.rewrittenBlocks; jsonTokens += t.jsonTokens;
    sentTokens += t.jdogoTokensWithInstruction; savedTokens += t.savedTokens;
  }
  const savedUsd = Number(((savedTokens / 1_000_000) * st.config.pricePerMillionTokens).toFixed(6));
  return {
    engine: st.adaptiveEnabled ? "jdogo-4.0-adaptive" : "jdogo-3.2-spec-2.4",
    tokenizer: st.config.tokenizer,
    pricePerMillionTokens: st.config.pricePerMillionTokens,
    totals: {
      calls, rewrittenBlocks, jsonTokens, sentTokens, savedTokens,
      savedPct: jsonTokens > 0 ? Number(((savedTokens / jsonTokens) * 100).toFixed(2)) : 0,
      estimatedUsdSaved: savedUsd,
    },
    routes: { ...st.routes },
    cachedDatasets: st.context.size,
    ...(st.freshnessEnabled ? {
      freshness: {
        info: true,
        refreshTools: [...(st.config.refreshTools ?? [])],
        refreshes: { ...st.refreshStats },
        readOnlyGate: Object.fromEntries([...(st.config.refreshTools ?? [])].map((t) => [t, st.refreshVerdicts.get(t) ?? "not_listed_by_server"])),
        events: summarizeRefreshEvents(st.refreshEvents, st.refreshEventsDropped),
        ...(st.policyEnabled ? { policy: policySummary(st) } : {}),
      },
    } : {}),
    tools,
  };
}

/** D3 counters: refreshes by trigger, deduplicated and rate-limited asks, unchanged replies, bytes and latency. */
function policySummary(st: ProxyState): Record<string, unknown> {
  const { latencyMs, ...counts } = st.policyStats;
  const sorted = [...latencyMs].sort((a, b) => a - b);
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
  return {
    rules: Object.fromEntries([...(st.config.refreshPolicy ?? [])].map(([t, ms]) => [t, ms / 1000])),
    rateLimitPerMinute: st.config.refreshRateLimit ?? 6,
    ...counts,
    latency: { n: sorted.length, medianMs: at(0.5), p90Ms: at(0.9), maxMs: sorted.length ? sorted[sorted.length - 1] : null },
  };
}

/** Testing clock: milliseconds read from a file (a benchmark writes it between turns); the wall clock when unreadable. */
function fileClock(path: string): () => number {
  return () => {
    try {
      const n = Number(readFileSync(path, "utf8").trim());
      return Number.isFinite(n) && n > 0 ? n : Date.now();
    } catch {
      return Date.now();
    }
  };
}

/** The savings report, in the same format as the Java proxy's, plus JDogo 4.0 Adaptive Insights when enabled. */
export function report(st: ProxyState): string {
  const line = "-----------------------+----------+------------+--------------+-----------------+--------------+---------";
  const row = (tool: string, c: number, r: number, j: number, d: number, s: number) =>
    `${pad(tool, 22, true)} | ${pad(n0(c), 8)} | ${pad(n0(r), 10)} | ${pad(n0(j), 12)} | ${pad(n0(d), 15)} | ${pad(n0(s), 12)} | ${pad((j > 0 ? (s / j) * 100 : 0).toFixed(1), 7)}%`;
  const out = ["=== JDogo MCP Proxy Report ===", "Token columns cover the rewritten blocks only; other results passed through unchanged.",
    `${pad("Tool", 22, true)} | ${pad("Calls", 8)} | ${pad("Rewritten", 10)} | ${pad("JSON Tokens", 12)} | ${pad("JDogo + Instr", 15)} | ${pad("Saved Tokens", 12)} | ${pad("Saved %", 8)}`, line];
  let c = 0, r = 0, j = 0, d = 0, s = 0;
  for (const [tool, t] of [...st.tools.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out.push(row(tool, t.calls, t.rewrittenBlocks, t.jsonTokens, t.jdogoTokensWithInstruction, t.savedTokens));
    c += t.calls; r += t.rewrittenBlocks; j += t.jsonTokens; d += t.jdogoTokensWithInstruction; s += t.savedTokens;
  }
  out.push(line, row("Total", c, r, j, d, s));
  if (st.adaptiveEnabled) {
    const usd = ((s / 1_000_000) * st.config.pricePerMillionTokens).toFixed(4);
    out.push(
      `Adaptive routes: jdogo=${st.routes.jdogo}, lazy_handle=${st.routes.lazy_handle}, delta_unchanged=${st.routes.delta_unchanged}, delta_patch=${st.routes.delta_patch}, json_passthrough=${st.routes.json}`,
      `Deterministic offload: ${st.routes.virtualToolCalls} virtual tool calls (${st.routes.virtualQueryVerified} independently verified) | cached datasets: ${st.context.size} | est. saved: $${usd} (@ $${st.config.pricePerMillionTokens.toFixed(2)}/1M tokens)`,
    );
  }
  if (st.oversizedFrames + st.oversizedBlocks + st.expiredCalls + st.droppedCalls + st.cancelledCalls > 0) {
    out.push(`Passed through unchanged: ${st.oversizedFrames} oversized messages, ${st.oversizedBlocks} oversized blocks, ${st.expiredCalls} late responses, ${st.droppedCalls} dropped and ${st.cancelledCalls} cancelled calls`);
  }
  out.push("==============================");
  return out.join("\n") + "\n";
}

/** The first line a session writes to the usage record: how the proxy was set up (no command line, no paths). */
export function startEvent(st: ProxyState): SessionEvent {
  const c = st.config;
  return {
    t: "start", proxy: proxyVersion(), node: process.version, platform: `${process.platform} ${process.arch}`,
    adaptive: st.adaptiveEnabled, lazyThreshold: c.lazyThresholdTokens, deltaSync: c.deltaSync, dryRun: c.dryRun,
    mode: c.mode, tokenizer: c.tokenizer, minChars: c.minChars,
  };
}

export function endEvent(st: ProxyState): EndEvent {
  return {
    t: "end", oversizedFrames: st.oversizedFrames, oversizedBlocks: st.oversizedBlocks, expiredCalls: st.expiredCalls,
    droppedCalls: st.droppedCalls, cancelledCalls: st.cancelledCalls,
  };
}

/** "@jdogo/mcp-proxy 4.4.0 (jdogo 3.1.1)": the proxy and the jdogo it actually loads. */
export function versionLine(): string {
  let jdogo = "unknown";
  try {
    jdogo = (require("jdogo/package.json") as { version?: string }).version ?? "unknown";
  } catch { /* not resolvable: say so */ }
  return `@jdogo/mcp-proxy ${proxyVersion()} (jdogo ${jdogo})`;
}

export function main(args: string[]): void {
  // only as the first argument, so a wrapped server's own --version (after "--") is never taken
  if (args[0] === "--version" || args[0] === "-v" || args[0] === "version") {
    process.stdout.write(versionLine() + "\n");
    return;
  }
  if (args[0] === "lens") {
    process.exitCode = runLens(args.slice(1));
    return;
  }
  if (args[0] === "report") {
    process.exitCode = runReport(args.slice(1));
    return;
  }
  if (args[0] === "doctor") {
    runDoctor(args.slice(1)).then((code) => { process.exitCode = code; }, (e) => {
      process.stderr.write(`doctor failed: ${(e as Error).message}\n`);
      process.exitCode = 1;
    });
    return;
  }
  if (args[0] === "init" || args[0] === "unwrap") {
    process.exitCode = runInitCli(args[0], args.slice(1));
    return;
  }
  const parsed = parseArgs(args);
  if (!parsed) { process.exitCode = 1; return; }
  setEncoding(parsed.config.tokenizer);
  const clockFile = parsed.clockFile;
  const clock = clockFile ? fileClock(clockFile) : () => Date.now();
  const st = new ProxyState(parsed.config, clock, () => Date.now());
  if (clockFile) process.stderr.write(`jdogo-mcp-proxy: --clock-file is for tests and benchmarks: data ages come from ${clockFile}, not the system clock. Do not use it in production.\n`);
  if ((parsed.config.refreshTools?.size ?? 0) > 0 && !st.adaptiveEnabled) {
    process.stderr.write("jdogo-mcp-proxy: --refresh-tools has no effect without --adaptive (or --lazy-threshold): there are no handles to refresh.\n");
  }
  if (parsed.record) {
    st.recorder = new Recorder(parsed.record, st.context.sessionId, parsed.name ?? serverNameFromCommand(parsed.command));
    st.recorder.write(startEvent(st));
  }
  const [cmd, ...cmdArgs] = parsed.command;
  const child = spawnServer(cmd, cmdArgs);
  child.on("error", (e) => { process.stderr.write(`McpProxy execution failed: ${e.message}\n`); process.exit(1); });

  // Backpressure: when the client reads slower than the server writes, stop reading the server until the
  // client has taken what is buffered, so output never piles up in memory.
  function toClient(b: Uint8Array | string): void {
    if (!process.stdout.write(b) && !child.stdout!.isPaused()) {
      child.stdout!.pause();
      process.stdout.once("drain", () => child.stdout!.resume());
    }
  }

  // client -> server: virtual JDogo 4.0 tools are answered directly; all other messages are forwarded as received
  const fromClient = new Framer(parsed.config.maxFrameBytes, (m, partial) => {
    if (!partial) {
      const routed = routeClientMessage(st, m);
      if (routed?.toClient) {
        toClient(routed.toClient);
        return;
      }
      if (routed?.absorbed) return; // a refresh for the same source is already on its way; its reply answers this call
      if (routed?.toServer) {
        // experimental refresh: the client's original call to the source tool, under the proxy's own id
        if (!child.stdin!.write(routed.toServer) && !process.stdin.isPaused()) {
          process.stdin.pause();
          child.stdin!.once("drain", () => process.stdin.resume());
        }
        const wait = (st.config.refreshTimeoutMillis ?? DEFAULT_REFRESH_TIMEOUT_MILLIS) + 50;
        setTimeout(() => { for (const b of expireRefreshMessages(st)) toClient(b); }, wait).unref();
        return;
      }
      trackClientMessage(st, m);
    }
    // Backpressure the other way: a server that reads slowly pauses the client's input.
    if (!child.stdin!.write(m) && !process.stdin.isPaused()) {
      process.stdin.pause();
      child.stdin!.once("drain", () => process.stdin.resume());
    }
  });
  process.stdin.on("data", (b: Buffer) => fromClient.push(b));
  process.stdin.on("end", () => { fromClient.end(); child.stdin!.end(); });
  child.stdin!.on("error", () => { /* the server went away; its exit ends the session */ });

  // server -> client: rewritten when eligible, otherwise byte for byte
  let inOversized = false;
  const fromServer = new Framer(parsed.config.maxFrameBytes, (m, partial) => {
    if (partial) {
      if (!inOversized) st.oversizedFrames++;
      inOversized = m[m.length - 1] !== 0x0a;
      toClient(m);
      return;
    }
    inOversized = false;
    const out = routeServerMessage(st, m);
    if (out !== null) toClient(out);
  });
  child.stdout!.on("data", (b: Buffer) => fromServer.push(b));
  child.stdout!.on("end", () => fromServer.end());

  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
  child.on("close", (code, signal) => {
    if (st.recorder) st.recorder.write(endEvent(st));
    if (parsed.report) process.stderr.write(report(st));
    if (parsed.insightsJson) {
      try { writeFileSync(parsed.insightsJson, JSON.stringify(insightsSummary(st), null, 2) + "\n", "utf8"); } catch { /* ignore */ }
    }
    process.exitCode = code ?? (signal ? 1 : 0);
    // The session is over: stop reading the client, so the proxy exits even if the client keeps its end of stdin
    // open (a client that stops the proxy with a signal, such as the Vercel AI SDK's stdio transport on close()).
    process.stdin.destroy();
  });
}

if (require.main === module) main(process.argv.slice(2));
