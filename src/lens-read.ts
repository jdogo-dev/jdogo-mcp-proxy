/**
 * 4.7: reads a table's files (one file or a pattern) into a ColumnTable.
 *
 * CSV, TSV and JSONL files are indexed the way streamed handles are (4.2, 4.5A) and read a part at a time into the
 * columns, so a file's whole text, its lines and its row objects are never all in memory at once; the index is
 * dropped after. The columns, notes, per-file counts, incompleteness and row values are the ones the in-memory reader
 * (readUnion) gives for the same files. A JSON file cannot be read a row at a time, so a table with one is read as
 * before and its rows moved into columns; so is a table with a file the index cannot read, so that such a file gets
 * the notes and errors it got in 4.6.
 */
import { extname } from "path";
import { ColumnTable, ColumnTableBuilder } from "./lens-table";
import { readUnion, streamedUnion, type UnionFile, type UnionTable } from "./lens-union";
import { IndexLimitError, indexTable, rowBatches, rowLines, type StreamKind, type StreamedTable } from "./stream";
import { estimateRowBytes } from "./table";

/** Rows read into the columns at a time, at most (and at most this many bytes of the files). */
const BATCH_BYTES = 1 << 20;
/** How often (rows) the memory the columns take is compared with the budget while reading. */
const CHECK_ROWS = 1 << 18;

export interface ColumnRead {
  table: ColumnTable;
  columns: string[];
  fileColumn: string;
  lineColumn: string;
  perFile: UnionTable["perFile"];
  notes: string[];
  incomplete?: string;
  /** Bytes the columns hold (charged against --max-memory-mb). */
  bytes: number;
}

function kindOf(path: string): StreamKind | null {
  const ext = extname(path).toLowerCase();
  return ext === ".csv" ? "csv" : ext === ".tsv" ? "tsv" : ext === ".jsonl" || ext === ".ndjson" ? "jsonl" : null;
}

export function readColumns(
  label: string, files: UnionFile[], opts: {
    budgetBytes: number; readBytes: number;
    /** Checked between files and parts: a message stops the reading and is returned. */
    stop?: () => string | undefined;
  },
): ColumnRead | { error: string; stopped?: true } {
  const tooBig = { error: `the rows of ${label} need more than --max-memory-mb once read` };
  const whole = (): ColumnRead | { error: string; stopped?: true } => {
    const u = readUnion(files, opts.budgetBytes, estimateRowBytes, () => opts.stop?.());
    if ("error" in u) return u;
    const info = { columns: u.columns.filter((c) => c !== u.fileColumn && c !== u.lineColumn), fileColumn: u.fileColumn, lineColumn: u.lineColumn };
    const table = ColumnTable.fromRows(u.rows, info);
    const bytes = table.bytes();
    if (bytes > opts.budgetBytes) return tooBig;
    return { table, columns: u.columns, fileColumn: u.fileColumn, lineColumn: u.lineColumn, perFile: u.perFile, notes: u.notes, ...(u.incomplete ? { incomplete: u.incomplete } : {}), bytes };
  };
  // JSON: read whole, as before, then into columns
  if (files.some((f) => !kindOf(f.real))) return whole();
  const members: { t: StreamedTable; shown: string; lines: Uint32Array }[] = [];
  const empty: string[] = [];
  let indexBytes = 0;
  for (const f of files) {
    const s = opts.stop?.();
    if (s) return { error: s, stopped: true };
    // an empty file has no rows and adds nothing, as the in-memory reader has it
    if (f.size === 0) { empty.push(f.shown); continue; }
    let t: StreamedTable;
    try {
      t = indexTable(f.real, kindOf(f.real)!, { maxIndexBytes: Math.max(8, opts.budgetBytes - indexBytes), readBytes: opts.readBytes });
    } catch (e) {
      if (e instanceof IndexLimitError) return tooBig;
      // a file the index cannot read: the in-memory reader decides what it is (the same notes and errors as 4.6)
      return whole();
    }
    const lines = rowLines(t, opts.readBytes);
    indexBytes += t.indexBytes + lines.byteLength;
    if (indexBytes > opts.budgetBytes) return tooBig;
    members.push({ t, shown: f.shown, lines });
  }
  if (!members.length) return whole();
  const su = streamedUnion(label, members, []); // a file that fails to index went to the whole read above
  if (empty.length) {
    su.perFile.push(...empty.map((shown) => ({ shown, rows: 0 })));
    su.perFile.sort((a, b) => (a.shown < b.shown ? -1 : a.shown > b.shown ? 1 : 0));
  }
  const info = { columns: su.table.columns.filter((c) => c !== su.fileColumn && c !== su.lineColumn), fileColumn: su.fileColumn, lineColumn: su.lineColumn };
  const b = new ColumnTableBuilder(info);
  let n = 0, nextCheck = CHECK_ROWS;
  for (const batch of rowBatches(su.table, 0, su.table.rowCount, BATCH_BYTES)) {
    const s = opts.stop?.();
    if (s) return { error: s, stopped: true };
    for (const r of batch.rows) b.addRow(r);
    n += batch.rows.length;
    if (n >= nextCheck) {
      nextCheck += CHECK_ROWS;
      // the columns so far, projected to every row, plus the index still held while reading
      if ((b.bytes() / n) * su.table.rowCount + indexBytes > opts.budgetBytes) return tooBig;
    }
  }
  const table = b.finish();
  const bytes = table.bytes();
  if (bytes > opts.budgetBytes) return tooBig;
  return {
    table, columns: su.table.columns, fileColumn: su.fileColumn, lineColumn: su.lineColumn, perFile: su.perFile,
    notes: su.notes, ...(su.incomplete ? { incomplete: su.incomplete } : {}), bytes,
  };
}
