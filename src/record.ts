// The usage record (4.3, opt-in with --record): one JSON line per tool call the proxy saw, so `report` and `doctor`
// can say from a user's own traffic whether the proxy helps and what to change. Local only and no payload
// contents: tool names, token counts, routes, jdogo_ctx operation names and verification outcomes. Never sent anywhere.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import type { RefreshEvent } from "./freshness";

export const RECORD_VERSION = 1;
/** A record file past this size is moved to `<file>.1` (one older file is kept), so the record stays bounded. */
export const RECORD_ROTATE_BYTES = 64 * 1024 * 1024;

/** Where `--record` without a path writes, and where `report` and `doctor` look by default. */
export function defaultRecordPath(): string {
  return process.env.JDOGO_PROXY_RECORD || join(homedir(), ".jdogo", "mcp-proxy-record.jsonl");
}

/** The proxy's own version, from its package.json. */
export function proxyVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const LAUNCHERS = new Set([
  "npx", "npm", "pnpm", "pnpx", "yarn", "bunx", "bun", "node", "deno", "uvx", "uv", "pipx", "python", "python3", "py",
  "docker", "podman", "exec", "run", "dlx", "x", "cmd", "cmd.exe", "/c", "env",
]);

/**
 * A short name for the server from its command when `--name` is not given: the first argument that is not a
 * launcher (npx, uvx, node, docker run, ...) or an option, without a path or a version (`@modelcontextprotocol/server-sqlite`).
 */
export function serverNameFromCommand(command: string[]): string {
  for (const raw of command) {
    if (!raw || raw.startsWith("-")) continue;
    const base = basename(raw.replace(/\\/g, "/")).replace(/\.(cmd|exe|bat|js|mjs|cjs|py)$/i, "");
    if (LAUNCHERS.has(base.toLowerCase())) continue;
    // keep a scoped npm name whole, drop a trailing @version
    const name = raw.startsWith("@") ? raw.replace(/^(@[^/]+\/[^@]+)@.*$/, "$1") : base.replace(/@[^@/]*$/, "") || base;
    return name.slice(0, 80);
  }
  return "server";
}

export type CallRoute = "jdogo" | "lazy_handle" | "delta_unchanged" | "delta_patch" | "json";

/** One tool call's response, as the proxy saw it. Token fields cover the JSON blocks it measured. */
export interface CallEvent {
  t: "call";
  tool: string;
  /** The response was a JSON-RPC error or `isError`. */
  error?: boolean;
  /** Text blocks in the response, and their total length (characters). */
  blocks: number;
  chars: number;
  /** JSON blocks the proxy measured: their tokens as JSON, what it sent, and what format-only JDogo would have sent. */
  measured: number;
  jsonTokens: number;
  sentTokens: number;
  plainTokens: number;
  /** Blocks per route, for the measured blocks. */
  routes: Partial<Record<CallRoute, number>>;
  /** JSON blocks left as they were because JDogo would not read back as exactly the same values. */
  notExact: number;
  /** The largest measured table: its JSON tokens and its rows (0 when not a table). */
  maxTokens: number;
  maxRows: number;
}

export type Verification = "passed" | "mismatch" | "incomplete" | "not_checked" | "skipped" | "none" | "error";

/** One `jdogo_ctx` call answered by the proxy. */
export interface CtxEvent {
  t: "ctx";
  op: string;
  /** The tool whose result the handle holds, when the handle is known. */
  tool?: string;
  verified: Verification;
  /** Tokens of the call's arguments and of the answer. */
  argTokens: number;
  replyTokens: number;
}

export interface SessionEvent {
  t: "start";
  proxy: string;
  node: string;
  platform: string;
  adaptive: boolean;
  lazyThreshold: number;
  deltaSync: boolean;
  dryRun: boolean;
  mode: string;
  tokenizer: string;
  minChars: number;
}

export interface EndEvent {
  t: "end";
  oversizedFrames: number;
  oversizedBlocks: number;
  expiredCalls: number;
  droppedCalls: number;
  cancelledCalls: number;
}

/** 4.4: one refresh decision (see RefreshEvent in freshness.ts); metadata only. */
export type RefreshRecord = { t: "refresh" } & RefreshEvent;

export type RecordBody = CallEvent | CtxEvent | SessionEvent | EndEvent | RefreshRecord;
export type RecordEvent = RecordBody & { v: number; ts: string; session: string; server: string };

/** Maps a `verified` value of a jdogo_ctx answer to one outcome. */
export function verificationOf(text: string, isError: boolean | undefined): Verification {
  if (isError) return "error";
  let v: unknown;
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    v = o && typeof o === "object" ? o.verified : undefined;
  } catch {
    return "none";
  }
  if (typeof v !== "string") return "none";
  if (v === "passed") return "passed";
  if (v.startsWith("mismatch")) return "mismatch";
  if (v.startsWith("incomplete")) return "incomplete";
  if (v === "skipped") return "skipped";
  if (v.startsWith("not checked")) return "not_checked";
  return "none";
}

/**
 * Appends events to the record file: created 0600 in a 0700 folder, one line per event, each line written with
 * a single append so several proxies can share one file. A failure to write never affects the session; it is
 * reported once on stderr and recording stops.
 */
export class Recorder {
  private writes = 0;
  private failed = false;

  constructor(
    readonly file: string,
    readonly session: string,
    readonly server: string,
    private readonly clock: () => number = () => Date.now(),
    private readonly warn: (s: string) => void = (s) => process.stderr.write(s),
  ) {}

  write(body: RecordBody): void {
    if (this.failed) return;
    try {
      if (this.writes === 0) {
        const dir = dirname(this.file);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      if (this.writes % 256 === 0) this.rotateIfLarge();
      const line = JSON.stringify({ v: RECORD_VERSION, ts: new Date(this.clock()).toISOString(), session: this.session, server: this.server, ...body });
      appendFileSync(this.file, line + "\n", { encoding: "utf8", mode: 0o600 });
      if (this.writes === 0) {
        try { chmodSync(this.file, 0o600); } catch { /* not ours to change */ }
      }
      this.writes++;
    } catch (e) {
      this.failed = true;
      this.warn(`jdogo-mcp-proxy: cannot write the usage record ${this.file} (${(e as Error).message}); recording stopped.\n`);
    }
  }

  private rotateIfLarge(): void {
    let size = 0;
    try { size = statSync(this.file).size; } catch { return; }
    if (size < RECORD_ROTATE_BYTES) return;
    try { renameSync(this.file, this.file + ".1"); } catch { /* another proxy rotated it first */ }
  }
}

/** Reads a record file (and its rotated `.1` before it). Lines that are not events are counted, not fatal. */
export function readRecord(file: string): { events: RecordEvent[]; badLines: number; files: string[] } {
  const events: RecordEvent[] = [];
  const files: string[] = [];
  let badLines = 0;
  for (const f of [file + ".1", file]) {
    let text: string;
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    files.push(f);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as RecordEvent;
        if (e && typeof e === "object" && typeof e.t === "string" && typeof e.ts === "string"
          && typeof e.session === "string" && typeof e.server === "string") events.push(e);
        else badLines++;
      } catch {
        badLines++; // e.g. a line cut short by a crash
      }
    }
  }
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { events, badLines, files };
}
