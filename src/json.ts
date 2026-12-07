// A strict JSON reader for the proxy: it rejects duplicate keys and keeps each number's spelling, so the proxy can
// decide exactly as the Java reference does (spec 2.4 rules 1.2 and 3.2). JSON.parse can do neither.

export type Json = null | boolean | string | JsonNumber | Json[] | JsonObject;
/** An object as an ordered list of members (duplicate keys are rejected while reading). */
export interface JsonObject { kind: "object"; members: [string, Json][] }
/** A number with its exact spelling from the input. */
export interface JsonNumber { kind: "number"; text: string }

export class JsonError extends Error {}

/** Jackson 2.23's default read limits: deeper, longer or larger input is an error, as it is for the Java proxy. */
const MAX_DEPTH = 1000, MAX_NUMBER = 1000, MAX_NAME = 50_000, MAX_STRING = 20_000_000;

export function parseJson(s: string): Json {
  let i = 0;
  let depth = 0;
  const ws = () => { while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++; };
  const value = (): Json => {
    ws();
    const c = s[i];
    if (c === "{") {
      if (++depth > MAX_DEPTH) throw new JsonError("nesting too deep");
      i++;
      const members: [string, Json][] = [];
      const seen = new Set<string>();
      ws();
      if (s[i] === "}") { i++; depth--; return { kind: "object", members }; }
      for (;;) {
        ws();
        if (s[i] !== '"') throw new JsonError("expected a key");
        const k = str();
        if (k.length > MAX_NAME) throw new JsonError("key too long");
        if (seen.has(k)) throw new JsonError("duplicate key " + k);
        seen.add(k);
        ws();
        if (s[i++] !== ":") throw new JsonError("expected :");
        members.push([k, value()]);
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "}") { i++; depth--; return { kind: "object", members }; }
        throw new JsonError("expected , or }");
      }
    }
    if (c === "[") {
      if (++depth > MAX_DEPTH) throw new JsonError("nesting too deep");
      i++;
      const out: Json[] = [];
      ws();
      if (s[i] === "]") { i++; depth--; return out; }
      for (;;) {
        out.push(value());
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "]") { i++; depth--; return out; }
        throw new JsonError("expected , or ]");
      }
    }
    if (c === '"') return str();
    if (s.startsWith("true", i)) { i += 4; return true; }
    if (s.startsWith("false", i)) { i += 5; return false; }
    if (s.startsWith("null", i)) { i += 4; return null; }
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(s.slice(i, i + 4096));
    if (!m || m[0].length === 0) throw new JsonError("unexpected character at " + i);
    if (m[0].length > MAX_NUMBER) throw new JsonError("number too long");
    i += m[0].length;
    return { kind: "number", text: m[0] };
  };
  const str = (): string => {
    const start = i;
    i++;
    for (;;) {
      if (i >= s.length) throw new JsonError("unterminated string");
      const ch = s.charCodeAt(i);
      if (ch === 0x22) { i++; break; }
      if (ch === 0x5c) { i += 2; continue; }
      if (ch < 0x20) throw new JsonError("control character in string");
      i++;
    }
    const v = JSON.parse(s.slice(start, i)) as string;
    if (v.length > MAX_STRING) throw new JsonError("string too long");
    return v;
  };
  const v = value();
  ws();
  if (i !== s.length) throw new JsonError("trailing characters");
  return v;
}

export const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v) && v.kind === "object";
export const isNumber = (v: Json | undefined): v is JsonNumber => typeof v === "object" && v !== null && !Array.isArray(v) && v.kind === "number";
export const get = (o: JsonObject, key: string): Json | undefined => o.members.find(([k]) => k === key)?.[1];
export const has = (o: JsonObject, key: string): boolean => o.members.some(([k]) => k === key);

/** Same decimal value: compares the digits and exponent of two number spellings exactly. */
export function sameDecimal(a: string, b: string): boolean {
  const norm = (t: string): string => {
    const m = /^(-?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(t);
    if (!m) return t;
    let digits = (m[2] + (m[3] ?? "")).replace(/^0+/, "");
    let exp = BigInt(m[4] ?? "0") - BigInt((m[3] ?? "").length);
    if (digits === "") return "0";
    const trailing = digits.length - digits.replace(/0+$/, "").length;
    digits = digits.slice(0, digits.length - trailing);
    exp += BigInt(trailing);
    return (m[1] === "-" ? "-" : "") + digits + "e" + exp.toString();
  };
  return norm(a) === norm(b);
}

const ARRAY_INDEX = /^(0|[1-9][0-9]{0,9})$/;

/**
 * The value as every JDogo reader holds it exactly, or undefined when some value can't be (spec 2.4 rule 3.2):
 * integers as number (when safe) or bigint; a decimal as a number only when the number's shortest spelling is the
 * same decimal; object keys in order, refusing array-index keys that JavaScript would move to the front.
 */
export function portable(v: Json): unknown {
  try {
    return toPortable(v);
  } catch (e) {
    if (e instanceof NotPortable) return undefined;
    throw e;
  }
}

class NotPortable extends Error {}

/** An integer as the readable encoders write it with every digit: a number below 1e15, a bigint from there on. */
function integer(b: bigint): number | bigint {
  return b > -1000000000000000n && b < 1000000000000000n ? Number(b) : b;
}

function toPortable(v: Json): unknown {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(toPortable);
  if (v.kind === "number") {
    const t = v.text;
    if (!/[.eE]/.test(t)) return integer(BigInt(t));
    const d = Number(t);
    if (!Number.isFinite(d) || !sameDecimal(t, String(d))) throw new NotPortable();
    // A whole number written as a decimal (50.0, 1e3, -0.0) is that integer, as Java's proxy holds it, so both
    // write the same readable text (rule 3.2: 50.0 is 50, -0.0 is 0)
    return Number.isInteger(d) ? integer(BigInt(d)) : d;
  }
  const o: Record<string, unknown> = {};
  for (const [k, x] of v.members) {
    if (ARRAY_INDEX.test(k) && Number(k) <= 4294967294) throw new NotPortable();
    o[k] = toPortable(x);
  }
  return o;
}

/** Same JSON value, key order included; numbers compared by value (bigint and number alike). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if ((typeof a === "number" || typeof a === "bigint") && (typeof b === "number" || typeof b === "bigint")) {
    // eslint-disable-next-line eqeqeq
    return a == b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameValue(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object), kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k, i) => k === kb[i] && sameValue((a as any)[k], (b as any)[k]));
  }
  return a === b;
}
