// `jdogo-mcp-proxy doctor` (4.3): checks the setup (Node, the client configs that run the proxy, memory limits,
// context folders, the usage record) and turns the usage report into concrete advice per server, such as
// "turn adaptive mode off for sqlite: it cost 18% more over 240 calls". Local only: it reads files, and starts
// servers only when asked to (--start).
import { spawn } from "child_process";
import { existsSync, readFileSync, statSync } from "fs";
import { totalmem, freemem } from "os";
import { getHeapStatistics } from "v8";
import { SupportedClient, defaultConfigPath, isWrappedEntry, readCodexServers } from "./init";
import { defaultRecordPath, proxyVersion, serverNameFromCommand } from "./record";
import {
  LARGE_TABLE_TOKENS, MIN_CALLS_FOR_VERDICT, ServerSummary, UsageReport, buildReport, effectLine, parseReportArgs, plural, savedWithCtx,
} from "./report";
import { windowsCommandLine } from "./spawn";

export type Level = "ok" | "info" | "warn" | "error";

export interface Finding {
  level: Level;
  /** node, config, memory, context, record, start, or advice */
  area: string;
  server?: string;
  message: string;
  /** What to change, when there is something to change. */
  action?: string;
}

export interface ConfigServer {
  name: string;
  file: string;
  wrapped: boolean;
  lens: boolean;
  /** The package spec in front of the proxy options (`@jdogo/mcp-proxy@^4.2.0`), when wrapped through npx. */
  pkgSpec?: string;
  /** The proxy's own options (before `--`) and the server command (after it; the whole command when not wrapped). */
  proxyArgs: string[];
  command: string[];
  env?: Record<string, string>;
  /** Codex only: whether the table says `required = true` (Codex then waits for the server before the first turn). */
  codexRequired?: boolean;
}

export interface StartResult { ok: boolean; ms: number; serverName?: string; serverVersion?: string; tools?: number; error?: string }

export interface DoctorResult {
  proxy: string;
  node: string;
  platform: string;
  heapLimitMb: number;
  totalMemMb: number;
  freeMemMb: number;
  record: string;
  configFiles: string[];
  servers: (Omit<ConfigServer, "env"> & { envNames?: string[] })[];
  findings: Finding[];
  report?: UsageReport;
  errors: number;
  warnings: number;
}

const MB = 1024 * 1024;
const n0 = (x: number) => x.toLocaleString("en-US");

// ------------------------------------------------------------------ client configs

/** The stdio servers of a JSON (`mcpServers`) or Codex TOML config. Throws when the file cannot be read. */
export function readConfigServers(file: string): ConfigServer[] {
  const text = readFileSync(file, "utf8");
  const raw: { name: string; command: string; args: string[]; env?: Record<string, string>; codexRequired?: boolean }[] = [];
  if (file.endsWith(".toml")) {
    for (const s of readCodexServers(text).servers) {
      if (s.command) raw.push({ name: s.name, command: s.command.value, args: s.args?.value ?? [], codexRequired: !!s.required?.value });
    }
  } else {
    const doc = JSON.parse(text) as { mcpServers?: Record<string, { command?: unknown; args?: unknown; env?: unknown }> };
    for (const [name, e] of Object.entries(doc?.mcpServers ?? {})) {
      if (!e || typeof e.command !== "string") continue;
      const args = Array.isArray(e.args) && e.args.every((a) => typeof a === "string") ? (e.args as string[]) : [];
      const env = e.env && typeof e.env === "object" && !Array.isArray(e.env)
        ? Object.fromEntries(Object.entries(e.env as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : undefined;
      raw.push({ name, command: e.command, args, ...(env ? { env } : {}) });
    }
  }
  return raw.map((r) => ({
    ...describeEntry(r.name, file, r.command, r.args, r.env), ...(r.codexRequired !== undefined ? { codexRequired: r.codexRequired } : {}),
  }));
}

const PROXY_PKG = /^(?:@jdogo\/mcp-proxy|jdogo-mcp-proxy)(?:@.*)?$/;

export function describeEntry(name: string, file: string, command: string, args: string[], env?: Record<string, string>): ConfigServer {
  const wrapped = isWrappedEntry(command, args);
  const base: ConfigServer = { name, file, wrapped, lens: false, proxyArgs: [], command: [command, ...args], ...(env ? { env } : {}) };
  if (!wrapped) return base;
  // npx -y @jdogo/mcp-proxy@^4 [proxy options] -- <server>, or jdogo-mcp-proxy [options] -- <server>, or ... lens ...
  const all = [command, ...args];
  let i = all.findIndex((a) => PROXY_PKG.test(a) || /jdogo-mcp-proxy(\.cmd)?$|cli\.js$/.test(a));
  if (i < 0) i = 0;
  const pkgSpec = /^@jdogo\/mcp-proxy/.test(all[i]) ? all[i] : undefined;
  const rest = all.slice(i + 1);
  const sep = rest.indexOf("--");
  const proxyArgs = sep < 0 ? rest : rest.slice(0, sep);
  return { ...base, lens: proxyArgs[0] === "lens", pkgSpec, proxyArgs, command: sep < 0 ? [] : rest.slice(sep + 1) };
}

/** The value of an option in a proxy argument list (`--name x` or `--name=x`); "" for a flag without value. */
export function optionValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return i + 1 < args.length && !args[i + 1].startsWith("--") ? args[i + 1] : "";
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return undefined;
}

// ------------------------------------------------------------------ starting a server

/** Starts a server, sends initialize and tools/list, and stops it again (stdin closed, then the process killed). */
export function startServer(command: string[], env: Record<string, string> | undefined, timeoutMs: number, version: string): Promise<StartResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const [cmd, ...args] = command;
    const opts = { stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"], env: { ...process.env, ...(env ?? {}) }, shell: false };
    let child: ReturnType<typeof spawn>;
    try {
      child = process.platform === "win32"
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${windowsCommandLine(cmd, args)}"`], { ...opts, windowsVerbatimArguments: true })
        : spawn(cmd, args, opts);
    } catch (e) {
      resolve({ ok: false, ms: 0, error: (e as Error).message });
      return;
    }
    let done = false;
    let stderr = "";
    let buf = "";
    const finish = (r: Omit<StartResult, "ms">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin!.end(); } catch { /* gone */ }
      const kill = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 1500);
      kill.unref();
      child.once("exit", () => clearTimeout(kill));
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      resolve({ ...r, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => finish({ ok: false, error: `no answer to initialize within ${timeoutMs / 1000} s${stderr ? `; stderr: ${tail(stderr)}` : ""}` }), timeoutMs);
    let info: { name?: string; version?: string } = {};
    child.on("error", (e) => finish({ ok: false, error: e.message }));
    child.on("exit", (code, signal) => finish({ ok: false, error: `exited (${signal ?? `code ${code}`}) before it answered${stderr ? `; stderr: ${tail(stderr)}` : ""}` }));
    child.stderr!.on("data", (b: Buffer) => { stderr = (stderr + b.toString("utf8")).slice(-2000); });
    child.stdin!.on("error", () => { /* reported by exit */ });
    child.stdout!.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: { serverInfo?: { name?: string; version?: string }; tools?: unknown[] }; error?: { message?: string } };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) { finish({ ok: false, error: `initialize failed: ${msg.error.message ?? "error"}` }); return; }
          info = msg.result?.serverInfo ?? {};
          child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        } else if (msg.id === 2) {
          finish({
            ok: true, serverName: info.name, serverVersion: info.version,
            ...(Array.isArray(msg.result?.tools) ? { tools: msg.result!.tools!.length } : {}),
            ...(msg.error ? { error: `tools/list failed: ${msg.error.message ?? "error"}` } : {}),
          });
          return;
        }
      }
      if (buf.length > 8 * MB) finish({ ok: false, error: "answer larger than 8 MiB" });
    });
    child.stdin!.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "jdogo-mcp-proxy-doctor", version } },
    }) + "\n");
  });
}

const tail = (s: string) => s.trim().split("\n").slice(-2).join(" | ").slice(-300);

// ------------------------------------------------------------------ checks

/** Compares x.y.z versions (a pre-release sorts before its release); unknown parts compare as 0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(-.*)?/.exec(v) ?? [];
    return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0), m[4] ? 0 : 1];
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function semverMajor(v: string): number | undefined {
  const m = /(\d+)\.\d+\.\d+/.exec(v) ?? /\^?(\d+)/.exec(v);
  return m ? Number(m[1]) : undefined;
}

export interface DoctorEnv {
  nodeVersion: string;
  platform: string;
  heapLimitBytes: number;
  totalMemBytes: number;
  freeMemBytes: number;
  proxyVersion: string;
  now: number;
}

export function currentEnv(): DoctorEnv {
  return {
    nodeVersion: process.version, platform: `${process.platform} ${process.arch}`,
    heapLimitBytes: getHeapStatistics().heap_size_limit, totalMemBytes: totalmem(), freeMemBytes: freemem(),
    proxyVersion: proxyVersion(), now: Date.now(),
  };
}

export function checkNode(env: DoctorEnv): Finding {
  const major = Number(/^v?(\d+)/.exec(env.nodeVersion)?.[1] ?? 0);
  if (major < 18) return { level: "error", area: "node", message: `Node ${env.nodeVersion} is too old: the proxy needs Node 18 or newer.`, action: "Install Node 20 or 22 and make sure the client starts npx from it." };
  if (major === 18) return { level: "warn", area: "node", message: `Node ${env.nodeVersion} works but is past its end of life.`, action: "Move to Node 20 or 22." };
  return { level: "ok", area: "node", message: `Node ${env.nodeVersion} is supported.` };
}

export function checkConfigServers(servers: ConfigServer[], env: DoctorEnv): Finding[] {
  const out: Finding[] = [];
  const own = semverMajor(env.proxyVersion);
  for (const s of servers) {
    if (!s.wrapped) {
      out.push({ level: "info", area: "config", server: s.name, message: `${s.name} (${s.file}) does not run through the proxy.` });
      continue;
    }
    if (s.pkgSpec !== undefined) {
      const spec = s.pkgSpec.replace(/^@jdogo\/mcp-proxy@?/, "");
      if (!spec || spec === "latest") {
        out.push({ level: "warn", area: "config", server: s.name, message: `${s.name} runs @jdogo/mcp-proxy without a version, so npx may pick an older cached copy.`, action: `Pin it: @jdogo/mcp-proxy@^${env.proxyVersion} (\`init\` does this).` });
      } else {
        const m = semverMajor(spec);
        if (m !== undefined && own !== undefined && m < own) {
          out.push({ level: "warn", area: "config", server: s.name, message: `${s.name} pins @jdogo/mcp-proxy@${spec}, an older major than this proxy (${env.proxyVersion}).`, action: `Change the spec to @jdogo/mcp-proxy@^${env.proxyVersion}.` });
        }
      }
    }
    if (s.lens) {
      const mb = Number(optionValue(s.proxyArgs, "--max-memory-mb") || 512);
      const heapMb = env.heapLimitBytes / MB;
      if (Number.isFinite(mb) && mb > heapMb * 0.6) {
        out.push({
          level: "warn", area: "memory", server: s.name,
          message: `lens ${s.name} may hold ${n0(mb)} MB of open files (--max-memory-mb), but Node's heap limit here is ${n0(Math.round(heapMb))} MB and needs room for parsing.`,
          action: `Lower --max-memory-mb to ${n0(Math.max(64, Math.floor(heapMb * 0.5)))} or start Node with a larger heap (NODE_OPTIONS=--max-old-space-size=${Math.ceil(mb * 2)}); larger CSV/TSV/JSONL files are streamed from disk anyway.`,
        });
      } else if (Number.isFinite(mb) && mb * MB > env.totalMemBytes * 0.5) {
        out.push({ level: "warn", area: "memory", server: s.name, message: `lens ${s.name} may use ${n0(mb)} MB (--max-memory-mb), more than half of this machine's ${n0(Math.round(env.totalMemBytes / MB))} MB.`, action: "Lower --max-memory-mb." });
      } else {
        out.push({ level: "ok", area: "memory", server: s.name, message: `lens ${s.name}: --max-memory-mb ${n0(mb)} fits in Node's heap (${n0(Math.round(heapMb))} MB).` });
      }
    }
    if (s.codexRequired === false) {
      out.push({
        level: "warn", area: "config", server: s.name,
        message: `${s.name} (${s.file}) is not required, so Codex may start the first turn before its tools are listed; the model then finds no tools (in our test 14 of 100 cold starts found them, 100 of 100 with required).`,
        action: `Add \`required = true\` under [mcp_servers.${s.name}] (\`init\` does this for servers it wraps). Codex then waits for the server, and does not start if the server fails to.`,
      });
    }
    out.push(...checkRefreshOptions(s));
    const dir = optionValue(s.proxyArgs, "--context-dir");
    if (dir) out.push(checkContextDir(s.name, dir));
    else if (s.proxyArgs.includes("--session-id")) {
      out.push({ level: "warn", area: "config", server: s.name, message: `${s.name} gives --session-id without --context-dir, so handles cannot outlive a restart.`, action: "Add --context-dir <folder>, or drop --session-id." });
    }
  }
  const wrapped = servers.filter((s) => s.wrapped && !s.lens);
  const names = new Map<string, string[]>();
  for (const s of wrapped) {
    if (optionValue(s.proxyArgs, "--record") === undefined) continue;
    const n = optionValue(s.proxyArgs, "--name") || serverNameFromCommand(s.command);
    names.set(n, [...(names.get(n) ?? []), s.name]);
  }
  for (const [n, list] of names) {
    if (list.length > 1) out.push({ level: "warn", area: "record", message: `${list.join(", ")} are all recorded as "${n}", so report cannot tell them apart.`, action: `Give each its own --name (\`init --record\` does this).` });
  }
  return out;
}

export function checkContextDir(server: string, dir: string): Finding {
  if (!existsSync(dir)) return { level: "info", area: "context", server, message: `${server}: --context-dir ${dir} does not exist yet; the proxy creates it (0700) on first use.` };
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return { level: "error", area: "context", server, message: `${server}: --context-dir ${dir} is not a folder.`, action: "Point --context-dir at a folder." };
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      return { level: "info", area: "context", server, message: `${server}: --context-dir ${dir} is readable by others (mode ${(st.mode & 0o777).toString(8)}); the proxy narrows it to 0700 when it starts.` };
    }
  } catch (e) {
    return { level: "warn", area: "context", server, message: `${server}: cannot read --context-dir ${dir}: ${(e as Error).message}` };
  }
  return { level: "ok", area: "context", server, message: `${server}: --context-dir ${dir} is private.` };
}

export function checkRecordFile(file: string, report: UsageReport, env: DoctorEnv): Finding[] {
  const out: Finding[] = [];
  if (!report.files.length) {
    out.push({
      level: "info", area: "record",
      message: `No usage record at ${file}, so there is no advice from traffic yet.`,
      action: "Record calls with `init --record` (or add --record to the proxy options), use your agent for a while, then run doctor again.",
    });
    return out;
  }
  for (const f of report.files) {
    try {
      const mode = statSync(f).mode & 0o777;
      if (process.platform !== "win32" && (mode & 0o077) !== 0) {
        out.push({ level: "warn", area: "record", message: `The record ${f} is readable by others (mode ${mode.toString(8)}).`, action: `chmod 600 ${f}` });
      }
    } catch { /* gone */ }
  }
  if (report.to) {
    const days = (env.now - Date.parse(report.to)) / 86400e3;
    if (days > 14) out.push({ level: "info", area: "record", message: `The newest recorded call is ${Math.floor(days)} days old; the advice may be out of date.`, action: "Check that the servers still pass --record." });
  }
  if (report.badLines) out.push({ level: "info", area: "record", message: `${plural(report.badLines, "line")} of the record could not be read and ${report.badLines === 1 ? "was" : "were"} skipped.` });
  if (report.events) out.push({ level: "ok", area: "record", message: `Read ${n0(report.events)} recorded events from ${n0(report.sessions)} sessions.` });
  return out;
}

/** Advice from the usage report, per server. */
export function adviseFromReport(report: UsageReport, env: DoctorEnv): Finding[] {
  const out: Finding[] = [];
  for (const s of report.servers) out.push(...adviseServer(s, env));
  return out;
}

function adviseServer(s: ServerSummary, env: DoctorEnv): Finding[] {
  const out: Finding[] = [];
  const t = s.totals;
  const server = s.server;
  const a = s.adaptiveEffect;
  if (t.rewritten > 0) {
    out.push({
      level: "ok", area: "advice", server,
      message: `${server}: ${plural(t.rewritten, "result")} rewritten, every rewrite exact; ` + (t.ctx.calls
        ? `with jdogo_ctx calls and answers counted, ${savedWithCtx(t).toFixed(1)}% of ${n0(t.jsonTokens)} JSON tokens saved.`
        : `${t.savedPct.toFixed(1)}% of ${n0(t.jsonTokens)} JSON tokens saved.`),
    });
  }
  if (a && (s.adaptive === "on" || s.adaptive === "mixed")) {
    if (a.verdict === "costs") {
      const saving = s.tools.filter((x) => x.adaptive?.verdict === "saves").map((x) => x.tool);
      out.push({
        level: "warn", area: "advice", server,
        message: `Turn adaptive mode off for ${server}: it cost ${a.deltaPct.toFixed(1)}% more tokens than format-only JDogo over ${n0(a.calls)} calls (${n0(a.handles)} handles, ${n0(a.ctxCalls)} jdogo_ctx calls).`
          + (saving.length ? ` It did save on ${saving.join(", ")}.` : "")
          + (a.handles && a.ctxCalls / a.handles > 3 ? ` The model asked ${(a.ctxCalls / a.handles).toFixed(1)} questions per handle, and every question is also a model turn the proxy cannot count.` : ""),
        action: `Remove --adaptive from ${server}'s proxy options (or raise --lazy-threshold so only bigger tables become handles).`,
      });
    } else if (a.verdict === "saves") {
      out.push({ level: "ok", area: "advice", server, message: `Keep adaptive mode on for ${server}: ${effectLine(a)}.` });
    } else if (a.verdict === "even") {
      out.push({ level: "info", area: "advice", server, message: `Adaptive mode makes no real difference on ${server} (${a.deltaPct > 0 ? "+" : ""}${a.deltaPct.toFixed(1)}% over ${n0(a.calls)} calls); keep it only if the agent's answers are better with it.` });
    } else {
      out.push({ level: "info", area: "advice", server, message: `Too little adaptive traffic on ${server} to judge yet (${n0(a.calls)} calls; needs ${MIN_CALLS_FOR_VERDICT}).` });
    }
  } else if (s.adaptive === "off" && t.largeTables >= 3) {
    out.push({
      level: "info", area: "advice", server,
      message: `Try --adaptive for ${server}: ${n0(t.largeTables)} results were tables of at least ${n0(LARGE_TABLE_TOKENS)} tokens (largest ${n0(t.maxTokens)}). Adaptive mode helps most when the agent needs a few facts from a whole table, less on SQL-style tools that already return just the rows asked for.`,
      action: `Add --adaptive to ${server}'s proxy options, then compare with \`report --since\` after a while.`,
    });
  }
  if (s.adaptive === "mixed") {
    out.push({ level: "info", area: "advice", server, message: `${server} ran both with and without adaptive mode in this window; use \`report --since\` or \`--session\` to compare the two.` });
  }
  if (s.dryRun) {
    out.push({ level: "info", area: "advice", server, message: `${server} ran with --dry-run in some sessions: nothing was rewritten there${t.jsonTokens ? `; it would have saved ${t.savedPct.toFixed(1)}%` : ""}.`, action: "Drop --dry-run to send the smaller results." });
  }
  if (t.calls >= MIN_CALLS_FOR_VERDICT && t.measured === 0) {
    out.push({
      level: "info", area: "advice", server,
      message: `The proxy changed nothing on ${server} over ${n0(t.calls)} calls: its results are plain text or shorter than --min-chars (2,000 characters).`,
      action: `Unwrap ${server} (\`unwrap --server ${server}\`) if you want one process less; it costs nothing to keep it.`,
    });
  } else if (t.calls >= MIN_CALLS_FOR_VERDICT && t.rewritten === 0) {
    out.push({ level: "info", area: "advice", server, message: `${server} returned JSON, but JDogo was never shorter for it over ${n0(t.calls)} calls (results passed through unchanged).` });
  }
  const v = t.ctx.verified;
  if (v.mismatch > 0) {
    out.push({
      level: "error", area: "advice", server,
      message: `${plural(v.mismatch, "jdogo_ctx answer")} on ${server} failed the independent recount (marked "mismatch").`,
      action: `Please open an issue at https://github.com/jdogo-dev/jdogo-mcp-proxy/issues with the proxy version (${s.proxyVersions.join(", ") || env.proxyVersion}) and the query shapes; the record holds no data.`,
    });
  }
  if (v.incomplete > 0) {
    out.push({ level: "info", area: "advice", server, message: `${plural(v.incomplete, "jdogo_ctx answer")} on ${server} covered only part of the data (a paged call, unreadable lines or non-numbers).`, action: "Let the agent call the tool without limit/offset when it needs totals." });
  }
  if (t.calls >= 10 && t.errors / t.calls > 0.5) {
    out.push({ level: "warn", area: "advice", server, message: `${server} answered ${n0(t.errors)} of ${n0(t.calls)} calls with an error; that is the server, not the proxy.`, action: `Check ${server}'s own setup (paths, credentials, arguments).` });
  }
  if (t.notExact > 0) {
    out.push({ level: "info", area: "advice", server, message: `${plural(t.notExact, "JSON result")} on ${server} ${t.notExact === 1 ? "was" : "were"} left as JSON because JDogo would not have read back exactly (duplicate keys, imprecise decimals, Python-only values). Nothing to do; this is the lossless rule at work.` });
  }
  const p = s.passedThrough;
  if (p.oversizedBlocks) out.push({ level: "info", area: "advice", server, message: `${plural(p.oversizedBlocks, "result")} on ${server} longer than --max-block-chars passed through unchanged.`, action: "Raise --max-block-chars if those results are JSON tables (the default is 1,000,000)." });
  if (p.oversizedFrames) out.push({ level: "info", area: "advice", server, message: `${plural(p.oversizedFrames, "message")} on ${server} longer than --max-frame-bytes passed through unparsed.`, action: "Raise --max-frame-bytes (default 8 MiB) if they should be rewritten." });
  if (p.expiredCalls) out.push({ level: "info", area: "advice", server, message: `${plural(p.expiredCalls, "response")} on ${server} came after --pending-ttl-seconds and passed through unchanged.`, action: "Raise --pending-ttl-seconds for slow tools." });
  if (p.droppedCalls) out.push({ level: "info", area: "advice", server, message: `${plural(p.droppedCalls, "call")} on ${server} dropped from tracking (more than --max-pending in flight).`, action: "Raise --max-pending." });
  const older = s.proxyVersions.filter((x) => compareVersions(x, env.proxyVersion) < 0);
  if (older.length && older.length === s.proxyVersions.length) {
    out.push({ level: "info", area: "advice", server, message: `${server} was recorded with proxy ${older.join(", ")}, not this ${env.proxyVersion}; later versions may behave differently.` });
  }
  return out;
}

// ------------------------------------------------------------------ text

const MARK: Record<Level, string> = { ok: "ok   ", info: "info ", warn: "warn ", error: "ERROR" };

export function formatDoctor(d: DoctorResult): string {
  const out = ["=== JDogo MCP Proxy doctor ===",
    `Proxy ${d.proxy} · Node ${d.node} (${d.platform}) · heap limit ${n0(d.heapLimitMb)} MB · memory ${n0(d.totalMemMb)} MB (${n0(d.freeMemMb)} MB free)`,
    `Configs: ${d.configFiles.length ? d.configFiles.join(", ") : "none found"} · record: ${d.record}`];
  const groups: [string, Finding[]][] = [
    ["Setup", d.findings.filter((f) => f.area !== "advice")],
    ["Advice from recorded traffic", d.findings.filter((f) => f.area === "advice")],
  ];
  for (const [title, list] of groups) {
    if (!list.length) continue;
    out.push("", title);
    for (const f of list) {
      out.push(`  ${MARK[f.level]}  ${f.message}`);
      if (f.action) out.push(`         -> ${f.action}`);
    }
  }
  out.push("", `${d.errors} error${d.errors === 1 ? "" : "s"}, ${d.warnings} warning${d.warnings === 1 ? "" : "s"}.${d.report?.events ? " Details: `jdogo-mcp-proxy report`." : ""}`);
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ CLI

export const DOCTOR_HELP = `JDogo MCP Proxy doctor
Usage:
  npx @jdogo/mcp-proxy doctor [options] [-- <server command> [args...]]

Checks Node, the client configs that run the proxy (versions, memory limits, context folders), the usage record,
and turns the recorded traffic into advice per server, such as when adaptive mode cost more than it saved.
Reads local files only. Exit code 1 when a check finds an error.

Options:
  --client <claude-desktop|cursor|codex>  Check this client's config (default: every one of the three that exists)
  --file <path>                           Check this JSON or TOML config
  --start                                 Also start each stdio server (or the command after --), send initialize
                                          and tools/list, and stop it again
  --timeout <seconds>                     How long --start waits for a server (default: 20)
  --record <path>                         Usage record (default: ${defaultRecordPath()}, or $JDOGO_PROXY_RECORD)
  --since <when>, --until <when>          Only advise from this window (30m, 24h, 7d, or a date)
  --session <id|last>, --server <name>    Only this session or server
  --json                                  Print JSON instead of text
`;

export async function runDoctor(
  args: string[],
  out: (s: string) => void = (s) => process.stdout.write(s),
  err: (s: string) => void = (s) => process.stderr.write(s),
  env: DoctorEnv = currentEnv(),
): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) { out(DOCTOR_HELP); return 0; }
  const sep = args.indexOf("--");
  const own = sep < 0 ? args : args.slice(0, sep);
  const cmd = sep < 0 ? [] : args.slice(sep + 1);
  const clients: SupportedClient[] = [];
  const files: string[] = [];
  let start = false;
  let timeout = 20;
  const parsed = parseReportArgs(own, (a, next) => {
    if (a === "--start") { start = true; return true; }
    if (a === "--client") {
      const c = next();
      if (c !== "claude-desktop" && c !== "cursor" && c !== "codex") return `Unsupported --client: ${c} (expected claude-desktop, cursor or codex)`;
      clients.push(c);
      return true;
    }
    if (a === "--file") { const f = next(); if (!f) return "Missing value for --file"; files.push(f); return true; }
    if (a === "--timeout") {
      const v = Number(next());
      if (!Number.isFinite(v) || v <= 0) return "--timeout needs a positive number of seconds";
      timeout = v;
      return true;
    }
    return false;
  });
  if (typeof parsed === "string") { err(`Error: ${parsed}\n${DOCTOR_HELP}`); return 1; }

  const findings: Finding[] = [checkNode(env)];
  const configFiles: string[] = [];
  const servers: ConfigServer[] = [];
  const explicit = clients.length > 0 || files.length > 0;
  const candidates = explicit
    ? [...clients.map((c) => defaultConfigPath(c)), ...files]
    : (["claude-desktop", "cursor", "codex"] as SupportedClient[]).map((c) => defaultConfigPath(c)).filter((f) => existsSync(f));
  for (const f of candidates) {
    if (!existsSync(f)) { findings.push({ level: "error", area: "config", message: `Config file not found: ${f}` }); continue; }
    try {
      servers.push(...readConfigServers(f));
      configFiles.push(f);
    } catch (e) {
      findings.push({ level: "error", area: "config", message: `Cannot read ${f}: ${(e as Error).message}` });
    }
  }
  if (configFiles.length) {
    const wrapped = servers.filter((s) => s.wrapped).length;
    findings.push({ level: wrapped ? "ok" : "info", area: "config", message: `${wrapped} of ${servers.length} stdio servers in ${configFiles.length} config file(s) run through the proxy.`, ...(wrapped ? {} : { action: "Wrap them with `init --client <name>`." }) });
  } else if (!explicit && !cmd.length) {
    findings.push({ level: "info", area: "config", message: "No Claude Desktop, Cursor or Codex config found.", action: "Pass --file <path> for another client's config." });
  }
  findings.push(...checkConfigServers(servers, env));

  if (start) {
    const targets: { name: string; command: string[]; env?: Record<string, string> }[] = cmd.length
      ? [{ name: serverNameFromCommand(cmd), command: cmd }]
      : servers.filter((s) => !s.lens && s.command.length).map((s) => ({ name: s.name, command: s.command, env: s.env }));
    if (!targets.length) findings.push({ level: "info", area: "start", message: "No server to start (lens entries are part of the proxy itself)." });
    for (const t of targets) {
      const r = await startServer(t.command, t.env, timeout * 1000, env.proxyVersion);
      findings.push(r.ok
        ? { level: r.error ? "warn" : "ok", area: "start", server: t.name, message: `${t.name} started in ${n0(r.ms)} ms${r.serverName ? ` (${r.serverName}${r.serverVersion ? ` ${r.serverVersion}` : ""})` : ""}${r.tools !== undefined ? `, ${r.tools} tools` : ""}${r.error ? `; ${r.error}` : ""}.` }
        : { level: "error", area: "start", server: t.name, message: `${t.name} did not start: ${r.error}`, action: `Run the command by hand to see why: ${t.command.join(" ")}` });
    }
  }

  const report = buildReport(parsed.record, parsed.filter, env.now);
  findings.push(...checkRecordFile(parsed.record, report, env));
  findings.push(...adviseFromReport(report, env));

  const result: DoctorResult = {
    proxy: env.proxyVersion, node: env.nodeVersion, platform: env.platform,
    heapLimitMb: Math.round(env.heapLimitBytes / MB), totalMemMb: Math.round(env.totalMemBytes / MB), freeMemMb: Math.round(env.freeMemBytes / MB),
    // env values from a config can hold secrets: never printed, only the variable names are kept
    record: parsed.record, configFiles, servers: servers.map(({ env: e, ...rest }) => (e ? { ...rest, envNames: Object.keys(e) } : rest)), findings, report,
    errors: findings.filter((f) => f.level === "error").length, warnings: findings.filter((f) => f.level === "warn").length,
  };
  out(parsed.json ? JSON.stringify(result, null, 2) + "\n" : formatDoctor(result));
  return result.errors ? 1 : 0;
}

/** 4.4: refresh options in a wrapped server's proxy arguments (and the test-only clock). */
export function checkRefreshOptions(s: Pick<ConfigServer, "name" | "proxyArgs" | "lens">): Finding[] {
  const out: Finding[] = [];
  const a = s.proxyArgs;
  if (a.includes("--clock-file")) {
    out.push({ level: "warn", area: "config", server: s.name, message: `${s.name} runs with --clock-file: data ages come from a file, not the system clock. It is for tests and benchmarks.`, action: "Remove --clock-file outside tests." });
  }
  const refreshFlags = a.filter((x) => /^--refresh-(tools|policy|read-only|rate-limit|timeout-seconds)$/.test(x) || x === "--freshness-info");
  if (s.lens) {
    if (refreshFlags.length) out.push({ level: "error", area: "config", server: s.name, message: `lens ${s.name} has ${refreshFlags.join(", ")}: lens file handles are not refreshed in 4.4, and lens refuses to start with these.`, action: "Remove the refresh options from the lens entry." });
    return out;
  }
  const tools = (optionValue(a, "--refresh-tools") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (!tools.length) {
    if (refreshFlags.some((f) => f !== "--freshness-info")) out.push({ level: "error", area: "config", server: s.name, message: `${s.name} has refresh options without --refresh-tools; the proxy refuses to start.`, action: "Add --refresh-tools <read-only tools>, or remove the refresh options." });
    return out;
  }
  if (!a.includes("--adaptive") && !a.includes("--lazy-threshold")) {
    out.push({ level: "warn", area: "config", server: s.name, message: `${s.name} lists --refresh-tools but runs without --adaptive, so there are no handles to refresh.`, action: "Add --adaptive." });
  }
  const policy = (optionValue(a, "--refresh-policy") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  for (const p of policy) {
    const t = p.split("=")[0];
    if (!tools.includes(t)) out.push({ level: "error", area: "config", server: s.name, message: `${s.name}: --refresh-policy names ${t}, which is not in --refresh-tools; the proxy refuses to start.`, action: `Add ${t} to --refresh-tools or remove it from --refresh-policy.` });
  }
  const confirmed = (optionValue(a, "--refresh-read-only") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const unconfirmed = tools.filter((t) => !confirmed.includes(t));
  if (unconfirmed.length) {
    out.push({ level: "error", area: "config", server: s.name, message: `${s.name}: ${unconfirmed.join(", ")} ${unconfirmed.length > 1 ? "are" : "is"} in --refresh-tools but not confirmed with --refresh-read-only; the proxy refuses to start.`, action: `Check that ${unconfirmed.join(", ")} only read data, then add them to --refresh-read-only.` });
    return out;
  }
  out.push({
    level: "info", area: "config", server: s.name,
    message: `${s.name} may refresh ${tools.join(", ")}${policy.length ? ` (policy: ${policy.join(", ")})` : " (when the agent asks)"}. `
      + `You confirmed ${tools.length > 1 ? "they" : "it"} only read data; each is refreshed only while the server's tool list offers it and does not mark it as writing or destructive.`,
    action: "List only tools that read data. The proxy repeats the agent's own call to them without asking the agent.",
  });
  return out;
}
