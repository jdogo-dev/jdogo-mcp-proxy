// Reads the Python literal text many Python MCP servers send instead of JSON (the str() of a list of dicts:
// [{'id': 1, 'name': 'Ana', 'paid': True, 'note': None}]) and writes the same value as JSON text, or returns
// null (spec 2.4 rule 3.7). The same reader as the Java proxy's PythonLiteral, decision for decision.
//
// Only what maps to JSON exactly is accepted: dicts with string keys, lists, strings, integers, floats, True,
// False and None. Everything else returns null and the block is forwarded as it came: tuples, sets, bytes,
// string prefixes, Decimal(...), datetime(...), inf and nan, trailing commas, adjacent strings, escapes other
// than \\ \' \" \n \r \t \xhh \uhhhh \Uhhhhhhhh, and code points that are surrogates or beyond U+10FFFF.
// Numbers keep their spelling, so rule 3.2 decides them exactly as it decides JSON numbers.

const MAX_DEPTH = 64;

class Refused extends Error {}
const no = (): never => { throw new Refused(); };

const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isWordChar = (c: string) => /[\p{L}\p{Nd}_]/u.test(c);

class Reader {
  i = 0;
  out = "";
  constructor(private readonly s: string) {}

  ws(): void {
    while (this.i < this.s.length && isWs(this.s[this.i])) this.i++;
  }

  word(w: string): boolean {
    if (!this.s.startsWith(w, this.i)) return false;
    const end = this.i + w.length;
    if (end < this.s.length && isWordChar(this.s[end])) return false;
    this.i = end;
    return true;
  }

  value(depth: number): void {
    if (depth > MAX_DEPTH || this.i >= this.s.length) no();
    const c = this.s[this.i];
    if (c === "{") this.dict(depth);
    else if (c === "[") this.list(depth);
    else if (c === "'" || c === '"') this.out += JSON.stringify(this.string());
    else if (c === "-" || isDigit(c)) this.number();
    else if (this.word("True")) this.out += "true";
    else if (this.word("False")) this.out += "false";
    else if (this.word("None")) this.out += "null";
    else no();
  }

  dict(depth: number): void {
    const s = this.s;
    this.i++;
    this.out += "{";
    this.ws();
    if (this.i < s.length && s[this.i] === "}") { this.i++; this.out += "}"; return; }
    for (;;) {
      this.ws();
      if (this.i >= s.length || (s[this.i] !== "'" && s[this.i] !== '"')) no(); // keys are strings
      this.out += JSON.stringify(this.string());
      this.ws();
      if (this.i >= s.length || s[this.i] !== ":") no();
      this.i++;
      this.out += ":";
      this.ws();
      this.value(depth + 1);
      this.ws();
      if (this.i >= s.length) no();
      const c = s[this.i++];
      if (c === "}") { this.out += "}"; return; }
      if (c !== ",") no();
      this.out += ",";
    }
  }

  list(depth: number): void {
    const s = this.s;
    this.i++;
    this.out += "[";
    this.ws();
    if (this.i < s.length && s[this.i] === "]") { this.i++; this.out += "]"; return; }
    for (;;) {
      this.ws();
      this.value(depth + 1);
      this.ws();
      if (this.i >= s.length) no();
      const c = s[this.i++];
      if (c === "]") { this.out += "]"; return; }
      if (c !== ",") no();
      this.out += ",";
    }
  }

  // Integers as -?(0|[1-9][0-9]*); floats with a fraction and/or an exponent, as Python's repr writes them.
  number(): void {
    const s = this.s;
    const start = this.i;
    if (s[this.i] === "-") this.i++;
    const intStart = this.i;
    while (this.i < s.length && isDigit(s[this.i])) this.i++;
    const intLen = this.i - intStart;
    if (intLen === 0 || (intLen > 1 && s[intStart] === "0")) no();
    if (this.i < s.length && s[this.i] === ".") {
      this.i++;
      const f = this.i;
      while (this.i < s.length && isDigit(s[this.i])) this.i++;
      if (this.i === f) no();
    }
    if (this.i < s.length && (s[this.i] === "e" || s[this.i] === "E")) {
      this.i++;
      if (this.i < s.length && (s[this.i] === "+" || s[this.i] === "-")) this.i++;
      const e = this.i;
      while (this.i < s.length && isDigit(s[this.i])) this.i++;
      if (this.i === e) no();
    }
    // A number running into a letter, digit, quote or another dot is not a literal this reader accepts (1j, 1_000, 1.2.3)
    if (this.i < s.length) {
      const c = s[this.i];
      if (isWordChar(c) || c === "." || c === "'" || c === '"') no();
    }
    this.out += s.slice(start, this.i);
  }

  // One quoted string, no prefix; the next character after it must not start another string.
  string(): string {
    const s = this.s;
    const q = s[this.i++];
    let b = "";
    for (;;) {
      if (this.i >= s.length) no();
      const c = s[this.i++];
      if (c === q) break;
      if (c === "\n" || c === "\r") no();
      if (c !== "\\") { b += c; continue; }
      if (this.i >= s.length) no();
      const e = s[this.i++];
      switch (e) {
        case "\\": case "'": case '"': b += e; break;
        case "n": b += "\n"; break;
        case "r": b += "\r"; break;
        case "t": b += "\t"; break;
        case "x": b += String.fromCodePoint(this.hex(2)); break;
        case "u": b += String.fromCodePoint(this.hex(4)); break;
        case "U": b += String.fromCodePoint(this.hex(8)); break;
        default: no();
      }
    }
    // 'a' 'b' is one string in Python; this reader does not join them
    let j = this.i;
    while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
    if (j < s.length && (s[j] === "'" || s[j] === '"')) no();
    return b;
  }

  hex(n: number): number {
    const s = this.s;
    if (this.i + n > s.length) no();
    const h = s.slice(this.i, this.i + n);
    if (!/^[0-9a-fA-F]+$/.test(h)) no();
    const v = parseInt(h, 16);
    this.i += n;
    if (v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) no();
    return v;
  }
}

/** The JSON text for a Python literal whose top level is a dict or a list, or null. */
export function pythonToJson(text: string): string | null {
  const r = new Reader(text);
  try {
    r.ws();
    if (r.i >= text.length || (text[r.i] !== "[" && text[r.i] !== "{")) return null;
    r.value(0);
    r.ws();
    return r.i === text.length ? r.out : null;
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
}
