/**
 * 4.7 step 3: join keys hashed and compared from the column store itself, without a JavaScript string per key.
 *
 * Until now every key was decoded into a string (or a typed text for several columns) and kept in a Map: at 5M
 * invoices and 7.5M payments that is over 12M strings and several maps of millions of entries, more than 1 GB. Here a
 * key is hashed from the bytes the column store holds (UTF-8 text, dictionary words, numbers) and a KeyIndex keeps, per
 * distinct key, one representative row and its hash in typed arrays.
 *
 * Keys are equal exactly when the Map they replace would call them equal: the same type and the same value ("42" is
 * not 42), -0 equal to 0, NaN equal to NaN, objects by their JSON. Text stored as UTF-8 is compared byte by byte (the
 * store only packs well-formed strings, so equal bytes are equal strings); anything else is decoded and compared.
 */
import type { ColumnTable, ColumnView } from "./lens-table";
import { NULL_CODE } from "./lens-table";

const FNV = 0x811c9dc5, PRIME = 16777619;
const mix = (h: number, b: number) => Math.imul(h ^ b, PRIME);
const fin = (h: number) => { h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); return (h ^ (h >>> 16)) | 0; };
const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);

const T_NUM = 1, T_STR = 2, T_BOOL = 3, T_OBJ = 4;

/** A string's UTF-8 bytes hashed as Buffer would write them (a lone surrogate as U+FFFD). */
function hashString(h: number, s: string): number {
  h = mix(h, T_STR);
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) { h = mix(h, c); continue; }
    if (c < 0x800) { h = mix(mix(h, 0xc0 | (c >> 6)), 0x80 | (c & 63)); continue; }
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        const cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        h = mix(mix(mix(mix(h, 0xf0 | (cp >> 18)), 0x80 | ((cp >> 12) & 63)), 0x80 | ((cp >> 6) & 63)), 0x80 | (cp & 63));
        i++;
        continue;
      }
    }
    if (c >= 0xd800 && c < 0xe000) c = 0xfffd;
    h = mix(mix(mix(h, 0xe0 | (c >> 12)), 0x80 | ((c >> 6) & 63)), 0x80 | (c & 63));
  }
  return h;
}

function hashBytes(h: number, b: Buffer, from: number, to: number): number {
  h = mix(h, T_STR);
  for (let i = from; i < to; i++) h = mix(h, b[i]);
  return h;
}

function hashNumber(h: number, x: number): number {
  if (x === 0) x = 0; // -0 is 0
  else if (x !== x) x = NaN;
  f64[0] = x;
  return mix(mix(mix(h, T_NUM), u32[0]), u32[1]);
}

/** Any value, as the typed-key Map would tell it apart. */
function hashValue(h: number, v: unknown): number {
  switch (typeof v) {
    case "number": return hashNumber(h, v);
    case "string": return hashString(h, v);
    case "boolean": return mix(mix(h, T_BOOL), v ? 1 : 0);
    default: return hashString(mix(h, T_OBJ), JSON.stringify(v));
  }
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === "number") return a !== a && (b as number) !== (b as number);
  if (typeof a === "object" && a !== null && b !== null) return JSON.stringify(a) === JSON.stringify(b);
  return false;
};

/** One key column of one table: nulls, hashes, types and equality read from its storage. */
export class KeyCol {
  private readonly v: ColumnView | null;
  private readonly read: (r: number) => unknown;
  private wordHash: Int32Array | null = null;
  constructor(readonly table: ColumnTable, readonly col: string) {
    this.v = table.view(col);
    this.read = table.column(col);
  }

  /** The value as a row holds it (decoded). */
  value(r: number): unknown { const x = this.read(r); return x === undefined ? null : x; }

  isNull(r: number): boolean {
    const v = this.v;
    if (!v) { const x = this.read(r); return x === null || x === undefined; }
    switch (v.kind) {
      case "empty": return true;
      case "num": case "text": return !!(v.nulls && v.nulls[r]);
      case "dict": return v.codes![r] === NULL_CODE;
      default: { const x = v.plain![r]; return x === null || x === undefined; }
    }
  }

  /** "number", "text", "boolean" or "other" for a value that is not null (the types a join's key note names). */
  typeOf(r: number): string {
    const v = this.v;
    if (v && v.kind === "num") return "number";
    if (v && (v.kind === "text" || v.kind === "dict")) return "text";
    const x = this.value(r);
    return typeof x === "number" ? "number" : typeof x === "string" ? "text" : typeof x === "boolean" ? "boolean" : "other";
  }

  /** Mixes this column's value at row r (not null) into h. */
  hash(h: number, r: number): number {
    const v = this.v;
    if (v) {
      switch (v.kind) {
        case "num": return hashNumber(h, v.num![r]);
        // a string mixes in its own hash, the same from UTF-8 bytes, a dictionary word or a plain string
        case "text": return mixWord(h, hashBytes(0, v.buf!, r ? v.ends![r - 1] : 0, v.ends![r]));
        case "dict": {
          if (!this.wordHash) { const w = v.words; this.wordHash = new Int32Array(w.length); for (let i = 0; i < w.length; i++) this.wordHash[i] = hashString(0, w[i]); }
          return mixWord(h, this.wordHash[v.codes![r]]);
        }
        default: break;
      }
    }
    const x = this.value(r);
    return typeof x === "string" ? mixWord(h, hashString(0, x)) : hashValue(h, x);
  }

  /** This column's value at row r equals other's at row q (neither null). */
  equals(r: number, other: KeyCol, q: number): boolean {
    const a = this.v, b = other.v;
    if (a && b) {
      if (a.kind === "text" && b.kind === "text") {
        const a0 = r ? a.ends![r - 1] : 0, a1 = a.ends![r], b0 = q ? b.ends![q - 1] : 0, b1 = b.ends![q];
        return a1 - a0 === b1 - b0 && a.buf!.compare(b.buf!, b0, b1, a0, a1) === 0;
      }
      if (a.kind === "dict" && b.kind === "dict") return a.codes === b.codes ? a.codes![r] === b.codes![q] : a.words[a.codes![r]] === b.words[b.codes![q]];
      if (a.kind === "num" && b.kind === "num") { const x = a.num![r], y = b.num![q]; return x === y || (x !== x && y !== y); }
      const at = a.kind === "num" ? T_NUM : a.kind === "text" || a.kind === "dict" ? T_STR : 0;
      const bt = b.kind === "num" ? T_NUM : b.kind === "text" || b.kind === "dict" ? T_STR : 0;
      if (at && bt && at !== bt) return false;
    }
    return sameValue(this.value(r), other.value(q));
  }
}

/**
 * Strings hash as one word of their own mixed in, so a string's hash is the same from UTF-8 bytes, a dictionary word
 * or a plain array (each computes the string's hash from 0 and mixes that in).
 */
function mixWord(h: number, w: number): number { return mix(mix(h, T_STR), w); }

/** The key of a join side: its key columns, and for each the row of its table that joined row t reads (-1: none). */
export interface KeySource {
  cols: KeyCol[];
  /** The row of cols[i]'s table for item t of this source; -1 when there is none (its key is then null). */
  row(i: number, t: number): number;
}

/** A source over one table's rows, all key columns from it. */
export function tableSource(t: ColumnTable, cols: string[]): KeySource {
  return { cols: cols.map((c) => new KeyCol(t, c)), row: (_i, r) => r };
}

/** Item t's key is null (some column null or no row). */
export function nullAt(s: KeySource, t: number): boolean {
  for (let i = 0; i < s.cols.length; i++) { const r = s.row(i, t); if (r < 0 || s.cols[i].isNull(r)) return true; }
  return false;
}

/** Item t's key hash (the key not null); seed gives independent hash functions. */
export function hashAt(s: KeySource, t: number, seed: number): number {
  let h = FNV ^ seed;
  for (let i = 0; i < s.cols.length; i++) {
    h = s.cols[i].hash(h, s.row(i, t));
  }
  return fin(h);
}

export function equalAt(a: KeySource, ta: number, b: KeySource, tb: number): boolean {
  for (let i = 0; i < a.cols.length; i++) if (!a.cols[i].equals(a.row(i, ta), b.cols[i], b.row(i, tb))) return false;
  return true;
}

/** Item t's key as answers show it: the value for one column, the values for several (objects as their JSON). */
export function shownAt(s: KeySource, t: number): unknown {
  const shown = (v: unknown) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v);
  if (s.cols.length === 1) return shown(s.cols[0].value(s.row(0, t)));
  return s.cols.map((c, i) => shown(c.value(s.row(i, t))));
}

/**
 * Distinct keys numbered 0, 1, 2 … in the order they are first added, each with one representative (a source and an
 * item of it); an open-addressing table of those numbers with 8 bits of each hash. About 5 bytes per key and 5 per
 * slot (1.4-2.9 slots a key), where a Map of strings took 80 or more.
 */
export class KeyIndex {
  size = 0;
  private slots: Int32Array;
  /** Eight bits of each slot's hash, to pass over most other keys without comparing them. */
  private tags: Uint8Array;
  private mask: number;
  private repRow: Int32Array;
  private repSrc: Uint8Array;
  private readonly srcs: KeySource[] = [];
  /** Sized for `expected` keys at most (a table's row count): no doubling while it fills. */
  constructor(expected: number, private readonly seed = 0) {
    let cap = 16;
    while (cap * 0.7 < expected) cap *= 2;
    this.slots = new Int32Array(cap);
    this.tags = new Uint8Array(cap);
    this.mask = cap - 1;
    const n = Math.max(16, expected);
    this.repRow = new Int32Array(n);
    this.repSrc = new Uint8Array(n);
  }

  private srcId(s: KeySource): number {
    let i = this.srcs.indexOf(s);
    if (i < 0) { i = this.srcs.length; if (i > 255) throw new Error("KeyIndex: too many sources"); this.srcs.push(s); }
    return i;
  }

  /** The number of item t's key (not null), -1 when it has none. */
  find(s: KeySource, t: number): number {
    const h = hashAt(s, t, this.seed), tag = h >>> 24;
    for (let p = h & this.mask; ; p = (p + 1) & this.mask) {
      const e = this.slots[p];
      if (e === 0) return -1;
      const id = e - 1;
      if (this.tags[p] === tag && equalAt(this.srcs[this.repSrc[id]], this.repRow[id], s, t)) return id;
    }
  }

  /** The number of item t's key (not null), a new one when the key is new (then `added` is true). */
  added = false;
  add(s: KeySource, t: number): number {
    const h = hashAt(s, t, this.seed), tag = h >>> 24;
    let p = h & this.mask;
    for (; ; p = (p + 1) & this.mask) {
      const e = this.slots[p];
      if (e === 0) break;
      const id = e - 1;
      if (this.tags[p] === tag && equalAt(this.srcs[this.repSrc[id]], this.repRow[id], s, t)) { this.added = false; return id; }
    }
    const id = this.size++;
    if (id === this.repRow.length) {
      const n = id * 2;
      const r2 = new Int32Array(n); r2.set(this.repRow); this.repRow = r2;
      const s2 = new Uint8Array(n); s2.set(this.repSrc); this.repSrc = s2;
    }
    this.repRow[id] = t;
    this.repSrc[id] = this.srcId(s);
    this.slots[p] = id + 1;
    this.tags[p] = tag;
    if (this.size > this.slots.length * 0.7) this.grow();
    this.added = true;
    return id;
  }

  /** Twice the slots, each key placed again from its representative's hash. */
  private grow(): void {
    const cap = this.slots.length * 2;
    this.slots = new Int32Array(cap);
    this.tags = new Uint8Array(cap);
    this.mask = cap - 1;
    for (let id = 0; id < this.size; id++) {
      const h = hashAt(this.srcs[this.repSrc[id]], this.repRow[id], this.seed);
      let p = h & this.mask;
      while (this.slots[p] !== 0) p = (p + 1) & this.mask;
      this.slots[p] = id + 1;
      this.tags[p] = h >>> 24;
    }
  }

  /** Key id's representative item (the first one added), without an object. */
  repItem(id: number): number { return this.repRow[id]; }

  /** Key id's representative: its source and item. */
  repOf(id: number): { src: KeySource; t: number } { return { src: this.srcs[this.repSrc[id]], t: this.repRow[id] }; }
  shown(id: number): unknown { const { src, t } = this.repOf(id); return shownAt(src, t); }

  /** Bytes held, for the work-memory measurements. */
  bytes(): number { return this.slots.byteLength + this.tags.byteLength + this.repRow.byteLength + this.repSrc.byteLength; }
}
