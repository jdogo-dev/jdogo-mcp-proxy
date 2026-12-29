// Table parsing shared by lens handles held in memory and lens handles streamed from disk: CSV fields, column
// names, column types and exact long numbers. Both paths use these functions, so a row reads the same either way.

/**
 * RFC 4180 rows: quoted fields may hold the delimiter, quotes ("") and newlines. A quote opens a quoted field only
 * at its start; text after the closing quote is kept, and a quote inside an unquoted field is text. Blank lines are
 * skipped; \n, \r\n and \r end a row. Fields are sliced from the text, not built a character at a time.
 */
export function parseDelimited(text: string, delim: string, starts?: number[]): string[][] {
  // starts, when given, receives the character offset where each returned row begins (4.5: source line numbers)
  const rows: string[][] = [];
  const D = delim.charCodeAt(0);
  const n = text.length;
  let row: string[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; // BOM
  let rowStart = i;
  while (i < n) {
    // one field, starting at i
    if (!row.length) rowStart = i;
    let field = "";
    if (text.charCodeAt(i) === 34) {
      let s = ++i;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) throw new Error("unterminated quoted field");
        if (text.charCodeAt(q + 1) === 34) { field += text.slice(s, q + 1); i = s = q + 2; continue; }
        field += text.slice(s, q);
        i = q + 1;
        break;
      }
    }
    const s = i;
    let c = 0;
    while (i < n) {
      c = text.charCodeAt(i);
      if (c === D || c === 10 || c === 13) break;
      i++;
    }
    if (i > s) field += text.slice(s, i);
    if (i >= n) { // the end of the text inside a field
      if (field !== "" || row.length) { row.push(field); rows.push(row); starts?.push(rowStart); }
      return rows;
    }
    row.push(field);
    i++;
    if (c === D) {
      if (i >= n) { row.push(""); rows.push(row); starts?.push(rowStart); return rows; } // a delimiter, then the end: one more empty field
      continue;
    }
    if (c === 13 && text.charCodeAt(i) === 10) i++;
    if (!(row.length === 1 && row[0] === "")) { rows.push(row); starts?.push(rowStart); }
    row = [];
  }
  return rows;
}

const NUM = /^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/;
const NUM_AT = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/y;

/**
 * Significant digits of a decimal literal. A double holds any value of up to 15 significant digits exactly as
 * written; a longer one (a 16-digit id such as 9007199254740993, a high-precision amount) can change when parsed.
 */
export function significantDigits(lit: string): number {
  const mant = lit.replace(/[eE].*$/, "").replace(/[-.]/g, "").replace(/^0+/, "").replace(/0+$/, "");
  return mant.length;
}
export const EXACT_DIGITS = 15;

/** A number literal a 64-bit float cannot hold: it would read as Infinity, or as 0 although its digits are not 0. */
export function outOfRange(lit: string): boolean {
  const n = Number(lit);
  if (!Number.isFinite(n)) return true;
  return n === 0 && /[1-9]/.test(lit.replace(/[eE].*$/, ""));
}

/** Kept as text: too many digits to stay exact, or outside the range of a 64-bit float. */
export const keepAsText = (lit: string) =>
  // at most 15 characters and no exponent: at most 15 digits and inside the range (the common case, kept cheap)
  !(lit.length <= EXACT_DIGITS && lit.indexOf("e") < 0 && lit.indexOf("E") < 0) && (significantDigits(lit) > EXACT_DIGITS || outOfRange(lit));

/**
 * JSON text in which every number with more than 15 significant digits is turned into a string, so JSON.parse keeps
 * it exactly as written instead of rounding it. Strings are skipped; `count` is the number of values changed.
 */
export function quoteLongNumbers(text: string): { text: string; count: number } {
  if (!/\d[\d.]{15,}/.test(text) && !/\d[eE][+-]?\d{3}/.test(text)) return { text, count: 0 };
  const out: string[] = [];
  let last = 0, count = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) { // a string: skip to its closing quote
      for (i++; i < text.length; i++) {
        const d = text.charCodeAt(i);
        if (d === 92) i++; else if (d === 34) break;
      }
    } else if (c === 45 || (c >= 48 && c <= 57)) {
      NUM_AT.lastIndex = i;
      const m = NUM_AT.exec(text);
      if (!m) continue;
      if (keepAsText(m[0])) {
        out.push(text.slice(last, i), `"${m[0]}"`);
        last = i + m[0].length;
        count++;
      }
      i += m[0].length - 1;
    }
  }
  if (!count) return { text, count: 0 };
  out.push(text.slice(last));
  return { text: out.join(""), count };
}

/**
 * Column names from a header row: a blank name becomes column_<n>, and a repeated name gets the first free
 * "<name>_<n>". Names that appear in the header are never reused, so a,a,a_2 becomes a,a_3,a_2 and no column
 * overwrites another.
 */
export function uniqueColumns(headerRow: string[]): string[] {
  const header = headerRow.map((h, k) => h.trim() || `column_${k + 1}`);
  const used = new Set(header);
  const firstSeen = new Set<string>();
  return header.map((h) => {
    if (!firstSeen.has(h)) { firstSeen.add(h); return h; }
    let n = 2;
    while (used.has(`${h}_${n}`)) n++;
    used.add(`${h}_${n}`);
    return `${h}_${n}`;
  });
}

export type ColumnKind = "num" | "bool" | "text";

/**
 * Column types read cell by cell: a column is numbers only when every non-empty cell is a plain number (no leading
 * zeros, so ids like 00123 stay text, and at most 15 significant digits), booleans only when every non-empty cell is
 * true or false. It needs to see every cell once, in any order, so a stream can feed it one row at a time.
 */
export class ColumnKinds {
  private readonly num: boolean[];
  private readonly bool: boolean[];
  private readonly any: boolean[];
  private readonly long: boolean[];
  /** For a number column, "num" and "str" (a number kept as text) in the order first seen, as the schema lists them. */
  private readonly seen: string[][];
  /** Whether a column has an empty or missing cell (its values are then nullable). */
  readonly hasNull: boolean[];

  constructor(readonly columns: string[]) {
    const n = columns.length;
    this.num = new Array(n).fill(true);
    this.bool = new Array(n).fill(true);
    this.any = new Array(n).fill(false);
    this.long = new Array(n).fill(false);
    this.seen = columns.map(() => []);
    this.hasNull = new Array(n).fill(false);
  }

  /** True once column k is text whatever comes next: later cells need not be passed to observe. */
  settled(k: number): boolean {
    return !this.num[k] && !this.bool[k];
  }

  /** Records cell k of a row; undefined (a short row) and "" are empty. */
  observe(k: number, v: string | undefined): void {
    if (v === undefined || v === "") { this.hasNull[k] = true; return; }
    if (this.settled(k)) return;
    this.any[k] = true;
    if (this.num[k] && !NUM.test(v)) this.num[k] = false;
    if (this.num[k]) {
      const asText = keepAsText(v);
      if (asText) this.long[k] = true; // stays a number column; that cell stays text (typedCell)
      const t = asText ? "str" : "num";
      if (!this.seen[k].includes(t)) this.seen[k].push(t);
    }
    if (this.bool[k] && v !== "true" && v !== "false") this.bool[k] = false;
  }

  /** The schema type of a number column as the in-memory rows give it: "num", "str" or both in the order seen. */
  numberTypes(k: number): string {
    return this.seen[k].join("|") || "num";
  }

  /** True when column k has no non-empty cell at all. */
  isEmpty(k: number): boolean {
    return !this.any[k];
  }

  kinds(): ColumnKind[] {
    return this.columns.map((_, k) => (!this.any[k] ? "text" : this.num[k] ? "num" : this.bool[k] ? "bool" : "text"));
  }

  /** Number columns with numbers longer than a double keeps exactly: those cells stay text, as in JSON. */
  asText(): string[] {
    return this.columns.filter((_, k) => this.long[k] && this.num[k]);
  }
}

/** A typed row from the cells of one data line: an empty or missing cell is null, extra cells are dropped. */
export function typeRow(columns: string[], kinds: ColumnKind[], r: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (let k = 0; k < columns.length; k++) {
    const v = r[k];
    o[columns[k]] = typedCell(kinds[k], v);
  }
  return o;
}

/** One cell as its column's kind; a number a double cannot hold exactly stays the text it was. */
export function typedCell(kind: ColumnKind, v: string | undefined): unknown {
  if (v === undefined || v === "") return null;
  if (kind === "num") return keepAsText(v) ? v : Number(v);
  return kind === "bool" ? v === "true" : v;
}

/**
 * Rows from a header line and data lines, typed as ColumnKinds says; an empty cell is null. Everything else stays
 * the text it was.
 */
export function typedRows(table: string[][]): { rows: Record<string, unknown>[]; columns: string[]; ragged: number; asText: string[] } {
  if (!table.length) return { rows: [], columns: [], ragged: 0, asText: [] };
  const columns = uniqueColumns(table[0]);
  const data = table.slice(1);
  const ck = new ColumnKinds(columns);
  let ragged = 0;
  for (const r of data) {
    if (r.length !== columns.length) ragged++;
    for (let k = 0; k < columns.length; k++) ck.observe(k, r[k]);
  }
  const kinds = ck.kinds();
  const rows = data.map((r) => typeRow(columns, kinds, r));
  return { rows, columns, ragged, asText: ck.asText() };
}

/** Why rows with too few or too many fields make the rows not exactly the file: a value may sit in the wrong column. */
export const raggedNote = (n: number) =>
  `${n} row${n === 1 ? "" : "s"} had a different number of fields than the header (missing fields are null, extra fields are dropped)`;

export const longNote = (n: number) =>
  `${n} numbers with more than ${EXACT_DIGITS} significant digits or outside the 64-bit range are kept as text so they stay exact`;

/** The estimate of estimateRowBytes for one row. */
export function estimateOneRowBytes(r: Record<string, unknown>): number {
  let n = 56;
  for (const k in r) {
    const v = r[k];
    n += 16;
    if (typeof v === "string") n += 24 + v.length * 2;
    else if (v !== null && typeof v === "object") n += 24 + JSON.stringify(v).length * 2;
  }
  return n;
}

/**
 * An estimate of the memory the parsed rows take (V8 objects, not file bytes): an object header per row, a slot per
 * field, and each string's characters. Parsed rows are often several times the file size.
 */
export function estimateRowBytes(rows: Record<string, unknown>[]): number {
  let n = 0;
  for (const r of rows) n += estimateOneRowBytes(r);
  return n;
}
