// `jdogo-mcp-proxy report` (4.3): what the proxy did, per server and per tool, read from the usage record that
// `--record` writes. It never reads payloads (the record holds none) and never uses the network.
import { CallEvent, CtxEvent, EndEvent, RecordEvent, SessionEvent, Verification, defaultRecordPath, readRecord } from "./record";

/** Fewest calls (tool calls and jdogo_ctx calls) before adaptive mode is judged for a server or tool. */
export const MIN_CALLS_FOR_VERDICT = 20;
/** Fewest format-only tokens before adaptive mode is judged (a few small results say nothing). */
export const MIN_TOKENS_FOR_VERDICT = 10_000;
/** A difference smaller than this (in percent) counts as even. */
export const EVEN_PCT = 5;
/** A table at least this large is what adaptive mode turns into a handle (its defaults). */
export const LARGE_TABLE_TOKENS = 4000;
export const LARGE_TABLE_ROWS = 20;

const VERIFICATIONS: Verification[] = ["passed", "mismatch", "incomplete", "not_checked", "skipped", "none", "error"];

export interface CtxSummary {
  calls: number;
  argTokens: number;
  replyTokens: number;
  verified: Record<Verification, number>;
  ops: Record<string, number>;
}

export interface AdaptiveEffect {
  /** Tool calls and jdogo_ctx calls made while adaptive mode was on. */
  calls: number;
  handles: number;
  deltas: number;
  ctxCalls: number;
  /** Tokens sent with adaptive mode (results as sent plus jdogo_ctx calls and answers)... */
  adaptiveTokens: number;
  /** ...and what format-only JDogo would have sent for the same results. */
  plainTokens: number;
  /** (adaptive - plain) / plain, in percent: positive means adaptive mode cost more. */
  deltaPct: number;
  verdict: "saves" | "costs" | "even" | "too_little_data";
}

export interface ToolSummary {
  tool: string;
  calls: number;
  errors: number;
  /** JSON blocks the proxy measured, and those it rewrote (any route but json). */
  measured: number;
  rewritten: number;
  jsonTokens: number;
  sentTokens: number;
  savedTokens: number;
  savedPct: number;
  routes: Record<string, number>;
  /** JSON blocks left unchanged because JDogo would not read back exactly. Every rewritten block was exact. */
  notExact: number;
  /** Calls whose result was a table of at least 4,000 JSON tokens and 20 rows (what adaptive mode offloads). */
  largeTables: number;
  maxTokens: number;
  ctx: CtxSummary;
  adaptive?: AdaptiveEffect;
}

export interface ServerSummary {
  server: string;
  sessions: number;
  first: string;
  last: string;
  proxyVersions: string[];
  adaptive: "on" | "off" | "mixed";
  dryRun: boolean;
  totals: ToolSummary;
  tools: ToolSummary[];
  adaptiveEffect?: AdaptiveEffect;
  passedThrough: { oversizedFrames: number; oversizedBlocks: number; expiredCalls: number; droppedCalls: number; cancelledCalls: number };
}

export interface ReportFilter { since?: string; until?: string; session?: string; server?: string }

export interface UsageReport {
  record: string;
  files: string[];
  filter: ReportFilter;
  from?: string;
  to?: string;
  sessions: number;
  events: number;
  badLines: number;
  totals: ToolSummary;
  servers: ServerSummary[];
}

function emptyCtx(): CtxSummary {
  const verified = {} as Record<Verification, number>;
  for (const v of VERIFICATIONS) verified[v] = 0;
  return { calls: 0, argTokens: 0, replyTokens: 0, verified, ops: {} };
}

function emptyTool(tool: string): ToolSummary {
  return {
    tool, calls: 0, errors: 0, measured: 0, rewritten: 0, jsonTokens: 0, sentTokens: 0, savedTokens: 0, savedPct: 0,
    routes: {}, notExact: 0, largeTables: 0, maxTokens: 0, ctx: emptyCtx(),
  };
}

interface Acc { calls: number; handles: number; deltas: number; ctxCalls: number; adaptiveTokens: number; plainTokens: number }
const emptyAcc = (): Acc => ({ calls: 0, handles: 0, deltas: 0, ctxCalls: 0, adaptiveTokens: 0, plainTokens: 0 });

function effectOf(a: Acc): AdaptiveEffect {
  const deltaPct = a.plainTokens > 0 ? round1(((a.adaptiveTokens - a.plainTokens) / a.plainTokens) * 100) : 0;
  let verdict: AdaptiveEffect["verdict"] = "even";
  if (a.calls < MIN_CALLS_FOR_VERDICT || a.plainTokens < MIN_TOKENS_FOR_VERDICT) verdict = "too_little_data";
  else if (deltaPct > EVEN_PCT) verdict = "costs";
  else if (deltaPct < -EVEN_PCT) verdict = "saves";
  return { ...a, deltaPct, verdict };
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const pct = (saved: number, of: number) => (of > 0 ? round1((saved / of) * 100) : 0);

function addCall(t: ToolSummary, e: CallEvent): void {
  t.calls++;
  if (e.error) t.errors++;
  t.measured += e.measured || 0;
  t.jsonTokens += e.jsonTokens || 0;
  t.sentTokens += e.sentTokens || 0;
  t.notExact += e.notExact || 0;
  for (const [r, n] of Object.entries(e.routes || {})) {
    t.routes[r] = (t.routes[r] ?? 0) + (n || 0);
    if (r !== "json") t.rewritten += n || 0;
  }
  if ((e.maxTokens || 0) >= LARGE_TABLE_TOKENS && (e.maxRows || 0) >= LARGE_TABLE_ROWS) t.largeTables++;
  t.maxTokens = Math.max(t.maxTokens, e.maxTokens || 0);
}

function addCtx(c: CtxSummary, e: CtxEvent): void {
  c.calls++;
  c.argTokens += e.argTokens || 0;
  c.replyTokens += e.replyTokens || 0;
  const v = VERIFICATIONS.includes(e.verified) ? e.verified : "none";
  c.verified[v]++;
  const op = typeof e.op === "string" ? e.op : "unknown";
  c.ops[op] = (c.ops[op] ?? 0) + 1;
}

function finishTool(t: ToolSummary): void {
  t.savedTokens = t.jsonTokens - t.sentTokens;
  t.savedPct = pct(t.savedTokens, t.jsonTokens);
}

function mergeInto(total: ToolSummary, t: ToolSummary): void {
  total.calls += t.calls; total.errors += t.errors; total.measured += t.measured; total.rewritten += t.rewritten;
  total.jsonTokens += t.jsonTokens; total.sentTokens += t.sentTokens; total.notExact += t.notExact;
  total.largeTables += t.largeTables; total.maxTokens = Math.max(total.maxTokens, t.maxTokens);
  for (const [r, n] of Object.entries(t.routes)) total.routes[r] = (total.routes[r] ?? 0) + n;
  total.ctx.calls += t.ctx.calls; total.ctx.argTokens += t.ctx.argTokens; total.ctx.replyTokens += t.ctx.replyTokens;
  for (const v of VERIFICATIONS) total.ctx.verified[v] += t.ctx.verified[v];
  for (const [o, n] of Object.entries(t.ctx.ops)) total.ctx.ops[o] = (total.ctx.ops[o] ?? 0) + n;
}

/** Reads "24h", "7d", "30m", "2w" (before now) or a date/time; returns an ISO time or throws. */
export function parseWhen(s: string, now: number = Date.now()): string {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/i.exec(s.trim());
  if (m) {
    const unit = { m: 60e3, min: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2].toLowerCase() as "m"]!;
    return new Date(now - Number(m[1]) * unit).toISOString();
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`not a time or duration: ${s} (use e.g. 24h, 7d or 2026-12-20)`);
  return new Date(t).toISOString();
}

/** Builds the report from record events (already filtered by time, session and server). */
export function summarize(events: RecordEvent[], meta: { record: string; files: string[]; badLines: number; filter: ReportFilter }): UsageReport {
  const starts = new Map<string, SessionEvent>();
  for (const e of events) if (e.t === "start") starts.set(e.session, e as SessionEvent & RecordEvent);

  // A session without its start line (cut by rotation) counts as adaptive when it shows adaptive traffic.
  const adaptiveSession = new Map<string, boolean>();
  for (const e of events) {
    const s = starts.get(e.session);
    if (s) { adaptiveSession.set(e.session, !!s.adaptive && !s.dryRun); continue; }
    if (e.t === "ctx" || (e.t === "call" && Object.keys((e as CallEvent).routes || {}).some((r) => r.startsWith("lazy") || r.startsWith("delta")))) {
      adaptiveSession.set(e.session, true);
    } else if (!adaptiveSession.has(e.session)) adaptiveSession.set(e.session, false);
  }

  interface ServerAcc {
    sessions: Set<string>; first: string; last: string; versions: Set<string>; adaptiveOn: number; adaptiveOff: number; dryRun: boolean;
    tools: Map<string, ToolSummary>; acc: Acc; toolAcc: Map<string, Acc>; passed: ServerSummary["passedThrough"];
  }
  const servers = new Map<string, ServerAcc>();
  const server = (name: string): ServerAcc => {
    let s = servers.get(name);
    if (!s) {
      servers.set(name, (s = {
        sessions: new Set(), first: "", last: "", versions: new Set(), adaptiveOn: 0, adaptiveOff: 0, dryRun: false,
        tools: new Map(), acc: emptyAcc(), toolAcc: new Map(),
        passed: { oversizedFrames: 0, oversizedBlocks: 0, expiredCalls: 0, droppedCalls: 0, cancelledCalls: 0 },
      }));
    }
    return s;
  };
  const tool = (s: ServerAcc, name: string): ToolSummary => {
    let t = s.tools.get(name);
    if (!t) s.tools.set(name, (t = emptyTool(name)));
    return t;
  };
  const toolAcc = (s: ServerAcc, name: string): Acc => {
    let a = s.toolAcc.get(name);
    if (!a) s.toolAcc.set(name, (a = emptyAcc()));
    return a;
  };

  for (const e of events) {
    const s = server(e.server);
    if (!s.sessions.has(e.session)) {
      s.sessions.add(e.session);
      if (adaptiveSession.get(e.session)) s.adaptiveOn++; else s.adaptiveOff++;
    }
    if (!s.first || e.ts < s.first) s.first = e.ts;
    if (!s.last || e.ts > s.last) s.last = e.ts;
    const adaptive = adaptiveSession.get(e.session) === true;
    if (e.t === "start") {
      const st = e as SessionEvent & RecordEvent;
      if (st.proxy) s.versions.add(st.proxy);
      if (st.dryRun) s.dryRun = true;
    } else if (e.t === "call") {
      const c = e as CallEvent & RecordEvent;
      const name = typeof c.tool === "string" ? c.tool : "unknown";
      addCall(tool(s, name), c);
      if (adaptive) {
        const routes = c.routes || {};
        for (const a of [s.acc, toolAcc(s, name)]) {
          a.calls++;
          a.handles += routes.lazy_handle ?? 0;
          a.deltas += (routes.delta_unchanged ?? 0) + (routes.delta_patch ?? 0);
          a.adaptiveTokens += c.sentTokens || 0;
          a.plainTokens += c.plainTokens || 0;
        }
      }
    } else if (e.t === "ctx") {
      const c = e as CtxEvent & RecordEvent;
      const name = typeof c.tool === "string" ? c.tool : "jdogo_ctx";
      addCtx(tool(s, name).ctx, c);
      const accs = [s.acc, ...(typeof c.tool === "string" ? [toolAcc(s, name)] : [])];
      for (const a of accs) {
        a.calls++;
        a.ctxCalls++;
        a.adaptiveTokens += (c.argTokens || 0) + (c.replyTokens || 0);
      }
    } else if (e.t === "end") {
      const en = e as EndEvent & RecordEvent;
      for (const k of Object.keys(s.passed) as (keyof ServerSummary["passedThrough"])[]) s.passed[k] += Number(en[k]) || 0;
    }
  }

  const total = emptyTool("*");
  const out: ServerSummary[] = [];
  for (const [name, s] of [...servers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const tools = [...s.tools.values()].sort((a, b) => b.jsonTokens - a.jsonTokens || b.calls - a.calls || (a.tool < b.tool ? -1 : 1));
    const totals = emptyTool("*");
    for (const t of tools) {
      finishTool(t);
      const a = s.toolAcc.get(t.tool);
      if (a && a.calls > 0) t.adaptive = effectOf(a);
      mergeInto(totals, t);
    }
    finishTool(totals);
    mergeInto(total, totals);
    out.push({
      server: name, sessions: s.sessions.size, first: s.first, last: s.last, proxyVersions: [...s.versions].sort(),
      adaptive: s.adaptiveOn && s.adaptiveOff ? "mixed" : s.adaptiveOn ? "on" : "off", dryRun: s.dryRun,
      totals, tools, ...(s.acc.calls > 0 ? { adaptiveEffect: effectOf(s.acc) } : {}), passedThrough: s.passed,
    });
  }
  finishTool(total);
  const sessions = new Set(events.map((e) => e.session)).size;
  return {
    record: meta.record, files: meta.files, filter: meta.filter, from: events[0]?.ts, to: events[events.length - 1]?.ts,
    sessions, events: events.length, badLines: meta.badLines, totals: total, servers: out,
  };
}

/** Reads the record and applies the filter. `session: "last"` keeps each server's most recent session. */
export function buildReport(file: string, filter: ReportFilter = {}, now: number = Date.now()): UsageReport {
  const { events, badLines, files } = readRecord(file);
  const since = filter.since ? parseWhen(filter.since, now) : undefined;
  const until = filter.until ? parseWhen(filter.until, now) : undefined;
  let kept = events.filter((e) => (!since || e.ts >= since) && (!until || e.ts <= until) && (!filter.server || e.server === filter.server));
  if (filter.session === "last") {
    const lastOf = new Map<string, string>(); // events are in time order: the session of each server's latest event wins
    for (const e of kept) lastOf.set(e.server, e.session);
    kept = kept.filter((e) => lastOf.get(e.server) === e.session);
  } else if (filter.session) {
    kept = kept.filter((e) => e.session === filter.session);
  }
  return summarize(kept, { record: file, files, badLines, filter });
}

// ------------------------------------------------------------------ text

const n0 = (x: number) => x.toLocaleString("en-US");
const signed = (x: number) => (x > 0 ? "+" : "") + x.toFixed(1) + "%";

function table(rows: string[][], rightFrom = 1): string[] {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => "  " + r.map((c, i) => (i < rightFrom ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ").trimEnd());
}

export function plural(n: number, word: string): string {
  return `${n0(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** Percent of the JSON tokens saved once jdogo_ctx calls and answers are added to what was sent. */
export function savedWithCtx(t: ToolSummary): number {
  return pct(t.jsonTokens - t.sentTokens - t.ctx.argTokens - t.ctx.replyTokens, t.jsonTokens);
}

export function verifiedLine(v: Record<Verification, number>): string {
  const parts = [`${v.passed} passed`, `${v.mismatch} mismatch`, `${v.incomplete} incomplete`, `${v.not_checked} not checked`];
  if (v.skipped) parts.push(`${v.skipped} skipped`);
  if (v.error) parts.push(`${v.error} errors`);
  if (v.none) parts.push(`${v.none} without a check`);
  return parts.join(", ");
}

export function effectLine(a: AdaptiveEffect): string {
  const base = `${n0(a.adaptiveTokens)} tokens with adaptive mode against ${n0(a.plainTokens)} with format-only JDogo (${signed(a.deltaPct)}) over ${n0(a.calls)} calls`;
  if (a.verdict === "too_little_data") return `${base}: too little traffic to judge (needs ${MIN_CALLS_FOR_VERDICT} calls and ${n0(MIN_TOKENS_FOR_VERDICT)} tokens)`;
  return `${base}: adaptive mode ${a.verdict === "costs" ? "cost more" : a.verdict === "saves" ? "saved tokens" : "made no real difference"}`;
}

export function formatReport(r: UsageReport): string {
  const out: string[] = ["=== JDogo MCP Proxy: usage report ===", `Record: ${r.files.length ? r.files.join(", ") : `${r.record} (not found)`}`];
  if (!r.events) {
    out.push("No recorded traffic" + (Object.values(r.filter).some(Boolean) ? " matches the filter." : "."),
      "Start the proxy with --record (or `init --record`) to record calls, then run report again.");
    return out.join("\n") + "\n";
  }
  out.push(`From ${r.from} to ${r.to} · ${n0(r.sessions)} sessions · ${n0(r.totals.calls)} tool calls · ${n0(r.totals.ctx.calls)} jdogo_ctx calls`);
  if (r.badLines) out.push(`${plural(r.badLines, "unreadable line")} skipped (e.g. cut short by a crash).`);
  out.push("Token columns cover the JSON results the proxy measured (at least --min-chars); other results passed through unchanged.");
  for (const s of r.servers) {
    out.push("", `Server ${s.server}: adaptive ${s.adaptive}${s.dryRun ? ", dry run in some sessions" : ""}, ${s.sessions} session${s.sessions === 1 ? "" : "s"}${s.proxyVersions.length ? `, proxy ${s.proxyVersions.join(", ")}` : ""}`);
    const rows = [["Tool", "Calls", "Rewritten", "JSON tokens", "Sent tokens", "Saved", "Not exact", "jdogo_ctx"]];
    for (const t of [...s.tools, s.totals]) {
      rows.push([t.tool === "*" ? "Total" : t.tool, n0(t.calls), `${n0(t.rewritten)}/${n0(t.measured)}`, n0(t.jsonTokens), n0(t.sentTokens),
        `${t.savedPct.toFixed(1)}%`, n0(t.notExact), n0(t.ctx.calls)]);
    }
    out.push(...table(rows));
    const routes = Object.entries(s.totals.routes).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(", ");
    if (routes) out.push(`  Routes: ${routes}`);
    if (s.totals.ctx.calls) {
      const c = s.totals.ctx;
      out.push(`  jdogo_ctx answers: ${verifiedLine(c.verified)}`);
      out.push(`  With jdogo_ctx calls and answers counted (${n0(c.argTokens + c.replyTokens)} tokens): ${n0(s.totals.sentTokens + c.argTokens + c.replyTokens)} tokens sent for ${n0(s.totals.jsonTokens)} as JSON (${savedWithCtx(s.totals).toFixed(1)}% saved)`);
    }
    if (s.adaptiveEffect) {
      const a = s.adaptiveEffect;
      out.push(`  Adaptive: ${n0(a.handles)} handles, ${n0(a.deltas)} deltas, ${n0(a.ctxCalls)} jdogo_ctx calls${a.handles ? ` (${(a.ctxCalls / a.handles).toFixed(1)} per handle)` : ""}`);
      out.push(`    ${effectLine(a)}`);
      if (s.tools.filter((t) => t.adaptive).length > 1) {
        for (const t of s.tools) {
          if (t.adaptive && t.adaptive.verdict !== "too_little_data" && t.adaptive.verdict !== "even") out.push(`    ${t.tool}: ${effectLine(t.adaptive)}`);
        }
      }
    }
    const p = s.passedThrough;
    if (p.oversizedFrames + p.oversizedBlocks + p.expiredCalls + p.droppedCalls + p.cancelledCalls > 0) {
      out.push(`  Passed through unchanged: ${p.oversizedFrames} oversized messages, ${p.oversizedBlocks} oversized blocks, ${p.expiredCalls} late responses, ${p.droppedCalls} dropped and ${p.cancelledCalls} cancelled calls`);
    }
  }
  out.push("", `Total: ${n0(r.totals.jsonTokens)} JSON tokens sent as ${n0(r.totals.sentTokens)} (${r.totals.savedPct.toFixed(1)}% saved); every rewritten result read back exactly.`);
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ CLI

export const REPORT_HELP = `JDogo MCP Proxy usage report
Usage:
  npx @jdogo/mcp-proxy report [options]

Reads the usage record written by the proxy's --record option and prints, per server and per tool: calls,
tokens as JSON and as sent, savings, rewrites, results left unchanged because they were not exact, jdogo_ctx
answers by check outcome (passed, mismatch, incomplete, not checked), and whether adaptive mode cost more
than it saved. Reads only the local record; nothing is sent anywhere.

Options:
  --record <path>     Record file (default: ${defaultRecordPath()}, or $JDOGO_PROXY_RECORD)
  --since <when>      Only events after this: a duration (30m, 24h, 7d, 2w) or a date/time
  --until <when>      Only events before this
  --session <id>      One session; "last" keeps each server's most recent session
  --server <name>     One server (its --name)
  --json              Print JSON instead of text
`;

export interface ReportArgs { record: string; filter: ReportFilter; json: boolean }

/** Options shared by report and doctor. Returns the parsed options, or an error message. */
export function parseReportArgs(args: string[], extra: (a: string, next: () => string | undefined) => boolean | string = () => false): ReportArgs | string {
  const res: ReportArgs = { record: defaultRecordPath(), filter: {}, json: false };
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    let inline: string | undefined;
    if (a.startsWith("--") && a.includes("=")) { inline = a.slice(a.indexOf("=") + 1); a = a.slice(0, a.indexOf("=")); }
    const next = () => (inline !== undefined ? inline : i + 1 < args.length ? args[++i] : undefined);
    if (a === "--json") res.json = true;
    else if (a === "--record" || a === "--since" || a === "--until" || a === "--session" || a === "--server") {
      const v = next();
      if (v === undefined || v === "") return `Missing value for ${a}`;
      if (a === "--record") res.record = v;
      else if (a === "--since" || a === "--until") {
        try { parseWhen(v); } catch (e) { return (e as Error).message; }
        res.filter[a === "--since" ? "since" : "until"] = v;
      } else res.filter[a.slice(2) as "session" | "server"] = v;
    } else {
      const r = extra(a, next);
      if (typeof r === "string") return r;
      if (!r) return `Unknown option: ${args[i]}`;
    }
  }
  return res;
}

export function runReport(args: string[], out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s)): number {
  if (args.includes("-h") || args.includes("--help")) { out(REPORT_HELP); return 0; }
  const parsed = parseReportArgs(args);
  if (typeof parsed === "string") { err(`Error: ${parsed}\n${REPORT_HELP}`); return 1; }
  const r = buildReport(parsed.record, parsed.filter);
  out(parsed.json ? JSON.stringify(r, null, 2) + "\n" : formatReport(r));
  return r.files.length ? 0 : 1;
}
