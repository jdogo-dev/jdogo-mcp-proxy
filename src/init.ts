// Safe one-command config wrapper & unwrapper for MCP clients:
//   npx -y @jdogo/mcp-proxy init [--client claude-desktop|cursor|codex] [--file <path>] [--server <name>] [--no-adaptive] [--dry-run]
//   npx -y @jdogo/mcp-proxy unwrap [--client claude-desktop|cursor|codex] [--file <path>] [--server <name>] [--dry-run]
// Always creates a timestamped backup before modifying a config file, replaces the file atomically, never
// double-wraps a server, never touches URL-only remote MCP entries, and skips (with a reason) any entry it cannot
// read exactly instead of guessing.
import { constants, copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { homedir } from "os";
import { dirname, join } from "path";
import { defaultRecordPath } from "./record";

export type SupportedClient = "claude-desktop" | "cursor" | "codex";

export interface InitOptions {
  action: "init" | "unwrap";
  client?: SupportedClient;
  file?: string;
  servers?: Set<string>;
  adaptive: boolean;
  report: boolean;
  pkgSpec: string;
  dryRun: boolean;
  /** 4.3: add --record <path> --name <server key> to each wrapped server, so `report` and `doctor` can tell them apart. */
  record?: string;
  /** 4.4: refresh options for the one server named with --server (tool names belong to one server). */
  refreshArgs?: string[];
}

export interface InitResult {
  file: string;
  backup?: string;
  changed: string[];
  skipped: string[];
  dryRun: boolean;
  preview?: string;
}

const INIT_HELP = `JDogo MCP Proxy Config Installer
Usage:
  npx -y @jdogo/mcp-proxy init [options]     Wrap MCP servers in a client config with JDogo
  npx -y @jdogo/mcp-proxy unwrap [options]   Restore original MCP server commands

Options:
  --client <claude-desktop|cursor|codex>  Target MCP client config (auto-resolves standard path)
  --file <path>                           Explicit JSON or TOML config file path
  --server <a,b>                          Only wrap/unwrap named server(s) (default: all stdio servers)
  --no-adaptive                           Wrap in 3.2.0 format-only mode (without --adaptive)
  --report                                Include --report in the wrapped proxy arguments
  --record [path]                         Include --record [path] --name <server> (a local usage record for
                                          \`report\` and \`doctor\`; default path ${defaultRecordPath()})
  --refresh-tools <a,b>                   Experimental, with --server naming one server: tools the proxy may call
                                          again for fresh answers (read-only tools only)
  --refresh-read-only <a,b>               Your confirmation that each of those only reads data (required
                                          for every tool in --refresh-tools)
  --refresh-policy <t=max_age:S,...>      The proxy refreshes these tools itself past S seconds
  --refresh-rate-limit <N>                Most refreshes per tool per minute (default 6)
                                          (a server that is already wrapped: unwrap it first, then init again)
  --pkg <spec>                            Package spec for npx (default: this version and up, e.g. @jdogo/mcp-proxy@^4.0.0)
  --dry-run                               Show what would change without writing to disk
`;

export function defaultConfigPath(client: SupportedClient): string {
  const home = homedir();
  if (client === "claude-desktop") {
    if (process.platform === "darwin") {
      return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    }
    if (process.platform === "win32") {
      return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
    }
    return join(home, ".config", "Claude", "claude_desktop_config.json");
  }
  if (client === "cursor") {
    const projectCfg = join(process.cwd(), ".cursor", "mcp.json");
    return existsSync(projectCfg) ? projectCfg : join(home, ".cursor", "mcp.json");
  }
  return join(home, ".codex", "config.toml");
}

/**
 * The package spec `init` writes by default: this proxy's own major version and up, e.g. `@jdogo/mcp-proxy@^4.0.0`.
 * A bare `@jdogo/mcp-proxy` could resolve to an older cached major that rejects `--adaptive`
 * (3.2.0 exits with "Unknown proxy option").
 */
export function defaultPkgSpec(): string {
  try {
    const version = (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version?: string }).version;
    if (version && /^\d+\.\d+\.\d+/.test(version)) return `@jdogo/mcp-proxy@^${version}`;
  } catch { /* fall through */ }
  return "@jdogo/mcp-proxy@^4.0.0";
}

const PROXY_MARK = /@jdogo\/mcp-proxy|jdogo-mcp-proxy/;

/** True if the entry already runs the proxy: its command is the proxy, or an argument before `--` names it. */
export function isWrappedEntry(command: string, args: string[], pkgSpec?: string): boolean {
  if (PROXY_MARK.test(command)) return true;
  const sep = args.indexOf("--");
  const head = sep < 0 ? args : args.slice(0, sep);
  return head.some((a) => PROXY_MARK.test(a) || (pkgSpec !== undefined && a === pkgSpec));
}

export function wrapCommand(
  command: string,
  args: string[],
  opts: Pick<InitOptions, "adaptive" | "report" | "pkgSpec" | "record" | "refreshArgs">,
  serverName?: string,
): { command: string; args: string[] } {
  const proxyArgs: string[] = ["-y", opts.pkgSpec];
  if (opts.adaptive) proxyArgs.push("--adaptive");
  if (opts.report) proxyArgs.push("--report");
  if (opts.record) {
    proxyArgs.push("--record", opts.record);
    const name = serverName?.replace(/[^\w.@/:+-]/g, "_").slice(0, 80);
    if (name) proxyArgs.push("--name", name);
  }
  if (opts.refreshArgs?.length) proxyArgs.push(...opts.refreshArgs);
  proxyArgs.push("--", command, ...args);
  return { command: "npx", args: proxyArgs };
}

export function unwrapCommand(command: string, args: string[], pkgSpec?: string): { command: string; args: string[] } | null {
  if (!isWrappedEntry(command, args, pkgSpec)) return null;
  const sep = args.indexOf("--");
  if (sep < 0 || sep + 1 >= args.length) return null;
  return { command: args[sep + 1], args: args.slice(sep + 2) };
}

/** Transforms a JSON mcpServers config (Claude Desktop, Cursor, etc.). */
export function transformJsonConfig(
  rawText: string,
  opts: InitOptions,
): { text: string; changed: string[]; skipped: string[] } {
  const doc = JSON.parse(rawText) as { mcpServers?: Record<string, Record<string, unknown>> };
  if (!doc || typeof doc !== "object" || !doc.mcpServers || typeof doc.mcpServers !== "object") {
    throw new Error('JSON config has no "mcpServers" object.');
  }
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const [name, entry] of Object.entries(doc.mcpServers)) {
    if (opts.servers && !opts.servers.has(name)) continue;
    if (!entry || typeof entry !== "object" || typeof entry.command !== "string") {
      skipped.push(`${name} (not a stdio command)`);
      continue;
    }
    const cmd = entry.command;
    if (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every((x) => typeof x === "string"))) {
      skipped.push(`${name} (args is not an array of strings; edit by hand)`);
      continue;
    }
    const args = (entry.args as string[] | undefined) ?? [];
    if (opts.action === "init") {
      if (isWrappedEntry(cmd, args, opts.pkgSpec)) {
        skipped.push(`${name} (already wrapped)`);
        continue;
      }
      const wrapped = wrapCommand(cmd, args, opts, name);
      entry.command = wrapped.command;
      entry.args = wrapped.args;
      changed.push(name);
    } else {
      const unwrapped = unwrapCommand(cmd, args, opts.pkgSpec);
      if (!unwrapped) {
        skipped.push(`${name} (not wrapped)`);
        continue;
      }
      entry.command = unwrapped.command;
      entry.args = unwrapped.args;
      changed.push(name);
    }
  }
  return { text: JSON.stringify(doc, null, 2) + "\n", changed, skipped };
}

// ------------------------------------------------------------------ Codex TOML
//
// A small TOML reader for the parts of `config.toml` that `init` edits: table headers, `command = <string>` and
// `args = <array of strings>`, including multi-line arrays, comments, `#` inside strings, literal strings and all
// basic-string escapes. Anything it cannot read exactly (multi-line strings, inline tables, dotted keys) is reported
// as skipped and left untouched; the edited text is read back before it is written, so `init` never writes a file
// that it cannot parse again.

type Scan<T> = { value: T; end: number } | null;

const HEADER_RE = /^\s*\[(\[)?(.*?)\](\])?\s*(?:#.*)?$/;
const KEY_RE = /^\s*((?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*)\s*=\s*/;

/** Splits a TOML dotted key (`mcp_servers."my.server"`) into its parts; null if it is not a valid key. */
export function parseDottedKey(raw: string): string[] | null {
  const parts: string[] = [];
  let i = 0;
  const n = raw.length;
  const skipWs = () => { while (i < n && (raw[i] === " " || raw[i] === "\t")) i++; };
  skipWs();
  while (i < n) {
    if (raw[i] === '"') {
      const r = scanBasicString(raw, i);
      if (!r) return null;
      parts.push(r.value);
      i = r.end;
    } else if (raw[i] === "'") {
      const close = raw.indexOf("'", i + 1);
      if (close < 0) return null;
      parts.push(raw.slice(i + 1, close));
      i = close + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(raw.slice(i));
      if (!m) return null;
      parts.push(m[0]);
      i += m[0].length;
    }
    skipWs();
    if (i >= n) break;
    if (raw[i] !== ".") return null;
    i++;
    skipWs();
  }
  return parts.length > 0 ? parts : null;
}

const SIMPLE_ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

function scanBasicString(text: string, pos: number): Scan<string> {
  if (text[pos] !== '"' || text.startsWith('"""', pos)) return null;
  let out = "";
  let i = pos + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') return { value: out, end: i + 1 };
    if (c === "\n" || c === "\r") return null;
    if (c !== "\\") { out += c; i++; continue; }
    const e = text[i + 1];
    if (e !== undefined && SIMPLE_ESCAPES[e] !== undefined) { out += SIMPLE_ESCAPES[e]; i += 2; continue; }
    if (e === "u" || e === "U" || e === "x") {
      const len = e === "u" ? 4 : e === "U" ? 8 : 2;
      const hex = text.slice(i + 2, i + 2 + len);
      if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += 2 + len;
      continue;
    }
    return null;
  }
  return null;
}

function scanString(text: string, pos: number): Scan<string> {
  if (text[pos] === '"') return scanBasicString(text, pos);
  if (text[pos] === "'" && !text.startsWith("'''", pos)) {
    const close = text.indexOf("'", pos + 1);
    if (close < 0 || /[\r\n]/.test(text.slice(pos + 1, close))) return null;
    return { value: text.slice(pos + 1, close), end: close + 1 };
  }
  return null;
}

/** Skips spaces, tabs, newlines and comments (inside an array). */
function skipWsCommentsNl(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") { i++; continue; }
    if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    break;
  }
  return i;
}

/** Reads `[ "a", 'b', ... ]` (multi-line, comments, trailing comma); null for anything but strings. */
function scanStringArray(text: string, pos: number): Scan<string[]> {
  if (text[pos] !== "[") return null;
  const items: string[] = [];
  let i = skipWsCommentsNl(text, pos + 1);
  if (text[i] === "]") return { value: items, end: i + 1 };
  while (i < text.length) {
    const s = scanString(text, i);
    if (!s) return null;
    items.push(s.value);
    i = skipWsCommentsNl(text, s.end);
    if (text[i] === ",") i = skipWsCommentsNl(text, i + 1);
    else if (text[i] !== "]") return null;
    if (text[i] === "]") return { value: items, end: i + 1 };
  }
  return null;
}

/** Skips any TOML value we do not edit (so lines inside a multi-line array or string are not read as keys). */
function skipOtherValue(text: string, pos: number): number {
  if (text.startsWith('"""', pos) || text.startsWith("'''", pos)) {
    const q = text.slice(pos, pos + 3);
    const close = text.indexOf(q, pos + 3);
    return close < 0 ? text.length : close + 3;
  }
  if (text[pos] === "[" || text[pos] === "{") {
    let depth = 0;
    let i = pos;
    while (i < text.length) {
      const c = text[i];
      if (c === '"' || c === "'") {
        if (text.startsWith('"""', i) || text.startsWith("'''", i)) { i = skipOtherValue(text, i); continue; }
        const s = scanString(text, i);
        i = s ? s.end : i + 1;
        continue;
      }
      if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
      if (c === "[" || c === "{") depth++;
      if ((c === "]" || c === "}") && --depth === 0) return i + 1;
      i++;
    }
    return text.length;
  }
  return pos;
}

/** After a value: only spaces and an optional comment may follow on the line. */
function restOfLine(text: string, pos: number): { comment: string; lineEnd: number } | null {
  let i = pos;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  const nl = text.indexOf("\n", i);
  const lineEnd = nl < 0 ? text.length : nl;
  const contentEnd = text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
  const rest = text.slice(i, contentEnd);
  if (rest !== "" && !rest.startsWith("#")) return null;
  return { comment: rest, lineEnd: contentEnd };
}

interface KeySpan {
  start: number; // offset of the line start
  end: number; // offset of the line's end, before any \r\n
  comment: string;
}

export interface CodexServer {
  name: string;
  command?: { value: string } & KeySpan;
  args?: { value: string[] } & KeySpan;
  /** A `required` key in the table; `ours` when init wrote it (REQUIRED_LINE), so unwrap removes it. */
  required?: { start: number; next: number; ours: boolean; value: boolean };
  problem?: string;
}

/**
 * Written under a server init wraps for Codex. Codex 0.160 builds the model's tool list without waiting for MCP servers
 * that are still starting; a model that looks early finds no tools and gives up. Measured (jdogo hub,
 * results/discovery): the lens tools were found in 14 of 100 cold starts without it and 100 of 100 with it. A required
 * server is waited for, at the cost that Codex will not start when the server fails to.
 */
export const REQUIRED_LINE = "required = true # added by @jdogo/mcp-proxy init: Codex waits for this server before the first turn";

/** Finds the `[mcp_servers.<name>]` tables and reads their `command` and `args` keys. */
export function readCodexServers(text: string): { servers: CodexServer[]; skipped: string[] } {
  const servers: CodexServer[] = [];
  const skipped: string[] = [];
  let current: CodexServer | null = null;
  let inRoot = true; // keys before any table header
  let inMcpServersTable = false;
  let lineStart = 0;
  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
    let next = nl < 0 ? text.length : nl + 1;
    const keyMatch = KEY_RE.exec(line);
    const header = keyMatch ? null : HEADER_RE.exec(line);
    if (header) {
      const path = header[1] ? null : parseDottedKey(header[2]);
      current = null;
      inRoot = false;
      inMcpServersTable = false;
      if (path && path[0] === "mcp_servers") {
        if (path.length === 1) inMcpServersTable = true;
        else if (path.length === 2) { current = { name: path[1] }; servers.push(current); }
      }
    } else if (keyMatch) {
      const keyPath = parseDottedKey(keyMatch[1]) ?? [];
      const valuePos = lineStart + keyMatch[0].length;
      const inline = inMcpServersTable || (inRoot && keyPath[0] === "mcp_servers");
      if (inline) {
        const name = inMcpServersTable ? keyPath[0] : keyPath[1];
        if (name) skipped.push(`${name} (inline table or dotted keys under mcp_servers; edit by hand)`);
      } else if (current && keyPath.length === 1 && keyPath[0] === "command") {
        const s = scanString(text, valuePos);
        const rest = s && restOfLine(text, s.end);
        if (!s || !rest) current.problem = "command is not a single-line string";
        else if (current.command) current.problem = "command is set twice";
        else current.command = { value: s.value, start: lineStart, end: rest.lineEnd, comment: rest.comment };
      } else if (current && keyPath.length === 1 && keyPath[0] === "args") {
        const a = scanStringArray(text, valuePos);
        const rest = a && restOfLine(text, a.end);
        if (!a || !rest) current.problem = "args is not an array of strings";
        else if (current.args) current.problem = "args is set twice";
        else {
          current.args = { value: a.value, start: lineStart, end: rest.lineEnd, comment: rest.comment };
          const nl2 = text.indexOf("\n", rest.lineEnd);
          next = nl2 < 0 ? text.length : nl2 + 1;
        }
      } else if (current && keyPath.length === 1 && keyPath[0] === "required") {
        current.required = { start: lineStart, next, ours: line.trim() === REQUIRED_LINE, value: /=\s*true\b/.test(line) };
        const end = skipOtherValue(text, valuePos);
        if (end > lineEnd) current.problem = "required spans several lines";
      } else if (current && (keyPath[0] === "command" || keyPath[0] === "args")) {
        current.problem = "dotted command/args keys are not supported";
      } else {
        const end = skipOtherValue(text, valuePos);
        if (end > lineEnd) {
          const nl2 = text.indexOf("\n", end);
          next = nl2 < 0 ? text.length : nl2 + 1;
        }
      }
    }
    lineStart = next;
  }
  return { servers, skipped };
}

const tomlString = (s: string) => JSON.stringify(s); // JSON escapes are all valid TOML basic-string escapes
const tomlArray = (a: string[]) => `[${a.map(tomlString).join(", ")}]`;

/** Transforms Codex TOML `[mcp_servers.<name>]` tables while keeping every other byte of the file. */
export function transformCodexToml(
  rawText: string,
  opts: InitOptions,
): { text: string; changed: string[]; skipped: string[] } {
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const { servers, skipped } = readCodexServers(rawText);
  const changed: string[] = [];
  const expected = new Map<string, { command: string; args: string[] }>();
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const withComment = (line: string, comment: string) => (comment ? `${line} ${comment}` : line);
  for (const sec of servers) {
    if (opts.servers && !opts.servers.has(sec.name)) continue;
    if (sec.problem) { skipped.push(`${sec.name} (${sec.problem}; edit by hand)`); continue; }
    if (!sec.command) { skipped.push(`${sec.name} (not a stdio command)`); continue; }
    const cmd = sec.command.value;
    const args = sec.args ? sec.args.value : [];
    const next = opts.action === "init"
      ? (isWrappedEntry(cmd, args, opts.pkgSpec) ? null : wrapCommand(cmd, args, opts, sec.name))
      : unwrapCommand(cmd, args, opts.pkgSpec);
    if (!next) { skipped.push(`${sec.name} (${opts.action === "init" ? "already wrapped" : "not wrapped"})`); continue; }
    const commandLine = withComment(`command = ${tomlString(next.command)}`, sec.command.comment);
    // init: make Codex wait for the server (unless the table already says); unwrap: remove only the line init wrote
    const addRequired = opts.action === "init" && !sec.required ? eol + REQUIRED_LINE : "";
    if (opts.action === "unwrap" && sec.required?.ours) edits.push({ start: sec.required.start, end: sec.required.next, text: "" });
    if (sec.args) {
      edits.push({ start: sec.command.start, end: sec.command.end, text: commandLine });
      edits.push({ start: sec.args.start, end: sec.args.end, text: withComment(`args = ${tomlArray(next.args)}`, sec.args.comment) + addRequired });
    } else {
      edits.push({ start: sec.command.start, end: sec.command.end, text: commandLine + eol + `args = ${tomlArray(next.args)}` + addRequired });
    }
    expected.set(sec.name, next);
    changed.push(sec.name);
  }
  let text = rawText;
  for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  // Read the result back: each changed server must parse cleanly and hold exactly the new command and args.
  if (changed.length > 0) {
    const check = readCodexServers(text);
    for (const name of changed) {
      const s = check.servers.find((x) => x.name === name);
      const want = expected.get(name)!;
      if (!s || s.problem || !s.command || !s.args || s.command.value !== want.command
          || JSON.stringify(s.args.value) !== JSON.stringify(want.args)) {
        throw new Error(`Could not safely edit [mcp_servers.${name}]; the file was not changed.`);
      }
    }
  }
  return { text, changed, skipped };
}

export function applyInit(opts: InitOptions): InitResult {
  const file = opts.file ?? (opts.client ? defaultConfigPath(opts.client) : "");
  if (!file) throw new Error("Specify --client <claude-desktop|cursor|codex> or --file <path>.");
  if (!existsSync(file)) throw new Error(`Config file not found: ${file}`);

  const raw = readFileSync(file, "utf8");
  const isToml = file.endsWith(".toml") || (opts.client === "codex" && !file.endsWith(".json"));
  const res = isToml ? transformCodexToml(raw, opts) : transformJsonConfig(raw, opts);

  if (opts.dryRun || res.changed.length === 0) {
    return { file, changed: res.changed, skipped: res.skipped, dryRun: opts.dryRun, preview: res.text };
  }

  // Write through a symlink to its target, keep the file's permissions, and never leave a half-written config:
  // back up first (never overwriting an older backup), then write a temp file next to it and rename it into place.
  const target = realpathSync(file);
  const mode = statSync(target).mode & 0o777;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backup = `${file}.bak.${stamp}`;
  for (let n = 1; existsSync(backup); n++) backup = `${file}.bak.${stamp}.${n}`;
  copyFileSync(target, backup, constants.COPYFILE_EXCL);
  const tmp = join(dirname(target), `.${randomBytes(6).toString("hex")}.jdogo-init.tmp`);
  try {
    writeFileSync(tmp, res.text, { encoding: "utf8", mode, flag: "wx" });
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { file, backup, changed: res.changed, skipped: res.skipped, dryRun: false };
}

export function runInitCli(
  action: "init" | "unwrap",
  args: string[],
  out: (s: string) => void = (s) => process.stdout.write(s),
  err: (s: string) => void = (s) => process.stderr.write(s),
): number {
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    out(INIT_HELP);
    return args.length === 0 ? 1 : 0;
  }
  const opts: InitOptions = {
    action,
    adaptive: true,
    report: false,
    pkgSpec: defaultPkgSpec(),
    dryRun: false,
  };
  const refresh = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--client" && i + 1 < args.length) {
      const c = args[++i];
      if (c !== "claude-desktop" && c !== "cursor" && c !== "codex") {
        err(`Error: Unsupported --client: ${c} (expected claude-desktop, cursor, or codex)\n`);
        return 1;
      }
      opts.client = c;
    } else if (a === "--file" && i + 1 < args.length) {
      opts.file = args[++i];
    } else if (a === "--server" && i + 1 < args.length) {
      opts.servers = new Set(args[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "--pkg" && i + 1 < args.length) {
      opts.pkgSpec = args[++i];
    } else if (a === "--no-adaptive") {
      opts.adaptive = false;
    } else if (a === "--report") {
      opts.report = true;
    } else if (a === "--record" || a.startsWith("--record=")) {
      if (action !== "init") { err(`Error: --record is an init option\n`); return 1; }
      opts.record = a.includes("=") ? a.slice(a.indexOf("=") + 1) : i + 1 < args.length && !args[i + 1].startsWith("--") ? args[++i] : defaultRecordPath();
      if (!opts.record) { err("Error: Missing value for --record\n"); return 1; }
    } else if ((a === "--refresh-tools" || a === "--refresh-read-only" || a === "--refresh-policy" || a === "--refresh-rate-limit") && i + 1 < args.length) {
      if (action !== "init") { err(`Error: ${a} is an init option\n`); return 1; }
      refresh.set(a, args[++i]);
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else {
      err(`Error: Unknown option for ${action}: ${a}\n${INIT_HELP}`);
      return 1;
    }
  }
  if (refresh.size > 0) {
    const bad = refreshOptionsError(refresh, opts);
    if (bad) { err(`Error: ${bad}\n`); return 1; }
    opts.refreshArgs = [];
    for (const k of ["--refresh-tools", "--refresh-read-only", "--refresh-policy", "--refresh-rate-limit"]) {
      const v = refresh.get(k);
      if (v !== undefined) opts.refreshArgs.push(k, v);
    }
  }
  try {
    const res = applyInit(opts);
    const verb = action === "init" ? "Wrapped" : "Restored";
    out(`${opts.dryRun ? "[dry-run] " : ""}${verb} ${res.changed.length} server(s) in ${res.file}: ${res.changed.join(", ") || "(none)"}\n`);
    if (res.skipped.length > 0) out(`Skipped: ${res.skipped.join(", ")}\n`);
    if (res.backup) out(`Backup saved: ${res.backup}\n`);
    return 0;
  } catch (e) {
    err(`Error: ${(e as Error).message}\n`);
    return 1;
  }
}

const TOOL_NAME = /^[\w.\/:-]{1,128}$/;

/** 4.4: the same rules the proxy applies to its refresh options, checked before a config is written. */
export function refreshOptionsError(refresh: Map<string, string>, opts: Pick<InitOptions, "servers" | "adaptive">): string | undefined {
  if (!opts.servers || opts.servers.size !== 1) return "refresh options need --server naming exactly one server (tool names belong to one server)";
  if (!opts.adaptive) return "refresh options need adaptive mode (drop --no-adaptive)";
  const list = (k: string) => (refresh.get(k) ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const tools = list("--refresh-tools");
  if (tools.length === 0) return "--refresh-read-only, --refresh-policy and --refresh-rate-limit need --refresh-tools";
  if (!tools.every((t) => TOOL_NAME.test(t))) return `--refresh-tools needs a comma-separated list of tool names: ${refresh.get("--refresh-tools")}`;
  for (const t of list("--refresh-read-only")) if (!tools.includes(t)) return `--refresh-read-only names ${t}, which is not in --refresh-tools`;
  const unconfirmed = tools.filter((t) => !list("--refresh-read-only").includes(t));
  if (unconfirmed.length) return `confirm that ${unconfirmed.join(", ")} only read data with --refresh-read-only (required for every tool in --refresh-tools)`;
  if (refresh.has("--refresh-policy")) {
    const parts = list("--refresh-policy");
    if (parts.length === 0) return "--refresh-policy needs at least one tool=max_age:SECONDS";
    for (const part of parts) {
      const m = /^([\w.\/:-]{1,128})=max_age:(\d{1,6})$/.exec(part);
      if (!m) return `--refresh-policy entries look like tool=max_age:SECONDS: ${part}`;
      if (!tools.includes(m[1])) return `--refresh-policy names ${m[1]}, which is not in --refresh-tools`;
    }
  }
  const rl = refresh.get("--refresh-rate-limit");
  if (rl !== undefined && !(/^\d+$/.test(rl) && Number(rl) >= 1 && Number(rl) <= 1000)) return `--refresh-rate-limit needs a whole number from 1 to 1000: ${rl}`;
  return undefined;
}
