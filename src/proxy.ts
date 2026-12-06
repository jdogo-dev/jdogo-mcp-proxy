// The MCP proxy's rules (spec 2.4), ported from the Java reference (jdogo-mcp McpProxy). Every decision and every
// output byte must match the shared vectors in spec/fixtures/mcp_proxy_vectors.json.
import { encode, decode } from "jdogo";
import { instructionFor } from "jdogo/prompt";
import { Json, JsonObject, get, has, isNumber, isObject, parseJson, portable, sameValue } from "./json";
import { countTokens } from "./tokens";
import { pythonToJson } from "./python";

export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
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
}

export function defaultConfig(over: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    minChars: 400, exclude: new Set(), dryRun: false, maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
    maxBlockChars: DEFAULT_MAX_BLOCK_CHARS, maxPendingCalls: DEFAULT_MAX_PENDING_CALLS,
    pendingTtlMillis: DEFAULT_PENDING_TTL_MILLIS, tokenizer: "o200k_base", ...over,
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
  readonly pending = new Map<string, { tool: string; started: number }>();
  readonly tools = new Map<string, ToolStats>();
  droppedCalls = 0;
  expiredCalls = 0;
  cancelledCalls = 0;
  oversizedFrames = 0;
  oversizedBlocks = 0;

  constructor(readonly config: ProxyConfig, readonly clock: () => number = () => Date.now()) {}

  addPending(id: string, tool: string): void {
    const now = this.clock();
    for (const [k, v] of this.pending) { // oldest first: drop the expired ones
      if (now - v.started <= this.config.pendingTtlMillis) break;
      this.pending.delete(k);
      this.expiredCalls++;
    }
    this.pending.delete(id); // a reused id counts as the newest request
    this.pending.set(id, { tool, started: now });
    while (this.pending.size > this.config.maxPendingCalls) {
      this.pending.delete(this.pending.keys().next().value as string);
      this.droppedCalls++;
    }
  }

  takePending(id: string): string | null {
    const info = this.pending.get(id);
    if (!info) return null;
    this.pending.delete(id);
    if (this.clock() - info.started > this.config.pendingTtlMillis) {
      this.expiredCalls++;
      return null;
    }
    return info.tool;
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

export function trackClientLine(st: ProxyState, line: string): void {
  if (!line) return;
  const call = line.includes('"tools/call"');
  if (!call && !line.includes('"notifications/cancelled"')) return;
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
  if (method !== "tools/call") return;
  const id = idKey(get(node, "id"));
  if (id === null) return;
  const params = get(node, "params");
  const tool = isObject(params) && has(params, "name") ? asText(get(params, "name")) : "";
  st.addPending(id, tool);
}

// ------------------------------------------------------------------ server side

interface BlockEdit { index: number; text: string; meta: string }

/** Rewrites one server-to-client message (text without its terminator); returns the same string when nothing changes. */
export function rewriteServerLine(st: ProxyState, line: string): string {
  if (!line || !line.includes('"id"')) return line;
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
    const tool = st.takePending(id);
    if (tool === null) return line;
    const stats = st.stats(tool);
    stats.calls++;

    const error = get(root, "error");
    if (error !== undefined && error !== null) return line;
    const result = get(root, "result");
    if (!isObject(result)) return line;
    if (asBoolean(get(result, "isError"))) return line;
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
      if (original.length < st.config.minChars) continue;
      if (original.length > st.config.maxBlockChars) {
        st.oversizedBlocks++;
        continue;
      }
      // A JSON object or array (rule 3.1), the same value written as a Python literal (rule 3.7), or a few
      // lines of text and then JSON to the end (rule 3.8). Anything else is left untouched.
      const cand = candidate(original);
      if (!cand) continue;
      const value = portable(cand.json);
      if (value === undefined) continue;
      let jdogo: string;
      try {
        jdogo = encode(value);
      } catch {
        continue;
      }
      if (!jdogo) continue;
      try {
        if (!sameValue(value, decode(jdogo))) continue;
      } catch {
        continue;
      }
      const replacement = cand.kept + instructionFor(jdogo) + "\n" + jdogo;
      const jsonTokens = countTokens(original); // throws on special-token text: the message passes unchanged
      const sentTokens = countTokens(replacement);
      if (sentTokens >= jsonTokens) continue;
      const jdogoTokens = countTokens(jdogo);
      const instructionTokens = sentTokens - jdogoTokens;
      const savedTokens = jsonTokens - sentTokens;
      stats.rewrittenBlocks++;
      stats.jsonTokens += jsonTokens;
      stats.jdogoTokensWithInstruction += sentTokens;
      stats.savedTokens += savedTokens;
      rewrittenAny = true;
      if (!st.config.dryRun) {
        edits.push({
          index: i, text: replacement,
          meta: `{"jsonTokens":${jsonTokens},"jdogoTokens":${jdogoTokens},"instructionTokens":${instructionTokens},"savedTokens":${savedTokens},"tokenizer":${JSON.stringify(st.config.tokenizer)}${cand.source ? `,"source":${JSON.stringify(cand.source)}` : ""}}`,
        });
      }
    }
    if (rewrittenAny && edits.length) {
      const spliced = splice(line, edits);
      return spliced ?? line;
    }
    return line;
  } catch {
    return line;
  }
}

// ------------------------------------------------------------------ what a block holds (rules 3.1, 3.7, 3.8)

/** At most this many lines of text before the JSON are kept (rule 3.8)... */
export const MAX_KEPT_LINES = 3;
/** ...and at most this many characters, line breaks included. */
export const MAX_KEPT_CHARS = 1000;

export interface Candidate { json: Json; kept: string; source?: "python" | "lines" }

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
    if (start > MAX_KEPT_CHARS) return undefined;
    const next = start < text.length ? text[start] : "";
    if (next === "[" || next === "{") {
      n = container(text.slice(start));
      if (n !== undefined) return { json: n, kept: text.slice(0, start), source: "lines" };
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ splice (rule 3.4)

interface Member { key: string; start: number; end: number }

function splice(s: string, edits: BlockEdit[]): string | null {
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
    const content = need(members(result.start), "content");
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
    ops.sort((a, b) => b[0] - a[0]);
    let out = s;
    for (const [a, b, ins] of ops) out = out.slice(0, a) + ins + out.slice(b);
    return out;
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
const CANCELLED = enc.encode("notifications/cancelled");

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

/** Notes a client message; the message itself is always forwarded as received. */
export function trackClientMessage(st: ProxyState, message: Uint8Array): void {
  if (!contains(message, TOOLS_CALL) && !contains(message, CANCELLED)) return;
  const text = strictText(message, message.length - terminatorLength(message));
  if (text !== null) trackClientLine(st, text);
}

export type { JsonObject };
