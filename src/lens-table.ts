/**
 * 4.7: a lens table held by column instead of as one object per row.
 *
 * Joined tables were held as one JavaScript object per row, about 190 bytes a row with its file and line (1M invoices
 * took 486 MiB). Here each column keeps the same values compactly: numbers in a Float64Array, repeated text as
 * dictionary codes, anything else as a plain array; each row's file as a small code and its line as a Uint32. The
 * values are the ones the reader produced, unchanged (the same numbers, the same strings, null where empty), so every
 * answer computed from them is the same. Rows are still available as objects, one at a time or a part at a time, for
 * code that reads rows.
 */

const NULL_CODE = 0xffffffff;
/** A text column stops being a dictionary once it has this many distinct values and more than half its rows are distinct. */
const DICT_MIN = 4096;

/** A lone surrogate does not survive UTF-8 (String.prototype.isWellFormed, which Node 18 lacks). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (s: string) => !LONE_SURROGATE.test(s);

export type Kind = "empty" | "num" | "dict" | "text" | "plain";

/** One column, grown one value at a time. It starts as numbers and becomes text codes or a plain array when it must. */
class Column {
  kind: Kind = "empty";
  n = 0;
  private nullsSeen = 0;
  private num: Float64Array | null = null;
  private nulls: Uint8Array | null = null;
  private codes: Uint32Array | null = null;
  private words: string[] = [];
  private dict: Map<string, number> | null = null;
  private plain: unknown[] | null = null;
  // "text": every string of the column in one UTF-8 buffer, row r in bytes ends[r-1]..ends[r]; null rows flagged
  private buf: Buffer | null = null;
  private used = 0;
  private ends: Uint32Array | null = null;

  push(v: unknown): void {
    const i = this.n++;
    if (v === undefined) v = null;
    if (this.kind === "plain") { this.plain!.push(v); return; }
    if (v === null) { this.nullsSeen++; this.pushNull(i); return; }
    if (typeof v === "number") {
      if (this.kind === "empty") this.toNum();
      if (this.kind === "num") { this.grow(i); this.num![i] = v; return; }
      this.toPlain(i); this.plain!.push(v); return;
    }
    if (typeof v === "string") {
      if (this.kind === "empty") this.toDict();
      if (this.kind === "text") {
        if (wellFormed(v)) this.pushText(i, v); else { this.toPlain(i); this.plain!.push(v); }
        return;
      }
      if (this.kind === "dict") {
        let c = this.dict!.get(v);
        if (c === undefined) {
          c = this.words.length;
          if (c >= DICT_MIN && c * 2 > i) {
            // UTF-8 keeps a string exactly unless it has a lone surrogate: then the column stays a plain array
            if (wellFormed(v) && this.words.every(wellFormed)) { this.toText(i); this.pushText(i, v); } else { this.toPlain(i); this.plain!.push(v); }
            return;
          }
          this.words.push(v);
          this.dict!.set(v, c);
        }
        this.grow(i); this.codes![i] = c; return;
      }
      this.toPlain(i); this.plain!.push(v); return;
    }
    // booleans, objects, arrays
    this.toPlain(i); this.plain!.push(v);
  }

  private pushNull(i: number): void {
    if (this.kind === "empty") return; // the whole prefix is null; made when the column takes a kind
    if (this.kind === "num") { this.grow(i); (this.nulls ??= new Uint8Array(this.num!.length))[i] = 1; return; }
    if (this.kind === "text") { this.growText(i, 0); this.ends![i] = this.used; (this.nulls ??= new Uint8Array(this.ends!.length))[i] = 1; return; }
    this.grow(i); this.codes![i] = NULL_CODE;
  }

  /** Room for index i in the typed arrays (doubling). */
  private grow(i: number): void {
    const cap = (this.num ?? this.codes)!.length;
    if (i < cap) return;
    const next = Math.max(cap * 2, i + 1, 1024);
    if (this.num) { const a = new Float64Array(next); a.set(this.num); this.num = a; if (this.nulls) { const b = new Uint8Array(next); b.set(this.nulls); this.nulls = b; } }
    if (this.codes) { const a = new Uint32Array(next); a.set(this.codes); this.codes = a; }
  }

  /** Room for row i and `more` bytes of text. */
  private growText(i: number, more: number): void {
    if (i >= this.ends!.length) {
      const next = Math.max(this.ends!.length * 2, i + 1);
      const a = new Uint32Array(next); a.set(this.ends!); this.ends = a;
      if (this.nulls) { const b = new Uint8Array(next); b.set(this.nulls); this.nulls = b; }
    }
    if (this.used + more > this.buf!.length) {
      const b = Buffer.allocUnsafe(Math.max(this.buf!.length * 2, this.used + more));
      this.buf!.copy(b, 0, 0, this.used);
      this.buf = b;
    }
  }

  private pushText(i: number, v: string): void {
    const len = Buffer.byteLength(v);
    this.growText(i, len);
    this.used += this.buf!.write(v, this.used);
    this.ends![i] = this.used;
  }

  /** The first `upTo` values, all text or null, into one buffer. */
  private toText(upTo: number): void {
    const vals: (string | null)[] = new Array(upTo);
    let bytes = 0;
    for (let r = 0; r < upTo; r++) { const v = this.get(r) as string | null; vals[r] = v; if (v !== null) bytes += Buffer.byteLength(v); }
    this.kind = "text";
    this.num = this.codes = null;
    this.nulls = null;
    this.dict = null;
    this.words = [];
    this.buf = Buffer.allocUnsafe(Math.max(4096, bytes * 2));
    this.used = 0;
    this.ends = new Uint32Array(Math.max(1024, upTo * 2));
    for (let r = 0; r < upTo; r++) {
      const v = vals[r];
      if (v === null) { this.ends[r] = this.used; (this.nulls ??= new Uint8Array(this.ends.length))[r] = 1; } else this.pushText(r, v);
    }
  }

  private toNum(): void {
    this.kind = "num";
    const lead = this.n - 1; // rows before this one, all null
    this.num = new Float64Array(Math.max(1024, lead + 1));
    if (lead) { this.nulls = new Uint8Array(this.num.length); this.nulls.fill(1, 0, lead); }
  }

  private toDict(): void {
    this.kind = "dict";
    const lead = this.n - 1;
    this.codes = new Uint32Array(Math.max(1024, lead + 1));
    this.codes.fill(NULL_CODE, 0, lead);
    this.dict = new Map();
  }

  /** The first `upTo` values as a plain array, from whatever kind the column was. */
  private toPlain(upTo: number): void {
    const out: unknown[] = new Array(upTo);
    for (let r = 0; r < upTo; r++) out[r] = this.kind === "empty" ? null : this.get(r);
    this.kind = "plain";
    this.plain = out;
    this.num = this.nulls = this.codes = this.ends = null;
    this.buf = null;
    this.dict = null;
    this.words = [];
  }

  get(r: number): unknown {
    switch (this.kind) {
      case "num": return this.nulls && this.nulls[r] ? null : this.num![r];
      case "dict": { const c = this.codes![r]; return c === NULL_CODE ? null : this.words[c]; }
      case "text": return this.nulls && this.nulls[r] ? null : this.buf!.toString("utf8", r ? this.ends![r - 1] : 0, this.ends![r]);
      case "plain": return this.plain![r];
      default: return null;
    }
  }

  /** The column's storage, read-only, for hashing and comparing keys without decoding them (lens-keys.ts). */
  view(): ColumnView {
    return { kind: this.kind, n: this.n, num: this.num, nulls: this.nulls, codes: this.codes, words: this.words, buf: this.buf, ends: this.ends, plain: this.plain, get: (r) => this.get(r) };
  }

  /** Drops spare capacity and the building map once every value is in. */
  finish(): void {
    if (this.num && this.num.length > this.n) { this.num = this.num.slice(0, this.n); if (this.nulls) this.nulls = this.nulls.slice(0, this.n); }
    if (this.codes && this.codes.length > this.n) this.codes = this.codes.slice(0, this.n);
    if (this.kind === "text") {
      if (this.ends!.length > this.n) { this.ends = this.ends!.slice(0, this.n); if (this.nulls) this.nulls = this.nulls.slice(0, this.n); }
      if (this.buf!.length > this.used) this.buf = Buffer.from(this.buf!.subarray(0, this.used));
    }
    this.dict = null;
  }

  /** Bytes held, roughly: 8 or 4 per value, and for text the strings themselves. */
  bytes(): number {
    const str = (s: string) => 24 + 2 * s.length;
    if (this.kind === "num") return this.n * 8 + (this.nulls ? this.n : 0);
    if (this.kind === "dict") return this.n * 4 + this.words.reduce((b, w) => b + str(w) + 8, 0);
    if (this.kind === "text") return this.n * 4 + this.used + (this.nulls ? this.n : 0);
    if (this.kind === "plain") {
      let b = this.n * 8;
      const step = Math.max(1, Math.floor(this.n / 1000)); // sample the values' own size
      let sampled = 0, seen = 0;
      for (let r = 0; r < this.n; r += step) { const v = this.plain![r]; sampled += typeof v === "string" ? str(v) : v !== null && typeof v === "object" ? 64 + JSON.stringify(v).length * 2 : 0; seen++; }
      return b + (seen ? Math.round((sampled / seen) * this.n) : 0);
    }
    return 0;
  }
}

/** A column's storage as lens-keys.ts reads it: text as UTF-8 bytes ends[r-1]..ends[r], dictionary codes, numbers. */
export interface ColumnView {
  kind: Kind;
  n: number;
  num: Float64Array | null;
  nulls: Uint8Array | null;
  codes: Uint32Array | null;
  words: string[];
  buf: Buffer | null;
  ends: Uint32Array | null;
  plain: unknown[] | null;
  get(r: number): unknown;
}

export { NULL_CODE };

export interface ColumnTableInfo {
  /** The data columns, in order (the file and line columns are not among them). */
  columns: string[];
  fileColumn: string;
  lineColumn: string;
  /** false for a table made from other rows (totals): its rows have no file or line, as before. */
  provenance?: boolean;
}

/** Rows appended one at a time; `finish` gives the table. */
export class ColumnTableBuilder {
  private readonly cols: Column[];
  private readonly files: string[] = [];
  private readonly fileCodes = new Map<string, number>();
  private fileCode = new Uint32Array(1024);
  private line = new Uint32Array(1024);
  private n = 0;

  constructor(private readonly info: ColumnTableInfo) {
    this.cols = info.columns.map(() => new Column());
  }

  /** A row with every data column (missing ones read as null) and its file and line. */
  add(row: Record<string, unknown>, file: string, line: number): void {
    const i = this.n++;
    for (let c = 0; c < this.cols.length; c++) this.cols[c].push(row[this.info.columns[c]]);
    let f = this.fileCodes.get(file);
    if (f === undefined) { f = this.files.length; this.files.push(file); this.fileCodes.set(file, f); }
    if (i >= this.line.length) {
      const next = this.line.length * 2;
      const a = new Uint32Array(next); a.set(this.line); this.line = a;
      const b = new Uint32Array(next); b.set(this.fileCode); this.fileCode = b;
    }
    this.fileCode[i] = f;
    this.line[i] = line;
  }

  /** A row that already has its file and line in the file and line columns. */
  addRow(row: Record<string, unknown>): void {
    if (this.info.provenance === false) this.add(row, "", 0);
    else this.add(row, String(row[this.info.fileColumn]), Number(row[this.info.lineColumn]));
  }

  /** Bytes the rows added so far take, roughly. */
  bytes(): number {
    return this.cols.reduce((b, c) => b + c.bytes(), 0) + this.n * 8;
  }

  finish(): ColumnTable {
    for (const c of this.cols) c.finish();
    const fileCode = this.files.length <= 0xffff ? Uint16Array.from(this.fileCode.subarray(0, this.n)) : this.fileCode.slice(0, this.n);
    return new ColumnTable(this.info, this.cols, this.files, fileCode, this.line.slice(0, this.n));
  }
}

/** A table held by column. Values read back exactly as they were added. */
export class ColumnTable {
  readonly length: number;
  /** Every column a row has: the data columns, then the file and line columns. */
  readonly allColumns: string[];
  private readonly index = new Map<string, number>();

  constructor(
    readonly info: ColumnTableInfo,
    private readonly cols: Column[],
    private readonly files: string[],
    private readonly fileCode: Uint16Array | Uint32Array,
    private readonly line: Uint32Array,
  ) {
    this.length = line.length;
    info.columns.forEach((c, i) => this.index.set(c, i));
    this.allColumns = info.provenance === false ? [...info.columns] : [...info.columns, info.fileColumn, info.lineColumn];
  }

  /** Rows given as objects, with every data column and the file and line columns. */
  static fromRows(rows: Record<string, unknown>[], info: ColumnTableInfo): ColumnTable {
    const b = new ColumnTableBuilder(info);
    for (const r of rows) b.addRow(r);
    return b.finish();
  }

  has(col: string): boolean {
    return this.index.has(col) || (this.info.provenance !== false && (col === this.info.fileColumn || col === this.info.lineColumn));
  }

  /** The value of one cell; undefined for a column the table does not have (as a row object would give). */
  get(r: number, col: string): unknown {
    const i = this.index.get(col);
    if (i !== undefined) return this.cols[i].get(r);
    if (this.info.provenance !== false) {
      if (col === this.info.fileColumn) return this.files[this.fileCode[r]];
      if (col === this.info.lineColumn) return this.line[r];
    }
    return undefined;
  }

  /** A reader for one column, for loops over many rows. */
  column(col: string): (r: number) => unknown {
    const i = this.index.get(col);
    if (i !== undefined) { const c = this.cols[i]; return (r) => c.get(r); }
    if (this.info.provenance !== false) {
      if (col === this.info.fileColumn) return (r) => this.files[this.fileCode[r]];
      if (col === this.info.lineColumn) return (r) => this.line[r];
    }
    return () => undefined;
  }

  /**
   * Every value of one column as an array, decoded once: for loops that read a column several times (join keys), where
   * reading packed text again for each pass would decode it again. Held only while the caller keeps it.
   */
  values(col: string): unknown[] {
    const read = this.column(col);
    const out: unknown[] = new Array(this.length);
    for (let r = 0; r < this.length; r++) out[r] = read(r);
    return out;
  }

  fileOf(r: number): string { return this.files[this.fileCode[r]]; }
  lineOf(r: number): number { return this.line[r]; }

  /** Row r as an object, in the column order the in-memory reader gives (data columns, then file and line). */
  row(r: number): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    const cs = this.info.columns;
    for (let c = 0; c < cs.length; c++) o[cs[c]] = this.cols[c].get(r);
    if (this.info.provenance === false) return o;
    o[this.info.fileColumn] = this.files[this.fileCode[r]];
    o[this.info.lineColumn] = this.line[r];
    return o;
  }

  /** Rows from..to-1 as objects. */
  rows(from = 0, to = this.length): Record<string, unknown>[] {
    const end = Math.min(to, this.length);
    const out: Record<string, unknown>[] = new Array(Math.max(0, end - from));
    for (let r = from; r < end; r++) out[r - from] = this.row(r);
    return out;
  }

  /** One data column's storage (lens-keys.ts); null for the file and line columns or a column the table lacks. */
  view(col: string): ColumnView | null {
    const i = this.index.get(col);
    return i === undefined ? null : this.cols[i].view();
  }

  /** What each column is stored as, for tests and the benchmark. */
  kinds(): Record<string, Kind> {
    return Object.fromEntries(this.info.columns.map((c, i) => [c, this.cols[i].kind]));
  }

  /** Bytes held, roughly (the memory charged against --max-memory-mb). */
  bytes(): number {
    return this.cols.reduce((b, c) => b + c.bytes(), 0) + this.fileCode.byteLength + this.line.byteLength +
      this.files.reduce((b, f) => b + 24 + 2 * f.length, 0) + 256;
  }
}

/** Rows of a column table, a part at a time (at most `size` rows each), with the first row's number. */
export function* parts(t: ColumnTable, size = 65_536): Generator<{ start: number; rows: Record<string, unknown>[] }> {
  for (let a = 0; a < t.length; a += size) yield { start: a, rows: t.rows(a, a + size) };
}
