// JDogo 4.0 RC Adaptive AI Context Runtime for @jdogo/mcp-proxy:
// - Phase 4 Production-Grade Context Runtime:
//   * Opaque high-entropy context handles (ctx_<16-hex>) scoped to sessionId
//   * Immutable version-addressable snapshots (v1, v2, ...) for delta replay & context recovery
//   * Optional disk persistence (--context-dir <path>) for restart survival
//   * 7 Virtual Deterministic MCP Tools:
//     jdogo_describe, jdogo_query, jdogo_slice, jdogo_lookup, jdogo_snapshot, jdogo_diff, jdogo_release
// - Cross-Turn Stateful Delta Sync (UNCHANGED / typed +added/~changed/-removed patches)
import { addBuckets, bucketQuery, emptyStats, withBuckets } from "./buckets";
import { runSpelled } from "./spellings";
import { renameColumns, renameInText } from "./rename";
import { createHash, randomBytes } from "crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { encode } from "jdogo";
import { encodeVerbatim } from "jdogo/prompt";
import { runCompute, verifyResult, schemaCard } from "jdogo/compute";
import { GroupAccumulator, computeRows, groupSpec, pickGroups, tieAnswer, tieHint, tiedShown } from "./aggregate";
import { deriveArithmetic, Derivation } from "./arith";
import { exactAggregate } from "./exact-aggregate";
import { listRows, parseListing } from "./listing";

export const DEFAULT_LAZY_MIN_ROWS = 20;
export const DEFAULT_CONTEXT_MAX_ENTRIES = 64;
export const DEFAULT_CONTEXT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CONTEXT_MAX_DISK_BYTES = 128 * 1024 * 1024;
/** A temp file older than this is left over from a crashed write and may be removed by any proxy sharing the folder. */
const STALE_TMP_MILLIS = 10 * 60 * 1000;
/** Session ids given on the command line (--session-id) must be short and file-name safe. */
export const SESSION_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const DEFAULT_CONTEXT_TTL_MILLIS = 30 * 60 * 1000;
export const DEFAULT_MAX_VERSIONS_PER_HANDLE = 8;
export const DEFAULT_ADAPTIVE_LAZY_THRESHOLD_TOKENS = 4000;
export const DEFAULT_PRICE_PER_MILLION_TOKENS = 3.0;

export type RouteDecision =
  | "json"
  | "jdogo"
  | "lazy_handle"
  | "delta_unchanged"
  | "delta_patch";

export interface VersionSnapshot {
  version: number;
  rows: Record<string, unknown>[];
  data: unknown;
  rawBytes: number;
  jsonTokens: number;
  fingerprint: string;
  pagedArgs?: string;
  /** Why the rows are not the whole source (e.g. lines that could not be read); query results then say incomplete. */
  incomplete?: string;
  createdAt: number;
  /** When the source last returned exactly this data (an UNCHANGED reply confirms it again); createdAt until then. */
  confirmedAt?: number;
}

export interface ContextEntry {
  handle: string;
  sessionId: string;
  tool: string;
  argsKey: string;
  data: unknown;
  rows: Record<string, unknown>[];
  wrapperKey?: string;
  idField: string | null;
  rawBytes: number;
  jsonTokens: number;
  fingerprint: string;
  pagedArgs?: string;
  incomplete?: string;
  version: number;
  versions: Map<number, VersionSnapshot>;
  createdAt: number;
  lastAccessedAt: number;
  schemaSummary: string;
  /** Which put last touched this entry (store-wide counter), so a caller can tell whether a result was stored. */
  putSeq?: number;
  /**
   * 4.8: how to open the data again (lens: the lens_open path and the files' sizes and times), for an entry kept in
   * --context-dir as a record without its rows (persist "record"). Its owner reopens it; the store never answers
   * from a record.
   */
  reopen?: unknown;
}

export interface RouteMetrics {
  json: number;
  jdogo: number;
  lazy_handle: number;
  delta_unchanged: number;
  delta_patch: number;
  schemaProtectedPassthrough: number;
  virtualToolCalls: number;
  virtualQueryVerified: number;
}

export interface DeltaDiff {
  kind: "unchanged" | "patch";
  handle: string;
  fromVersion: number;
  toVersion: number;
  idField?: string;
  added?: Record<string, unknown>[];
  changed?: Array<{ id: unknown; before: Record<string, unknown>; after: Record<string, unknown> }>;
  removed?: unknown[];
  totalRows: number;
}

export const VIRTUAL_TOOL_NAMES = new Set([
  "jdogo_ctx",
  "jdogo_describe",
  "jdogo_query",
  "jdogo_slice",
  "jdogo_lookup",
  "jdogo_snapshot",
  "jdogo_diff",
  "jdogo_release",
]);

// Single unified tool (~275 tokens vs ~930 for 7 separate tools) to eliminate per-turn schema bloat on small tasks.
// All 7 individual tool names (jdogo_query, jdogo_diff, etc.) remain accepted directly for backwards compatibility.
export const VIRTUAL_TOOLS = [
  {
    name: "jdogo_ctx",
    description:
      "Deterministic operations on a JDogo handle (ctx_*): query (count, count distinct(col), sum, avg, min, max, median, group by, where), lookup (exact field match), slice (paged rows), diff (exact changes between versions; prefer diff over snapshot), describe, snapshot (full recovery), release.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["query", "lookup", "slice", "diff", "describe", "snapshot", "release"] },
        handle: { type: "string" },
        expr: {
          type: "string",
          description:
            "For query: e.g. 'count distinct(region)', 'sum(amount) where status = \"paid\"', 'top 5 group by region with sum(amount)'.",
        },
        field: { type: "string", description: "For lookup: field or dot path." },
        value: { description: "For lookup: exact match value." },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        fields: { type: "array", items: { type: "string" } },
        version: { type: "integer", minimum: 1 },
        fromVersion: { type: "integer", minimum: 1 },
        toVersion: { type: "integer", minimum: 1 },
        format: { type: "string", enum: ["jdogo", "json"] },
        maxRows: { type: "integer", minimum: 1, maximum: 2000 },
      },
      required: ["op", "handle"],
    },
    // MCP tool annotations (hints for clients and registries). Every op reads the proxy's own copy of a result: the
    // source's data is never changed, and release only drops that copy, so the tool is read-only, never destructive,
    // and repeating a call changes nothing more. Without refresh it never contacts anything outside the proxy.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

/**
 * The jdogo_ctx tool with the opt-in refresh parameters, offered only when --refresh-tools names tools the proxy may
 * call again (the default schema, and its token budget, stay as they are).
 */
export const VIRTUAL_TOOLS_REFRESH = [
  {
    ...VIRTUAL_TOOLS[0],
    inputSchema: {
      ...VIRTUAL_TOOLS[0].inputSchema,
      properties: {
        ...VIRTUAL_TOOLS[0].inputSchema.properties,
        freshness: {
          type: "string",
          enum: ["snapshot", "latest", "max_age"],
          description: "snapshot (default): the retained data. latest: call the source tool again first. max_age: only when older than max_age_seconds.",
        },
        max_age_seconds: { type: "integer", minimum: 0 },
      },
    },
    // with refresh it may call the source tool again (only tools the operator confirmed read-only), so it is open-world
    annotations: { ...VIRTUAL_TOOLS[0].annotations, openWorldHint: true },
  },
] as const;

export const LAZY_SESSION_NOTE =
  " Large tables may arrive as a JDogo handle (ctx_*). Call `jdogo_ctx` with op=query|lookup|slice|diff|describe|snapshot|release (prefer diff over snapshot to inspect changes).";

export const DELTA_SESSION_NOTE =
  " Repeated calls may return a compact Delta Sync (UNCHANGED or +added/~changed/-removed patch); use `jdogo_ctx` op=diff to compare versions.";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Extracts a tabular array of row objects from either a top-level array or a wrapper object (e.g. { items: [...] }). */
export function extractRows(data: unknown): { rows: Record<string, unknown>[]; wrapperKey?: string } | null {
  if (Array.isArray(data)) {
    if (data.length > 0 && data.every(isRecord)) return { rows: data };
    return null;
  }
  if (isRecord(data)) {
    let bestKey: string | undefined;
    let bestRows: Record<string, unknown>[] | undefined;
    for (const [k, v] of Object.entries(data)) {
      if (Array.isArray(v) && v.length > 0 && v.every(isRecord)) {
        if (!bestRows || v.length > bestRows.length) {
          bestKey = k;
          bestRows = v;
        }
      }
    }
    if (bestRows && bestKey !== undefined) return { rows: bestRows, wrapperKey: bestKey };
  }
  return null;
}

// Prefer structured ID / SKU / code / key fields before display fields like "name"
const PRIMARY_ID_CANDIDATES = [
  "id", "_id", "uuid", "sku", "key", "code",
  "order_id", "product_id", "item_id", "user_id", "customer_id", "ticket_id", "pod_id", "account_id", "slug",
];
const FALLBACK_ID_CANDIDATES = ["name", "title", "email"];

/** Finds a unique primitive identifier column across all rows (preferring id/sku/code/key over name), or null. */
export function detectIdField(rows: Record<string, unknown>[]): string | null {
  if (rows.length === 0) return null;
  const first = rows[0];
  const keys = Object.keys(first);
  const idLikeSuffix = (k: string) => {
    const low = k.toLowerCase();
    return low.endsWith("_id") || low.endsWith("id") || low.endsWith("_sku") || low.endsWith("sku") || low.endsWith("_code") || low.endsWith("_key");
  };
  const primarySet = new Set(PRIMARY_ID_CANDIDATES);
  const fallbackSet = new Set(FALLBACK_ID_CANDIDATES);
  const ordered = [
    ...PRIMARY_ID_CANDIDATES.filter((c) => keys.includes(c)),
    ...keys.filter((k) => !primarySet.has(k) && !fallbackSet.has(k) && idLikeSuffix(k)),
    ...FALLBACK_ID_CANDIDATES.filter((c) => keys.includes(c)),
  ];
  for (const k of ordered) {
    const seen = new Set<string>();
    let ok = true;
    for (const r of rows) {
      const v = r[k];
      if (typeof v !== "string" && typeof v !== "number") { ok = false; break; }
      const tag = typeof v + ":" + String(v);
      if (seen.has(tag)) { ok = false; break; }
      seen.add(tag);
    }
    if (ok) return k;
  }
  return null;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function generateOpaqueHandle(): string {
  return "ctx_" + randomBytes(8).toString("hex");
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((v as Record<string, unknown>)[k])).join(",") + "}";
}

function getDotPath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (!isRecord(cur) || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export interface ContextStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxDiskBytes?: number;
  ttlMillis?: number;
  maxVersionsPerHandle?: number;
  sessionId?: string;
  persistDir?: string;
  clock?: () => number;
}

export class ContextStore {
  private readonly entries = new Map<string, ContextEntry>();
  private readonly byCallKey = new Map<string, string>(); // `${sessionId}\0${tool}\0${argsKey}` -> handle
  private totalBytes = 0;
  private putCount = 0;
  /** Bytes charged against maxBytes: every retained version of every entry. */
  get bytesInUse(): number {
    return this.totalBytes;
  }
  /** Handle files this store wrote or loaded: the disk quota evicts only these, never another client's handles. */
  private readonly ownFiles = new Set<string>();
  /** When each own file's modification time was last moved forward on a read (see touchPersisted). */
  private readonly touchedAt = new Map<string, number>();
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxDiskBytes: number;
  readonly ttlMillis: number;
  readonly maxVersionsPerHandle: number;
  readonly sessionId: string;
  readonly persistDir?: string;
  readonly clock: () => number;

  constructor(opts: ContextStoreOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_CONTEXT_MAX_ENTRIES;
    this.maxBytes = opts.maxBytes ?? DEFAULT_CONTEXT_MAX_BYTES;
    this.maxDiskBytes = opts.maxDiskBytes ?? DEFAULT_CONTEXT_MAX_DISK_BYTES;
    this.ttlMillis = opts.ttlMillis ?? DEFAULT_CONTEXT_TTL_MILLIS;
    this.maxVersionsPerHandle = opts.maxVersionsPerHandle ?? DEFAULT_MAX_VERSIONS_PER_HANDLE;
    this.sessionId = opts.sessionId ?? ("sess_" + randomBytes(6).toString("hex"));
    this.persistDir = opts.persistDir;
    this.clock = opts.clock ?? (() => Date.now());
    if (this.persistDir) {
      try {
        // Persisted handles hold tool results: keep the folder and its files private to the user (0700 / 0600).
        mkdirSync(this.persistDir, { recursive: true, mode: 0o700 });
        // An existing folder keeps its mode on mkdir: narrow it, so other users cannot list the handles either.
        const st = statSync(this.persistDir);
        if ((st.mode & 0o077) !== 0 && typeof process.getuid === "function" && st.uid === process.getuid()) {
          chmodSync(this.persistDir, 0o700);
        }
        this.prunePersistDir();
      } catch { /* ignore */ }
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private persistPath(handle: string): string | null {
    if (!this.persistDir || !/^ctx_[a-f0-9]{16}$/.test(handle)) return null;
    return join(this.persistDir, `${handle}.json`);
  }

  /**
   * Removes temp files left by crashed writes (only stale ones: another proxy sharing the folder may be writing),
   * removes expired handles, and enforces maxDiskBytes by evicting the least recently written files first. The file
   * named by `keep` (the one just written) is never evicted.
   */
  prunePersistDir(keep?: string): void {
    if (!this.persistDir || !existsSync(this.persistDir)) return;
    try {
      const now = this.clock();
      const kept: Array<{ path: string; size: number; mtimeMs: number }> = []; // this store's own files
      let diskBytes = 0;
      for (const name of readdirSync(this.persistDir)) {
        const full = join(this.persistDir, name);
        if (name.endsWith(".tmp")) {
          try {
            if (now - statSync(full).mtimeMs > STALE_TMP_MILLIS) unlinkSync(full);
          } catch { /* ignore */ }
          continue;
        }
        if (!/^ctx_[a-f0-9]{16}\.json$/.test(name)) continue;
        try {
          const st = statSync(full);
          // mtime is the last write or read (touchPersisted), so a handle still in use is not expired
          if (now - st.mtimeMs > this.ttlMillis) {
            unlinkSync(full);
            this.ownFiles.delete(full);
            continue;
          }
          if (!this.ownFiles.has(full)) continue; // another client's handle: its own proxy enforces its quota
          kept.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
          diskBytes += st.size;
        } catch { /* ignore */ }
      }
      if (diskBytes > this.maxDiskBytes) {
        kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of kept) {
          if (diskBytes <= this.maxDiskBytes) break;
          if (f.path === keep) continue;
          try {
            unlinkSync(f.path);
            this.ownFiles.delete(f.path);
            diskBytes -= f.size;
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  private persistEntry(entry: ContextEntry): void {
    const p = this.persistPath(entry.handle);
    if (!p) return;
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      // a record (persist "record") is kept without its rows: its owner opens the data again from entry.reopen
      const serialized = entry.reopen === undefined ? {
        ...entry,
        versions: [...entry.versions.entries()],
      } : {
        ...entry,
        data: null,
        rows: [],
        schemaSummary: "", // it quotes example values
        versions: [...entry.versions.entries()].map(([v, snap]) => [v, { ...snap, rows: [], data: null }]),
      };
      const text = JSON.stringify(serialized);
      if (Buffer.byteLength(text, "utf8") > this.maxDiskBytes) {
        // Larger than the whole disk quota: keep it in memory only (and drop an older copy on disk).
        try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
        return;
      }
      writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(tmp, p);
      this.ownFiles.add(p);
      const t = this.clock() / 1000;
      utimesSync(p, t, t);
      this.touchedAt.set(p, this.clock());
      this.prunePersistDir(p);
    } catch {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  private loadPersisted(handle: string): ContextEntry | undefined {
    const p = this.persistPath(handle);
    if (!p || !existsSync(p)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as Omit<ContextEntry, "versions"> & {
        versions: Array<[number, VersionSnapshot]>;
      };
      if (raw.sessionId !== this.sessionId) return undefined;
      // a record has no rows: never answered from, only reopened by its owner (see record)
      if (raw.reopen !== undefined) return undefined;
      // the file's mtime moves on every read (touchPersisted); lastAccessedAt inside it only on writes
      const lastUse = Math.max(raw.lastAccessedAt, statSync(p).mtimeMs);
      if (this.clock() - lastUse > this.ttlMillis) {
        try { unlinkSync(p); } catch { /* ignore */ }
        return undefined;
      }
      const entry: ContextEntry = { ...raw, lastAccessedAt: lastUse, versions: new Map(raw.versions) };
      this.ownFiles.add(p);
      this.entries.set(handle, entry);
      this.totalBytes += entryBytes(entry);
      this.byCallKey.set(`${entry.sessionId}\0${entry.tool}\0${entry.argsKey}`, handle);
      return entry;
    } catch {
      return undefined;
    }
  }

  /**
   * 4.8: a handle kept in --context-dir as a record (persist "record"), when it is not open in this process: its tool,
   * its reopen data and when it was last used. Only this session's, within the TTL. Nothing is loaded into the store.
   */
  record(handle: string): { tool: string; argsKey: string; reopen: unknown } | undefined {
    if (this.entries.has(handle)) return undefined;
    const p = this.persistPath(handle);
    if (!p || !existsSync(p)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ContextEntry>;
      if (raw.sessionId !== this.sessionId || raw.reopen === undefined || typeof raw.tool !== "string") return undefined;
      const lastUse = Math.max(Number(raw.lastAccessedAt) || 0, statSync(p).mtimeMs);
      if (this.clock() - lastUse > this.ttlMillis) {
        try { unlinkSync(p); } catch { /* ignore */ }
        return undefined;
      }
      this.ownFiles.add(p);
      return { tool: raw.tool, argsKey: String(raw.argsKey ?? ""), reopen: raw.reopen };
    } catch {
      return undefined;
    }
  }

  private evictExpired(): void {
    const now = this.clock();
    for (const [handle, e] of this.entries) {
      if (now - e.lastAccessedAt > this.ttlMillis) {
        this.release(handle);
      }
    }
  }

  /** Explicitly releases a handle from memory (and disk if persisted). Returns true if it existed. */
  release(handle: string): boolean {
    const e = this.entries.get(handle);
    const p = this.persistPath(handle);
    if (p && existsSync(p)) {
      try { unlinkSync(p); } catch { /* ignore */ }
    }
    if (!e) return false;
    this.entries.delete(handle);
    this.totalBytes -= entryBytes(e);
    const callKey = `${e.sessionId}\0${e.tool}\0${e.argsKey}`;
    if (this.byCallKey.get(callKey) === handle) this.byCallKey.delete(callKey);
    return true;
  }

  private enforceBudget(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.release(oldest);
    }
  }

  /** Whether the handle is in memory now; unlike get, it does not count as a use or load it from disk. */
  has(handle: string): boolean {
    return this.entries.has(handle);
  }

  get(handle: string): ContextEntry | undefined {
    this.evictExpired();
    let e = this.entries.get(handle);
    if (!e && this.persistDir) e = this.loadPersisted(handle);
    if (!e) return undefined;
    if (e.sessionId !== this.sessionId) return undefined;
    e.lastAccessedAt = this.clock();
    this.entries.delete(handle);
    this.entries.set(handle, e);
    this.touchPersisted(handle);
    return e;
  }

  /**
   * Moves a handle file's mtime to now when the handle is read, at most every tenth of the TTL: expiry on disk
   * (prunePersistDir, possibly run by another proxy sharing the folder) then follows use, not only writes.
   */
  private touchPersisted(handle: string): void {
    const p = this.persistPath(handle);
    if (!p) return;
    const now = this.clock();
    if (now - (this.touchedAt.get(p) ?? 0) < this.ttlMillis / 10) return;
    try {
      utimesSync(p, now / 1000, now / 1000);
      this.touchedAt.set(p, now);
    } catch { /* not on disk (too big, or pruned): memory still has it */ }
  }

  getVersion(handle: string, version?: number): { entry: ContextEntry; snap: VersionSnapshot } | undefined {
    const entry = this.get(handle);
    if (!entry) return undefined;
    const v = version ?? entry.version;
    const snap = entry.versions.get(v);
    if (!snap) return undefined;
    return { entry, snap };
  }

  getByCall(tool: string, argsKey: string): ContextEntry | undefined {
    this.evictExpired();
    const handle = this.byCallKey.get(`${this.sessionId}\0${tool}\0${argsKey}`);
    return handle ? this.get(handle) : undefined;
  }

  /** Stores or updates a dataset in the session store with immutable version snapshots and optional delta diff. */
  put(
    tool: string,
    argsKey: string,
    data: unknown,
    rows: Record<string, unknown>[],
    wrapperKey: string | undefined,
    rawText: string,
    jsonTokens: number,
    pagedArgs?: string,
    memBytes?: number, // bytes to charge against maxBytes, when the caller knows better than the raw text's size
    // persist: false keeps the entry out of --context-dir (its rows are not the data); "record" keeps it there
    // without its rows, with reopen saying how to open the data again (4.8); incomplete: why the rows are not the
    // whole source, so query results never say "passed"; handle: the handle to use for a new entry (4.8, reopening)
    opts: { persist?: boolean | "record"; reopen?: unknown; incomplete?: string; handle?: string } = {},
  ): { entry: ContextEntry; delta: DeltaDiff | null } {
    this.evictExpired();
    const now = this.clock();
    const incomplete = opts.incomplete;
    const rawBytes = memBytes ?? Buffer.byteLength(rawText, "utf8");
    const fingerprint = sha256(rawText);
    const idField = detectIdField(rows);
    const prev = this.getByCall(tool, argsKey);

    let delta: DeltaDiff | null = null;
    let handle: string;
    let version = 1;
    let versions: Map<number, VersionSnapshot>;

    if (prev) {
      handle = prev.handle;
      versions = prev.versions;
      if (prev.fingerprint === fingerprint) {
        delta = {
          kind: "unchanged",
          handle,
          fromVersion: prev.version,
          toVersion: prev.version,
          totalRows: rows.length,
        };
        prev.lastAccessedAt = now;
        const cur = prev.versions.get(prev.version);
        if (cur) cur.confirmedAt = now;
        prev.putSeq = ++this.putCount;
        return { entry: prev, delta };
      }
      version = prev.version + 1;
      if (idField && prev.idField === idField) {
        const diff = diffKeyedRows(prev.rows, rows, idField);
        if (diff) {
          delta = {
            kind: "patch",
            handle,
            fromVersion: prev.version,
            toVersion: version,
            idField,
            added: diff.added,
            changed: diff.changed,
            removed: diff.removed,
            totalRows: rows.length,
          };
        }
      }
      this.totalBytes -= entryBytes(prev);
    } else {
      handle = opts.handle && /^ctx_[0-9a-f]{16}$/.test(opts.handle) && !this.entries.has(opts.handle) ? opts.handle : generateOpaqueHandle();
      versions = new Map();
    }

    versions.set(version, { version, rows, data, rawBytes, jsonTokens, fingerprint, pagedArgs, incomplete, createdAt: now });
    while (versions.size > this.maxVersionsPerHandle) {
      const oldestV = versions.keys().next().value as number;
      versions.delete(oldestV);
    }

    let summary = "";
    try {
      summary = schemaCard(rows);
    } catch {
      summary = `${rows.length} rows, fields: [${Object.keys(rows[0] ?? {}).join(", ")}]`;
    }

    const entry: ContextEntry = {
      handle,
      sessionId: this.sessionId,
      tool,
      argsKey,
      data,
      rows,
      wrapperKey,
      idField,
      rawBytes,
      jsonTokens,
      fingerprint,
      pagedArgs,
      incomplete,
      version,
      versions,
      createdAt: prev ? prev.createdAt : now,
      lastAccessedAt: now,
      schemaSummary: summary,
      putSeq: ++this.putCount,
      ...(opts.persist === "record" ? { reopen: opts.reopen ?? null } : {}),
    };

    this.entries.delete(handle);
    this.entries.set(handle, entry);
    this.byCallKey.set(`${this.sessionId}\0${tool}\0${argsKey}`, handle);
    this.totalBytes += entryBytes(entry);
    if (opts.persist !== false) this.persistEntry(entry);
    this.enforceBudget();
    return { entry, delta };
  }
}

/**
 * Bytes an entry holds in memory: every retained version, not only the current one. maxBytes counts these, so
 * the version history a handle keeps cannot grow past the store's limit unseen.
 */
export function entryBytes(e: { rawBytes: number; versions?: Map<number, VersionSnapshot> }): number {
  if (!e.versions || e.versions.size === 0) return e.rawBytes;
  let n = 0;
  for (const v of e.versions.values()) n += v.rawBytes;
  return n;
}

/** Why a keyed diff could not be expressed as a patch. */
export const DIFF_LOSSY_REMOVED_FIELD = "removed_field";

/**
 * Keyed row diff for delta sync. Returns null when a patch cannot represent the change losslessly, and the caller
 * sends a full result instead:
 * - too many rows touched (unless `allowLarge`);
 * - a row lost a property it had before. A patch can set a field (to a value or to null) but has no way to say
 *   "this property is gone", so the client would keep the old value or read it as null. Missing and null are
 *   different JSON, so such a change is never sent as a patch. `onLossy` (if given) is told why.
 */
export function diffKeyedRows(
  prevRows: Record<string, unknown>[],
  nextRows: Record<string, unknown>[],
  idField: string,
  allowLarge = false,
  onLossy?: (reason: string) => void,
): {
  added: Record<string, unknown>[];
  changed: Array<{ id: unknown; before: Record<string, unknown>; after: Record<string, unknown> }>;
  removed: unknown[];
} | null {
  const prevMap = new Map<string, { id: unknown; row: Record<string, unknown>; canon: string }>();
  for (const r of prevRows) {
    const id = r[idField];
    const key = typeof id + ":" + String(id);
    prevMap.set(key, { id, row: r, canon: stableStringify(r) });
  }
  const added: Record<string, unknown>[] = [];
  const changed: Array<{ id: unknown; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
  const seen = new Set<string>();

  for (const r of nextRows) {
    const id = r[idField];
    const key = typeof id + ":" + String(id);
    seen.add(key);
    const old = prevMap.get(key);
    if (!old) {
      added.push(r);
    } else {
      const nextCanon = stableStringify(r);
      if (old.canon !== nextCanon) {
        const beforeDiff: Record<string, unknown> = {};
        const afterDiff: Record<string, unknown> = {};
        const allKeys = new Set([...Object.keys(old.row), ...Object.keys(r)]);
        for (const k of allKeys) {
          if (Object.prototype.hasOwnProperty.call(old.row, k) && !Object.prototype.hasOwnProperty.call(r, k)) {
            onLossy?.(DIFF_LOSSY_REMOVED_FIELD);
            return null;
          }
          if (stableStringify(old.row[k]) !== stableStringify(r[k])) {
            beforeDiff[k] = old.row[k];
            afterDiff[k] = r[k];
          }
        }
        changed.push({ id, before: beforeDiff, after: afterDiff });
      }
    }
  }

  const removed: unknown[] = [];
  for (const [key, old] of prevMap) {
    if (!seen.has(key)) removed.push(old.id);
  }

  if (!allowLarge) {
    const touched = added.length + changed.length + removed.length;
    if (touched > Math.max(10, nextRows.length * 0.5)) return null;
  }
  return { added, changed, removed };
}

/**
 * One `field:type` per column, read from every row: a column first seen later, or null in the first row,
 * still gets its real type. `?` marks a column that is null or missing in some rows; `null` one that is
 * never set; `a|b` one with several types.
 */
export function compactFieldTypes(rows: Record<string, unknown>[]): string {
  const cols = new Map<string, { types: string[]; seen: number; nulls: number }>();
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      let c = cols.get(k);
      if (!c) cols.set(k, (c = { types: [], seen: 0, nulls: 0 }));
      c.seen++;
      const v = row[k];
      if (v === null || v === undefined) { c.nulls++; continue; }
      const t = Array.isArray(v) ? "arr" : typeof v === "number" ? "num" : typeof v === "boolean" ? "bool" : typeof v === "object" ? "obj" : "str";
      if (!c.types.includes(t)) c.types.push(t);
    }
  }
  return [...cols]
    .map(([k, c]) => {
      if (!c.types.length) return `${k}:null`;
      return `${k}:${c.types.join("|")}${c.nulls || c.seen < rows.length ? "?" : ""}`;
    })
    .join(",");
}

/** Formats an ultra-compact Lazy Context Handle card (~70-110 tokens) — full schemaCard available via jdogo_describe. */
export function formatLazyHandle(
  entry: ContextEntry,
  mode: "readable" | "compact",
  pagedArgs?: string,
  freshnessLine?: string, // experimental (--freshness-info): says the card is a retained snapshot
): string {
  const sample = entry.rows.slice(0, 1);
  let sampleEncoded = "";
  try {
    sampleEncoded = mode === "compact" ? encode(sample) : encodeVerbatim(sample);
  } catch {
    sampleEncoded = JSON.stringify(sample);
  }
  const wrap = entry.wrapperKey ? ` field=${entry.wrapperKey}` : "";
  const key = entry.idField ? ` key=${entry.idField}` : "";
  const lines = [
    `JDogo Lazy Context Handle: ${entry.handle} (jcp/1.0 v${entry.version} tool=${entry.tool || "?"}${wrap} rows=${entry.rows.length}${key})`,
    `Schema: ${compactFieldTypes(entry.rows)}`,
    `Sample(1/${entry.rows.length}): ${sampleEncoded}`,
  ];
  if (pagedArgs) {
    lines.push(
      `Note: upstream call used ${pagedArgs}; this handle holds only that page — call ${entry.tool || "the tool"} without limit/offset if you need the full dataset.`,
    );
  }
  if (freshnessLine) lines.push(freshnessLine);
  lines.push(`Use \`jdogo_ctx\` (handle="${entry.handle}", op=query|lookup|slice|diff|describe|snapshot|release).`);
  return lines.join("\n");
}

/** Formats an ultra-compact Delta Sync payload (UNCHANGED ~22 tokens, or typed patch). */
export function formatDeltaSync(delta: DeltaDiff, tool: string, mode: "readable" | "compact"): string {
  if (delta.kind === "unchanged") {
    return `JDogo Delta Sync [UNCHANGED]: ${delta.handle} (v${delta.toVersion} tool=${tool || "?"} rows=${delta.totalRows}) — identical to prior response.`;
  }
  const lines = [
    `JDogo Delta Sync [PATCH]: ${delta.handle} (v${delta.fromVersion}->v${delta.toVersion} key=${delta.idField} rows=${delta.totalRows} +${delta.added?.length ?? 0} added, ~${delta.changed?.length ?? 0} changed, -${delta.removed?.length ?? 0} removed)`,
  ];
  const encodeBlock = (v: unknown) => {
    try {
      return mode === "compact" ? encode(v) : encodeVerbatim(v);
    } catch {
      return JSON.stringify(v);
    }
  };
  if (delta.added && delta.added.length > 0) {
    lines.push(`+${encodeBlock(delta.added)}`);
  }
  if (delta.changed && delta.changed.length > 0) {
    const flat = delta.changed.map((c) => ({ [delta.idField!]: c.id, ...c.after }));
    lines.push(`~${encodeBlock(flat)}`);
  }
  if (delta.removed && delta.removed.length > 0) {
    lines.push(`-${JSON.stringify(delta.removed)}`);
  }
  return lines.join("\n");
}

/** Why a result over this snapshot does not cover the whole source: a paged upstream call, or rows lost on import. */
export function incompleteReasons(snap: { pagedArgs?: string; incomplete?: string }): string[] {
  const reasons: string[] = [];
  if (snap.pagedArgs) reasons.push(`computed over a paged subset (${snap.pagedArgs})`);
  if (snap.incomplete) reasons.push(snap.incomplete);
  return reasons;
}

/** A check that passed over incomplete input is reported as incomplete, never as an unqualified "passed". */
export function qualifyVerification(verification: string, reasons: string[]): string {
  return reasons.length && verification === "passed" ? `incomplete: ${reasons.join("; ")}` : verification;
}

export const WHOLE_TEXT = /^-?\d+$/;
/** A whole number kept as text because it has more than 15 digits (never a code such as "00042"). */
export const LONG_WHOLE_TEXT = /^-?[1-9]\d{15,}$/;

/** An exact integer total as a number when a number holds it, else its digits. */
export function exactInteger(t: bigint): number | string {
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : t.toString();
}

export interface VirtualToolResult {
  isError?: boolean;
  text: string;
  verified?: boolean;
}

/**
 * Normalizes common SQL-like / natural LLM query word orders into jdogo/compute's canonical grammar:
 * - count_distinct(col) / count(distinct col) -> count distinct(col)
 * - count(*) / count() -> count
 * - single-quoted literals 'foo' -> "foo" and == -> =
 * - "<agg> by <col> [where <cond>]" or "<agg> [where <cond>] [group] by <col>" -> "group by <col> with <agg> [where <cond>]"
 * - "[top|bottom [N]] group by <col> [where <cond>]" (no aggregate) -> "[top|bottom [N]] group by <col> with count [where <cond>]"
 * - "[rank | top [N] | bottom [N]] group by <col> <agg>" (missing 'with') -> "... group by <col> with <agg>"
 */
/** How many row references an answer lists (row_refs_total counts them all): 20, or what the caller asks for. */
export const REFS_ARG = "__jdogo_refs";
const refsShown = (args: Record<string, unknown>) =>
  typeof args[REFS_ARG] === "number" && Number.isInteger(args[REFS_ARG]) && (args[REFS_ARG] as number) >= 0 ? (args[REFS_ARG] as number) : 20;

const AGG = "count\\s+distinct\\([^)]+\\)|(?:count|sum|avg|min|max|median)\\s*\\([^)]+\\)|count";
const COLS = "[A-Za-z_][A-Za-z0-9_.]*(?:\\s*,\\s*[A-Za-z_][A-Za-z0-9_.]*)*";
const sameAgg = (a: string, b: string) => a.replace(/\s+/g, "").toLowerCase() === b.replace(/\s+/g, "").toLowerCase();

/**
 * `col like "text%"` (a prefix, the one pattern models write for times: ts like "2026-12-24T14:%") as the range that
 * holds the same text values: col >= "text" and col < the text with its last character raised by one. `like "text"`
 * with no wildcard is `=`. Any other pattern (%, _ inside, a leading %) is left alone and gets the hint in likeHint.
 * Text in quotes elsewhere is never read as a like.
 */
export function likePrefix(expr: string): string {
  const quoted = [...expr.matchAll(/"(?:[^"\\]|\\.)*"/g)].map((q) => [q.index!, q.index! + q[0].length]);
  return expr.replace(/\b([A-Za-z_][A-Za-z0-9_.]*)\s+like\s+"([^"\\%_]*)(%?)"/gi, (whole, col: string, text: string, pct: string, at: number) => {
    if (quoted.some(([a, b]) => at >= a && at < b) || col.toLowerCase() === "not") return whole;
    if (!pct) return `${col} = ${JSON.stringify(text)}`;
    if (!text) return whole; // like "%": any text, a different question (is present)
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800) return whole; // surrogates and the top of the range: leave it to the hint
    const upper = text.slice(0, -1) + String.fromCharCode(last + 1);
    return `(${col} >= ${JSON.stringify(text)} and ${col} < ${JSON.stringify(upper)})`;
  });
}

/** `col in (1, 2)` and `col not in ("a")` as the grammar's `in [...]`; text in quotes is left alone. */
export function inParens(expr: string): string {
  const quoted = [...expr.matchAll(/"(?:[^"\\]|\\.)*"/g)].map((q) => [q.index!, q.index! + q[0].length]);
  return expr.replace(/\b(in\s*)\(((?:\s*(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)\s*,?)+)\)/gi,
    (whole, kw: string, list: string, at: number) => quoted.some(([a, b]) => at >= a && at < b) ? whole : `${kw}[${list.trim()}]`);
}

/** What to write instead, for a like the grammar cannot take (added to its parse error). */
export function likeHint(expr: string): string {
  const unquoted = expr.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (!/\blike\b/i.test(unquoted)) return "";
  return '. like matches only a prefix ending in %, as in ts like "2026-12-24T14:%"; for other text compare a range'
    + ' (col >= "a" and col < "b") or list the values (col in ["x", "y"])';
}

export function normalizeQueryExpr(raw: string): string {
  let s = raw.trim().replace(/\s+/g, " ");
  // Single-quoted string literals -> double-quoted (only simple literals without embedded double quotes)
  s = s.replace(/'([^'"]*)'/g, '"$1"');
  // == -> =
  s = s.replace(/==/g, "=");
  // count_distinct(col) or count(distinct col) -> count distinct(col)
  s = s.replace(/\bcount_distinct\s*\(\s*([^)]+?)\s*\)/gi, "count distinct($1)");
  s = s.replace(/\bcount\s*\(\s*distinct\s+([^)]+?)\s*\)/gi, "count distinct($1)");
  // count(*) or count() -> count
  s = s.replace(/\bcount\s*\(\s*\*?\s*\)/gi, "count");

  // <col> in (a, b) -> <col> in [a, b], the grammar's list (round 21: models write SQL's parentheses)
  s = inParens(s);
  // <col> like "prefix%" -> <col> >= "prefix" and <col> < "prefi<next>": the same rows, in the grammar (4.5A, round 21)
  s = likePrefix(s);

  // Reorder "<agg> [group] by <cols> [where <cond>] [having ...]" -> "group by <cols> with <agg> [where <cond>] [having ...]"
  const aggByCol = new RegExp(`^(${AGG})\\s+(?:group\\s+)?by\\s+(${COLS})(?:\\s+where\\s+(.+?))?(?:\\s+(having\\s+.+))?$`, "i").exec(s);
  if (aggByCol) {
    const [, agg, col, wherePart, havingPart] = aggByCol;
    s = `group by ${col} with ${agg}` + (wherePart ? ` where ${wherePart}` : "") + (havingPart ? ` ${havingPart}` : "");
  }

  // Reorder "<agg> [where <cond>] [group] by <cols> [with <agg>] [having ...]" -> "group by <cols> with <agg> [where <cond>] [having ...]"
  // ("count where ... group by service, day with count": a plain count before and an aggregate after mean the one after)
  const aggFirst = new RegExp(`^(${AGG})\\s+(?:where\\s+(.+?)\\s+)?(?:group\\s+)?by\\s+(${COLS})(?:\\s+with\\s+(${AGG}))?(?:\\s+(having\\s+.+))?$`, "i").exec(s);
  if (aggFirst) {
    const [, before, wherePart, col, after, havingPart] = aggFirst;
    const agg = !after ? before : /^count$/i.test(before) || sameAgg(before, after) ? after : null;
    if (agg) s = `group by ${col} with ${agg}` + (wherePart ? ` where ${wherePart}` : "") + (havingPart ? ` ${havingPart}` : "");
  }

  // Reorder "[rank | top [N] | bottom [N]] where <cond> group by <cols> [with <agg>] [having ...]" -> "... group by <cols> with <agg> where <cond> ..."
  const whereFirst = new RegExp(`^((?:rank|(?:top|bottom)(?:\\s+\\d+)?))\\s+where\\s+(.+?)\\s+group\\s+by\\s+(${COLS})(?:\\s+with\\s+(${AGG}))?(?:\\s+(having\\s+.+))?$`, "i").exec(s);
  if (whereFirst) {
    const [, head, wherePart, col, agg, havingPart] = whereFirst;
    s = `${head} group by ${col} with ${agg ?? "count"} where ${wherePart}` + (havingPart ? ` ${havingPart}` : "");
  }

  // Reorder "[rank | top [N] | bottom [N]] group by <cols> where <cond> with <agg>" -> "... group by <cols> with <agg> where <cond>"
  const whereBeforeWith = /^((?:rank\s+|(?:top|bottom)(?:\s+\d+)?\s+)?group\s+by\s+[A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)*)\s+where\s+(.+?)\s+with\s+(count\s+distinct\([^)]+\)|(?:count|sum|avg|min|max|median)\s*\([^)]+\)|count)(?:\s+(having\s+.+))?$/i.exec(s);
  if (whereBeforeWith) {
    const [, head, wherePart, agg, havingPart] = whereBeforeWith;
    s = `${head} with ${agg} where ${wherePart}` + (havingPart ? ` ${havingPart}` : "");
  }

  // SQL's "having <agg> > n" -> the grammar's "with <agg> ... having > n" (round 22: models write the aggregate again)
  const havingNoWith = new RegExp(`^((?:rank\\s+|(?:top|bottom)(?:\\s+\\d+)?\\s+)?group\\s+by\\s+${COLS})(?:\\s+(where\\s+.+?))?\\s+having\\s+(${AGG})\\s*(<=|>=|!=|=|<|>)`, "i").exec(s);
  if (havingNoWith && !/\swith\s/i.test(havingNoWith[1])) {
    const [whole, head, wherePart, agg, op] = havingNoWith;
    s = `${head} with ${agg}` + (wherePart ? ` ${wherePart}` : "") + ` having ${op}` + s.slice(whole.length);
  }
  const havingAgain = new RegExp(`\\swith\\s+(${AGG})(?=\\s|$)(.*?)\\shaving\\s+(${AGG})\\s*(?=<=|>=|!=|=|<|>)`, "i").exec(s);
  if (havingAgain && (sameAgg(havingAgain[1], havingAgain[3]) || havingAgain[1].replace(/\s+/g, "").toLowerCase() === havingAgain[3].replace(/\s+/g, "").toLowerCase())) {
    s = s.slice(0, havingAgain.index) + ` with ${havingAgain[1]}${havingAgain[2]} having ` + s.slice(havingAgain.index + havingAgain[0].length);
  }

  // Insert missing "with" in "[rank | top [N] | bottom [N]] group by <col> <agg> ..."
  s = s.replace(
    /\b(group\s+by\s+[A-Za-z_][A-Za-z0-9_.]*)\s+(?!with\b)(count\s+distinct\(|(?:count|sum|avg|min|max|median)\b)/i,
    "$1 with $2",
  );

  // Default omitted aggregate in "[rank | top [N] | bottom [N]] group by <cols> [where <cond>]" -> "... with count [where <cond>]"
  const noAgg = /^((?:rank\s+|(?:top|bottom)(?:\s+\d+)?\s+)?group\s+by\s+[A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)*)(?:\s+(where\s+.+))?$/i.exec(s);
  if (noAgg) {
    const [, head, wherePart] = noAgg;
    s = `${head} with count` + (wherePart ? ` ${wherePart}` : "");
  }

  return s;
}

/**
 * Handles multi-column group-by expressions (e.g. `group by action, result with count where ...`)
 * by synthesizing a composite key `__jdogo_gb_key` and delegating filtering/aggregation to `runCompute`.
 */
// ------------------------------------------------------------------ group by several columns (4.5A)

const MULTI_GROUP = /^((?:rank\s+|(?:top|bottom)(?:\s+\d+)?\s+)?group\s+by\s+)([A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)+)(\s+with\s+.+)$/i;

export interface MultiGroup {
  /** The group columns, in the order written. */
  cols: string[];
  /** A column no row has, holding each row's group key. */
  keyCol: string;
  /** The query as a one-column group by over keyCol. */
  expr: string;
}

/**
 * `top 3 group by service, day with count where ...` as a one-column group by over a key column, so it gets the
 * one-column path's answer, tie handling and independent check. Null when the query does not group by several columns.
 */
export function multiGroup(expr: string, taken: Iterable<string>): MultiGroup | null {
  const m = MULTI_GROUP.exec(expr.trim());
  if (!m) return null;
  const cols = m[2].split(",").map((c) => c.trim());
  if (new Set(cols).size !== cols.length) return null;
  const used = new Set(taken);
  let keyCol = "__jdogo_group";
  for (let k = 2; used.has(keyCol); k++) keyCol = `__jdogo_group_${k}`;
  return { cols, keyCol, expr: `${m[1]}${keyCol}${m[3]}` };
}

/** A row's group key: its group values as JSON, so 1 and "1", null and "null", and "a | b" stay apart. */
export function groupKey(r: Record<string, unknown>, cols: string[]): string {
  return JSON.stringify(cols.map((c) => {
    const v = c.includes(".") ? getDotPath(r, c) : r[c];
    return v === undefined ? null : v;
  }));
}

/** An answer over the key column with each key turned back into its group values ({service, day}). */
export function withGroupTuples(inner: VirtualToolResult, asked: string, mg: MultiGroup): VirtualToolResult {
  const names = new Map([[mg.keyCol, mg.cols.join(", ")]]);
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(inner.text); } catch {
    return { ...inner, text: renameInText(inner.text, names, mg.expr, asked) };
  }
  const tuple = (k: unknown): unknown => {
    if (typeof k !== "string") return k;
    let vals: unknown;
    try { vals = JSON.parse(k); } catch { return k; }
    if (!Array.isArray(vals) || vals.length !== mg.cols.length) return k;
    return Object.fromEntries(mg.cols.map((c, i) => [c, vals[i]]));
  };
  const label = (k: unknown) => {
    // JSON for every value, so "1" and 1 read differently: "payments" | "app/2026-12-24.jsonl", "x" | 1
    try { return (JSON.parse(String(k)) as unknown[]).map((v) => JSON.stringify(v)).join(" | "); } catch { return String(k); }
  };
  const groupList = (xs: unknown) => Array.isArray(xs)
    ? xs.map((g) => (g && typeof g === "object" && "group" in g ? { ...(g as object), group: tuple((g as { group: unknown }).group), key: label((g as { group: unknown }).group) } : tuple(g)))
    : xs;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === "expr") { out.expr = asked; out.group_columns = mg.cols; continue; }
    if (k === "value") out.value = Array.isArray(v) ? v.map(tuple) : tuple(v);
    else if (k === "groups" || k === "leaders") out[k] = groupList(v);
    else if (k === "tied_at_cutoff" || k === "tied_groups") out[k] = Array.isArray(v) ? v.map(tuple) : v;
    else out[k] = renameColumns(v, names, k); // structure only: data values are never changed
  }
  return { ...inner, text: JSON.stringify(out) };
}

function runMultiColumnGroupBy(
  expr: string,
  rows: Record<string, unknown>[],
): {
  value: Array<{ group: Record<string, unknown>; key: string; score: number }>;
  columns: string[];
  totalGroups: number;
} | null {
  const m = /^(?:(rank)\s+|(top|bottom)(?:\s+(\d+))?\s+)?group\s+by\s+([A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)+)\s+with\s+(count|(?:sum|avg)\s*\([^)]+\))(?:\s+where\s+(.+))?$/i.exec(expr.trim());
  if (!m) return null;
  const isRank = Boolean(m[1]);
  const order = (m[2] || "top").toLowerCase() === "bottom" ? "bottom" : "top";
  const limit = m[3] ? Math.max(1, Number(m[3])) : undefined;
  const cols = m[4].split(",").map((c) => c.trim()).filter(Boolean);
  const agg = m[5];
  const whereClause = m[6];

  const keyToTuple = new Map<string, Record<string, unknown>>();
  const keyedRows = rows.map((r) => {
    const tuple: Record<string, unknown> = {};
    const parts: string[] = [];
    for (const c of cols) {
      const val = c.includes(".") ? getDotPath(r, c) : r[c];
      tuple[c] = val ?? null;
      parts.push(String(val ?? "null"));
    }
    const key = parts.join(" | ");
    if (!keyToTuple.has(key)) keyToTuple.set(key, tuple);
    return { ...r, __jdogo_gb_key: key };
  });

  const rankExpr = `rank group by __jdogo_gb_key with ${agg}` + (whereClause ? ` where ${whereClause}` : "");
  const rankRes = runCompute(rankExpr, keyedRows);
  if (!rankRes.ok || !Array.isArray(rankRes.value)) return null;

  const scored: Array<{ group: Record<string, unknown>; key: string; score: number }> = [];
  for (const rawKey of rankRes.value) {
    const key = String(rawKey);
    const subCond = whereClause
      ? `(${whereClause}) and __jdogo_gb_key = ${JSON.stringify(key)}`
      : `__jdogo_gb_key = ${JSON.stringify(key)}`;
    const sub = runCompute(`${agg} where ${subCond}`, keyedRows);
    if (sub.ok && typeof sub.value === "number") {
      scored.push({ group: keyToTuple.get(key) ?? {}, key, score: sub.value });
    }
  }
  scored.sort((a, b) => (order === "bottom" ? a.score - b.score : b.score - a.score));

  const out = isRank || limit === undefined ? scored : scored.slice(0, limit);
  return { value: out, columns: cols, totalGroups: scored.length };
}

/**
 * Handles group-by tie errors from runCompute by computing the full ranked group list
 * and returning EVERY strict leader above the cutoff PLUS all tied groups at the cutoff
 * (never dropping leaders, and never falsely marking a tied result as verified="passed").
 */
function resolveGroupByTie(
  expr: string,
  errorMsg: string,
  rows: Record<string, unknown>[],
): {
  leaders: Array<{ group: string; score: number }>;
  tied_at_cutoff: string[];
  tied_at_cutoff_count: number;
  cutoff_score: number;
  tied_at_position: number;
  groups: Array<{ group: string; score: number }>;
  truncated: boolean;
  tie_hint?: string;
} | null {
  if (!/tie/i.test(errorMsg)) return null;
  const gm = /^(?:(top|bottom)(?:\s+(\d+))?\s+)?group\s+by\s+([A-Za-z_][A-Za-z0-9_.]*)\s+with\s+(count|(?:sum|avg)\s*\([^)]+\))(?:\s+where\s+(.+))?$/i.exec(expr.trim());
  if (!gm) return null;
  const order = (gm[1] || "top").toLowerCase() === "bottom" ? "bottom" : "top";
  const limit = gm[2] ? Math.max(1, Number(gm[2])) : 1;
  const col = gm[3];
  const agg = gm[4];
  const whereClause = gm[5];

  // Get all groups via jdogo/compute's own rank query (handles nested paths & where filtering identically)
  const rankExpr = `rank group by ${col} with ${agg}` + (whereClause ? ` where ${whereClause}` : "");
  const rankRes = runCompute(rankExpr, rows);
  if (!rankRes.ok || !Array.isArray(rankRes.value) || rankRes.value.length === 0) return null;

  // Compute exact score for each ranked group (rank group by returns descending order; reverse for bottom)
  const orderedNames = order === "bottom" ? [...rankRes.value].reverse() : rankRes.value;
  const scored: Array<{ group: string; score: number }> = [];
  for (const rawName of orderedNames) {
    const g = String(rawName);
    const lit = typeof rawName === "number" ? String(rawName) : JSON.stringify(g);
    const subCond = whereClause ? `(${whereClause}) and ${col} = ${lit}` : `${col} = ${lit}`;
    const sub = runCompute(`${agg} where ${subCond}`, rows);
    if (sub.ok && typeof sub.value === "number") {
      scored.push({ group: g, score: sub.value });
    }
  }
  if (scored.length === 0) return null;

  // Ensure deterministic sort by score in the requested direction
  scored.sort((a, b) => (order === "bottom" ? a.score - b.score : b.score - a.score));

  const cutIdx = Math.min(limit - 1, scored.length - 1);
  const cutoffScore = scored[cutIdx].score;
  const leaders = scored.filter((x) => (order === "bottom" ? x.score < cutoffScore : x.score > cutoffScore));
  const allTiedAtCutoff = scored.filter((x) => x.score === cutoffScore);

  const tiedSlice = allTiedAtCutoff.slice(0, tiedShown(limit, leaders.length, allTiedAtCutoff.length));
  const truncated = allTiedAtCutoff.length > tiedSlice.length;

  return {
    leaders,
    tied_at_cutoff: tiedSlice.map((x) => x.group),
    tied_at_cutoff_count: allTiedAtCutoff.length,
    cutoff_score: cutoffScore,
    tied_at_position: limit,
    groups: [...leaders, ...tiedSlice],
    truncated,
    ...(truncated ? { tie_hint: tieHint(order, cutoffScore, allTiedAtCutoff.length, tiedSlice.length, leaders.length) } : {}),
  };
}

/** Most groups recounted one by one (one pass splits the rows by group first); above it only the listed ones. */
const GROUP_CHECK_LIMIT = 1000;
/** Groups listed in a group-by result. */
const GROUPS_SHOWN = 10;
/** At most this many groups in all: every group is listed (round 21: 6 services x 5 days = 30 groups, 10 listed, and
 *  Haiku asked for each service on its own, up to 23 calls). */
const ALL_GROUPS_UP_TO = 50;
/** Groups listed with their values: without `top N`, all of them up to 50; else 10, or the N of `top N` up to 50. */
export function groupsShown(spec: { limit?: number }, total = Infinity): number {
  if (spec.limit === undefined && total <= ALL_GROUPS_UP_TO) return total;
  return Math.min(50, Math.max(GROUPS_SHOWN, spec.limit ?? 0));
}

/**
 * For a single-column group-by (`[top N | bottom N | rank] group by <col> with count|sum(x)|avg(x) [where <cond>]`),
 * lists the leading groups with their exact values, so the model can see how close they are. In the agent benchmark,
 * without the values, models fetched the whole table to check the winner.
 *
 * The order comes from runCompute's own ranking; each listed value is its own query, recounted by the independent
 * checker (verifyResult). When the table is small enough every group is computed and recounted, and the answer is
 * "passed" only if the recounted leaders are exactly the reported ones; otherwise it stays "not checked".
 */
/**
 * verifyResult, also through the normalized spelling when the one the model wrote is not one the checker reads
 * ("count() where ..."), as long as compute gives the same answer for both.
 */
function verifyCanonical(expr: string, rows: Record<string, unknown>[], value: unknown): string {
  const first = verifyResult(expr, rows, value);
  if (!first.startsWith("not checked")) return first;
  const canon = normalizeQueryExpr(expr);
  if (canon === expr.trim()) return first;
  const again = runCompute(canon, rows);
  if (!again.ok || JSON.stringify(again.value) !== JSON.stringify(value)) return first;
  const second = verifyResult(canon, rows, value);
  return second.startsWith("not checked") ? first : second;
}

function groupByDetails(
  expr: string,
  rows: Record<string, unknown>[],
  value: unknown,
): { groups: Array<{ group: unknown; value: number }>; total_groups: number; verified: string } | null {
  // every spelling compute accepts ("count() ... group by ns", "count group by ns") gets the same values and check
  const spec = groupSpec(expr.trim()) ?? groupSpec(normalizeQueryExpr(expr));
  if (!spec) return null;
  // one pass splits the rows by group; each group's rows then go through runCompute and its recount
  let parts;
  try { parts = GroupAccumulator.partition(rows, spec.col, 0); } catch { return null; } // to count the groups
  const acc = new GroupAccumulator(spec, Infinity, GROUP_CHECK_LIMIT, false);
  if (parts.size > GROUP_CHECK_LIMIT) {
    // too many groups to check one by one: score the ones the answer lists, never claim "passed"
    const rank = runCompute(`rank group by ${spec.col} with ${spec.agg === "count" ? "count" : `${spec.agg}(${spec.aggCol})`}` + (spec.where ? ` where ${spec.where}` : ""), rows);
    if (!rank.ok || !Array.isArray(rank.value)) return null;
    const names = spec.order === "bottom" && !spec.rankAll ? [...(rank.value as unknown[])].reverse() : (rank.value as unknown[]);
    const listed = names.slice(0, groupsShown(spec, names.length));
    const scored: Array<{ group: unknown; value: number }> = [];
    for (const g of listed) {
      const p = parts.get(g);
      if (!p) return null;
      const one = new GroupAccumulator(spec, 1, 1, false);
      try { one.add(p.rows, p.first); } catch { return null; }
      const s = one.scores()[0];
      if (s) scored.push({ group: g, value: s.value });
    }
    return { groups: scored, total_groups: parts.size, verified: `not checked: group-by (${parts.size} groups; the ${scored.length} listed were recounted)` };
  }
  try { acc.add(rows, 0); } catch { return null; }
  const scores = acc.scores();
  const sign = spec.order === "bottom" && !spec.rankAll ? 1 : -1;
  const ordered = [...scores].sort((a, b) => (sign * a.value - sign * b.value) || (a.first - b.first));
  const picked = pickGroups(spec, scores);
  let verified = acc.verified;
  if (verified === "passed") {
    if ("error" in picked) verified = `mismatch: compute=${JSON.stringify(value)}, recount: ${picked.error}`;
    else if (JSON.stringify(picked.value) !== JSON.stringify(value)) verified = `mismatch: compute=${JSON.stringify(value)}, recount=${JSON.stringify(picked.value)}`;
  }
  return { groups: ordered.slice(0, groupsShown(spec, scores.length)).map((s) => ({ group: s.group, value: s.value })), total_groups: scores.length, verified };
}

/**
 * When a query matches 0 rows, checks equality filters (`col = "val"`) in the `where` clause against
 * the column's actual distinct values (if low-cardinality, <= 15 unique values) so a typo like
 * `result = "failed"` instead of `"failure"` surfaces the real values instead of silently returning 0.
 */
function zeroMatchValueHints(
  expr: string,
  rows: Record<string, unknown>[],
): Record<string, { queried: string; available_values: unknown[] }> | undefined {
  const wm = /\bwhere\s+(.+)$/i.exec(expr);
  if (!wm) return undefined;
  const wherePart = wm[1];
  const hints: Record<string, { queried: string; available_values: unknown[] }> = {};
  const re = /\b([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wherePart)) !== null) {
    const col = m[1];
    const queried = m[2];
    if (hints[col]) continue;
    const distinct = new Set<unknown>();
    let tooMany = false;
    for (const r of rows) {
      const v = col.includes(".") ? getDotPath(r, col) : r[col];
      if (v === undefined || v === null) continue;
      distinct.add(v);
      if (distinct.size > 15) { tooMany = true; break; }
    }
    if (!tooMany && distinct.size > 0 && !distinct.has(queried)) {
      hints[col] = { queried, available_values: [...distinct].sort() };
    }
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

/** Evaluates jdogo_ctx (unified) or any of the 7 individual virtual JDogo MCP tools deterministically. */
export function executeVirtualTool(
  store: ContextStore,
  name: string,
  args: Record<string, unknown>,
  mode: "readable" | "compact",
): VirtualToolResult {
  // Support unified `jdogo_ctx` tool by dispatching `op` -> `jdogo_<op>`
  if (name === "jdogo_ctx") {
    const op = typeof args.op === "string" ? args.op.trim().toLowerCase() : "";
    if (!op) return { isError: true, text: `Missing required parameter "op" (query|lookup|slice|diff|describe|snapshot|release).` };
    name = `jdogo_${op}`;
  }
  const handle = typeof args.handle === "string" ? args.handle.trim() : "";
  if (!handle) {
    return { isError: true, text: `Missing required parameter "handle" (expected e.g. "ctx_...").` };
  }

  if (name === "jdogo_release") {
    const existed = store.release(handle);
    return {
      text: JSON.stringify({ handle, released: existed }),
    };
  }

  const version = typeof args.version === "number" && Number.isInteger(args.version) && args.version >= 1
    ? args.version
    : undefined;

  if (name === "jdogo_describe") {
    const entry = store.get(handle);
    if (!entry) {
      return { isError: true, text: `Context handle "${handle}" not found or expired.` };
    }
    const descriptor = {
      protocol: "jcp/1.0",
      handle: entry.handle,
      tool: entry.tool,
      version: entry.version,
      availableVersions: [...entry.versions.keys()],
      recordCount: entry.rows.length,
      idField: entry.idField,
      wrapperKey: entry.wrapperKey ?? null,
      fields: Object.keys(entry.rows[0] ?? {}),
      fingerprint: entry.fingerprint.slice(0, 16),
      jsonTokens: entry.jsonTokens,
      ttlSeconds: Math.round(store.ttlMillis / 1000),
      ...(entry.pagedArgs ? { partial: true, paging_args: entry.pagedArgs } : {}),
      capabilities: ["describe", "query", "slice", "lookup", "snapshot", "diff", "release"],
      schema: entry.schemaSummary.trim(),
    };
    return { text: JSON.stringify(descriptor) };
  }

  if (name === "jdogo_diff") {
    const entry = store.get(handle);
    if (!entry) return { isError: true, text: `Context handle "${handle}" not found or expired.` };
    const fromV = typeof args.fromVersion === "number" && Number.isInteger(args.fromVersion) ? args.fromVersion : -1;
    const toV = typeof args.toVersion === "number" && Number.isInteger(args.toVersion) ? args.toVersion : entry.version;
    const a = entry.versions.get(fromV);
    const b = entry.versions.get(toV);
    if (!a || !b) {
      return {
        isError: true,
        text: `Version(s) unavailable for ${handle} (requested v${fromV} -> v${toV}; available: [${[...entry.versions.keys()].join(", ")}]).`,
      };
    }
    if (a.fingerprint === b.fingerprint) {
      return { text: formatDeltaSync({ kind: "unchanged", handle, fromVersion: fromV, toVersion: toV, totalRows: b.rows.length }, entry.tool, mode) };
    }
    if (!entry.idField) {
      return { isError: true, text: `Cannot compute keyed diff for ${handle}: dataset has no unique identifier column.` };
    }
    const d = diffKeyedRows(a.rows, b.rows, entry.idField, true);
    if (!d) {
      return {
        text:
          `Cannot show ${handle} v${fromV} -> v${toV} as a patch: some rows lost a property they had in v${fromV}, ` +
          `and a patch cannot express a removed property. Use op=snapshot with version=${toV} for the exact rows.`,
      };
    }
    return {
      text: formatDeltaSync({
        kind: "patch", handle, fromVersion: fromV, toVersion: toV,
        idField: entry.idField, added: d.added, changed: d.changed, removed: d.removed, totalRows: b.rows.length,
      }, entry.tool, mode),
    };
  }

  const resolved = store.getVersion(handle, version);
  if (!resolved) {
    const exists = store.get(handle);
    if (exists && version !== undefined) {
      return {
        isError: true,
        text: `Version v${version} not found for ${handle} (available: [${[...exists.versions.keys()].join(", ")}]).`,
      };
    }
    return {
      isError: true,
      text: `Context handle "${handle}" not found or expired. Re-run the original tool to refresh the dataset.`,
    };
  }
  const { entry, snap } = resolved;

  if (name === "jdogo_snapshot") {
    const fmt = args.format === "json" ? "json" : "jdogo";
    const maxRows = typeof args.maxRows === "number" && Number.isInteger(args.maxRows) && args.maxRows >= 1
      ? Math.min(args.maxRows, 2000)
      : 500;
    const rows = snap.rows.slice(0, maxRows);
    const truncated = rows.length < snap.rows.length;
    let body: string;
    if (fmt === "json") {
      body = JSON.stringify(rows);
    } else {
      try {
        body = mode === "compact" ? encode(rows) : encodeVerbatim(rows);
      } catch {
        body = JSON.stringify(rows);
      }
    }
    const header = `${handle} snapshot (v${snap.version}, ${rows.length} of ${snap.rows.length} rows${truncated ? ", capped by maxRows" : ""}, format=${fmt}):`;
    return { text: `${header}\n${body}` };
  }

  if (name === "jdogo_query") {
    const at = { handle, version: snap.version, tool: entry.tool, pagedArgs: snap.pagedArgs, incomplete: snap.incomplete };
    // several aggregates in one query, order by (spellings.ts): each part as a query of its own
    return runSpelled(args, (a) => queryRows(at, snap.rows, a)) ?? queryRows(at, snap.rows, args);
  }

  if (name === "jdogo_slice") {
    const offset = typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
    const rawLimit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 ? args.limit : 20;
    const limit = Math.min(rawLimit, 200);
    const fields = Array.isArray(args.fields) ? args.fields.filter((f): f is string => typeof f === "string") : undefined;

    let page = snap.rows.slice(offset, offset + limit);
    if (fields && fields.length > 0) {
      page = page.map((r) => {
        const projected: Record<string, unknown> = {};
        for (const f of fields) {
          const val = f.includes(".") ? getDotPath(r, f) : r[f];
          if (val !== undefined) projected[f] = val;
        }
        return projected;
      });
    }
    let encoded: string;
    try {
      encoded = page.length > 0 ? (mode === "compact" ? encode(page) : encodeVerbatim(page)) : "[]";
    } catch {
      encoded = JSON.stringify(page);
    }
    const end = Math.min(offset + page.length, snap.rows.length);
    const header = `${handle} (v${snap.version}) slice: rows ${offset + 1}..${end} of ${snap.rows.length}` +
      (end < snap.rows.length ? ` (next offset: ${end})` : " (end of dataset)");
    return { text: `${header}\n${encoded}` };
  }

  if (name === "jdogo_lookup") {
    const field = typeof args.field === "string" ? args.field.trim() : "";
    if (!field) return { isError: true, text: `Missing required parameter "field" for jdogo_lookup.` };
    const target = args.value;
    const rawLimit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 ? args.limit : 20;
    const limit = Math.min(rawLimit, 100);

    const matches: Record<string, unknown>[] = [];
    let totalMatches = 0;
    for (const r of snap.rows) {
      const val = field.includes(".") ? getDotPath(r, field) : r[field];
      if (val === target || (typeof val === "number" && typeof target === "string" && String(val) === target)) {
        totalMatches++;
        if (matches.length < limit) matches.push(r);
      }
    }
    if (matches.length === 0) {
      return { text: `${handle} (v${snap.version}) lookup ${field}=${JSON.stringify(target)}: 0 matches.` };
    }
    let encoded: string;
    try {
      encoded = mode === "compact" ? encode(matches) : encodeVerbatim(matches);
    } catch {
      encoded = JSON.stringify(matches);
    }
    return {
      text: `${handle} (v${snap.version}) lookup ${field}=${JSON.stringify(target)}: showing ${matches.length} of ${totalMatches} match(es)\n${encoded}`,
    };
  }

  return { isError: true, text: `Unknown JDogo virtual tool: ${name}` };
}

const DERIVED_ARG = "__jdogo_derived";
/** Set on the inner query of a multi-column group by, so it is not rewritten twice. */
const MULTI_ARG = "__jdogo_multi";
/** Set on the inner query of a query with time buckets. */
const BUCKET_ARG = "__jdogo_buckets";
const DERIVED_COLS_ARG = "__jdogo_derived_columns";

/** Labels a result computed over derived columns with the query as asked and how each column was made. */
function withDerivedColumns(
  inner: VirtualToolResult,
  asked: string,
  rewritten: string,
  derived: { column: string; formula: string; null_rows: number; rounded_rows?: number; mismatch_rows?: number; overflow_rows?: number }[],
  d?: Derivation,
): VirtualToolResult {
  const how = derived.map((d) => `${d.column} = ${d.formula}`).join("; ");
  if (inner.isError) return { ...inner, text: `${inner.text} (query rewritten as "${rewritten}" with ${how})` };
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(inner.text); } catch { return inner; }
  // 4.4.1: an answer over derived values is checked only when every value was exact and the floating-point recount
  // agreed (arith.ts). A mismatch is a fault and says so; rounded values make the answer unchecked, not wrong.
  // Order: a recount that disagrees is a fault; values beyond the number range were left out (incomplete); values with
  // more than 17 significant digits reach the aggregation rounded; otherwise sums, averages, medians and extremes of
  // repeating decimals are recounted on the exact fractions (exact-aggregate.ts).
  const mismatch = derived.reduce((n, x) => n + (x.mismatch_rows ?? 0), 0);
  const overflow = derived.reduce((n, x) => n + (x.overflow_rows ?? 0), 0);
  const rounded = derived.reduce((n, x) => n + (x.rounded_rows ?? 0), 0);
  let verifiedOk = inner.verified;
  if (overflow > 0) {
    payload.complete = false;
    payload.incomplete_reason = `${overflow} derived value(s) are beyond the number range (about 1.8e308) and were left out`;
  }
  if (typeof payload.verified === "string" && payload.verified.startsWith("passed")) {
    const fail = (text: string) => { payload.verified = text; verifiedOk = false; };
    if (mismatch > 0) fail(`mismatch: ${mismatch} derived value(s) disagree with an independent recount`);
    else if (overflow > 0) fail(`not checked: ${payload.incomplete_reason}`);
    else if (rounded > 0) fail(`not checked: ${rounded} derived value(s) have more than 17 significant digits and reach the aggregation rounded`);
    else if (d) {
      const outcome = exactAggregate(payload, String(payload.expr ?? rewritten), d.rows, d.exact, d.inexact);
      if (outcome.kind === "mismatch") fail(`mismatch: ${outcome.reason}`);
      else if (outcome.kind === "unsupported") fail(`not checked: ${outcome.reason}`);
      // exact_recount is true only when the recount was exact; a fixed-point sum says so in value_rounding
      else if (outcome.kind === "recounted") payload.exact_recount = true;
      else if (outcome.kind === "rounded") payload.exact_recount = false;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    out[k] = v;
    if (k === "expr") {
      out.expr = asked;
      out.rewritten_expr = rewritten;
      out.derived_columns = derived.map((d) => ({
        ...d,
        note: d.null_rows > 0 ? `${d.null_rows === 1 ? "1 row has" : `${d.null_rows} rows have`} no value (an operand is missing or not a number, or a divisor is 0); they match no comparison and are left out of aggregates` : undefined,
      }));
      // the description follows what this answer did: exact, or a fixed-point sum within value_error_bound
      out.arithmetic = payload.exact_recount === false
        ? `bounded precision (values as written and comparisons exact; this sum was taken in fixed point, see value_rounding; the value shown is within ${String(payload.value_error_bound)} of the exact value)`
        : "exact (values as written; comparisons and sums exact; a repeating decimal such as 1/3 is shown to 30 places with value_fraction)";
    }
  }
  return { ...inner, verified: verifiedOk, text: JSON.stringify(out) };
}

/**
 * jdogo_query over a list of rows: runCompute with its fallbacks (normalized word order, multi-column group by,
 * ties, dirty non-numeric values) and the independent check. `ctx` names the handle the rows belong to.
 */
export function queryRows(
  ctx: { handle: string; version: number; tool: string; pagedArgs?: string; incomplete?: string },
  rows: Record<string, unknown>[],
  args: Record<string, unknown>,
): VirtualToolResult {
  const handle = ctx.handle;
  const rawExpr = typeof args.expr === "string" ? args.expr.trim() : "";
  if (!rawExpr) return { isError: true, text: `Missing required parameter "expr" for jdogo_query.` };
  const wantVerify = args.verify !== false;
  const partialFields = ctx.pagedArgs
    ? {
        partial: true,
        paging_args: ctx.pagedArgs,
        partial_warning: `Computed over a paged subset (${ctx.pagedArgs}), not the full dataset; re-call ${ctx.tool || "the tool"} without limit/offset for complete data.`,
      }
    : {};
  let expr = rawExpr;
  let res = computeRows(expr, rows, { withRefs: true });
  // time buckets (hour(ts), day(ts), month(ts)): the query over derived label columns, told back in its own words
  if (!res.ok && args[BUCKET_ARG] !== true) {
    const taken = new Set<string>();
    for (const r of rows) for (const k in r) taken.add(k);
    const bq = bucketQuery(rawExpr, taken);
    if (bq && "error" in bq) return { isError: true, text: `jdogo_query: ${bq.error}` };
    if (bq) {
      const stats = emptyStats(bq.buckets);
      const derived = addBuckets(rows, bq.buckets, stats);
      return withBuckets(queryRows(ctx, derived, { ...args, expr: bq.expr, [BUCKET_ARG]: true }), rawExpr, bq.buckets, stats, bq.expr);
    }
  }
  // group by several columns: a one-column group by over an exact key (checked, ties handled), keys mapped back
  if (!res.ok && args[MULTI_ARG] !== true) {
    const taken = new Set<string>();
    for (const r of rows) for (const k in r) taken.add(k);
    const mg = multiGroup(rawExpr, taken) ?? multiGroup(normalizeQueryExpr(rawExpr), taken);
    if (mg) {
      const keyed = rows.map((r) => ({ ...r, [mg.keyCol]: groupKey(r, mg.cols) }));
      return withGroupTuples(queryRows(ctx, keyed, { ...args, expr: mg.expr, [MULTI_ARG]: true }), rawExpr, mg);
    }
  }
  // Arithmetic between columns (`errors / requests > 0.01`, `avg(price * qty)`) and comparisons between two columns
  // are not in jdogo/compute's grammar: run the query again over derived columns (see arith.ts).
  if (!res.ok && args[DERIVED_ARG] !== true) {
    const d = deriveArithmetic(rawExpr, rows);
    if (d) return withDerivedColumns(queryRows(ctx, d.rows, { ...args, expr: d.expr, [DERIVED_ARG]: true, [DERIVED_COLS_ARG]: d.derived.map((x) => x.column) }), rawExpr, d.expr, d.derived, d);
  }
  if (!res.ok) {
    const normalized = normalizeQueryExpr(rawExpr);
    if (normalized !== rawExpr) {
      const retry = computeRows(normalized, rows, { withRefs: true });
      if (retry.ok || (retry.error && (/tie/i.test(retry.error) || /non-numeric/i.test(retry.error)))) {
        expr = normalized;
        res = retry;
      }
    }
    // Multi-column group by (e.g. `group by action, result with count()`)
    if (!res.ok) {
      const multi = runMultiColumnGroupBy(normalized, rows);
      if (multi) {
        return {
          text: JSON.stringify({
            handle,
            version: ctx.version,
            expr: normalized,
            columns: multi.columns,
            value: multi.value,
            total_groups: multi.totalGroups,
            total_rows: rows.length,
            verified: "not checked: group-by-multi",
            ...partialFields,
          }),
          verified: false,
        };
      }
    }
  }
  if (!res.ok && res.error && /tie/i.test(res.error)) {
    // exact scores for every group, then the same tie answer as a file read from disk
    const spec = groupSpec(normalizeQueryExpr(expr));
    if (spec && !spec.having && !spec.rankAll) {
      const acc = new GroupAccumulator(spec, Infinity, GROUP_CHECK_LIMIT, true);
      let scores: ReturnType<GroupAccumulator["scores"]> | null = null;
      try { acc.add(rows, 0); scores = acc.scores(); } catch { scores = null; }
      if (scores?.length) {
        const reasons = incompleteReasons(ctx);
        return {
          text: JSON.stringify({
            // the 4.3.1 shape (a frozen transcript pins it); `complete: false` only when rows are missing
            handle, version: ctx.version, expr, ...tieAnswer(spec, scores), total_rows: rows.length,
            ...(reasons.length ? { complete: false, incomplete: reasons.join("; ") } : {}), verified: "not checked: group-by-tie", ...partialFields,
          }),
          verified: false,
        };
      }
    }
    const tie = resolveGroupByTie(normalizeQueryExpr(expr), res.error, rows);
    if (tie) {
      return {
        text: JSON.stringify({
          handle,
          version: ctx.version,
          expr,
          value: tie.groups.map((g) => g.group),
          leaders: tie.leaders,
          tied: true,
          tied_at_position: tie.tied_at_position,
          cutoff_score: tie.cutoff_score,
          tied_at_cutoff: tie.tied_at_cutoff,
          tied_at_cutoff_count: tie.tied_at_cutoff_count,
          groups: tie.groups,
          ...(tie.truncated ? { truncated: true, tie_hint: tie.tie_hint } : {}),
          total_rows: rows.length,
          verified: "not checked: group-by-tie",
          ...partialFields,
        }),
        verified: false,
      };
    }
  }
  // Recover gracefully when an aggregate hits dirty non-numeric string values (e.g. "N/A"). The values left out make
  // the answer incomplete, so it is never reported as "passed" -- except whole numbers kept as text to stay exact
  // (more than 15 digits), which a sum adds in exactly instead of leaving out.
  if (!res.ok && res.error && /non-numeric/i.test(res.error)) {
    const am = /^(avg|sum|min|max|median)\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)(?:\s+where\s+(.+))?$/i.exec(expr);
    if (am) {
      const aggName = am[1].toLowerCase();
      const col = am[2];
      const whereClause = am[3];
      const skippedRows: Record<string, unknown>[] = [];
      const cleanedRows = rows.filter((r) => {
        const v = col.includes(".") ? getDotPath(r, col) : r[col];
        if (v === null || v === undefined) return true; // runCompute already ignores null/missing
        if (typeof v === "number" && Number.isFinite(v)) return true;
        skippedRows.push(r);
        return false;
      });
      // a column of nothing but long whole numbers kept as text is still a sum that can be added exactly
      const onlyLongWholes = aggName === "sum" && !whereClause && skippedRows.length > 0
        && skippedRows.every((r) => { const v = col.includes(".") ? getDotPath(r, col) : r[col]; return typeof v === "string" && LONG_WHOLE_TEXT.test(v); });
      if (skippedRows.length > 0 && (cleanedRows.length > 0 || onlyLongWholes)) {
        const cleanRes = computeRows(expr, cleanedRows, { withRefs: true });
        if (cleanRes.ok) {
          // the skipped values the query's filter would have matched; past 10,000 skipped rows only their number is
          // known (from two counts), and none is added in
          let skippedValues: unknown[] | null = null;
          let skippedCount = skippedRows.length;
          if (!whereClause) skippedValues = skippedRows.map((r) => (col.includes(".") ? getDotPath(r, col) : r[col]));
          else if (skippedRows.length <= 10_000) {
            skippedValues = skippedRows
              .filter((r) => { const c = runCompute(`count where ${whereClause}`, [r]); return c.ok && c.value === 1; })
              .map((r) => (col.includes(".") ? getDotPath(r, col) : r[col]));
          } else {
            const allMatched = runCompute(`count where ${whereClause}`, rows);
            const cleanMatched = runCompute(`count where ${whereClause}`, cleanedRows);
            if (allMatched.ok && cleanMatched.ok && typeof allMatched.value === "number" && typeof cleanMatched.value === "number") {
              skippedCount = Math.max(0, allMatched.value - cleanMatched.value);
            }
          }
          if (skippedValues) skippedCount = skippedValues.length;
          const baseVerification = wantVerify ? verifyResult(expr, cleanedRows, cleanRes.value) : "skipped";
          const cleanTotal = cleanRes.value;
          const canAddExactly = aggName === "sum" && skippedValues !== null && skippedValues.length > 0
            && skippedValues.every((v) => typeof v === "string" && LONG_WHOLE_TEXT.test(v))
            && (typeof cleanTotal === "number" ? Number.isSafeInteger(cleanTotal) : typeof cleanTotal === "string" && WHOLE_TEXT.test(cleanTotal));
          const reasons = incompleteReasons(ctx);
          if (canAddExactly) {
            const total = (skippedValues as string[]).reduce((t, v) => t + BigInt(v), BigInt(cleanTotal as number | string));
            const verification = qualifyVerification(baseVerification, reasons);
            return {
              text: JSON.stringify({
                handle,
                version: ctx.version,
                expr,
                value: exactInteger(total),
                matched_rows: (cleanRes.matched_rows ?? cleanedRows.length) + skippedCount,
                added_exactly_from_text: skippedCount,
                total_rows: rows.length,
                complete: reasons.length === 0,
                verified: verification,
                ...partialFields,
              }),
              verified: verification === "passed",
            };
          }
          const skippedNonNumeric = skippedCount;
          if (skippedNonNumeric > 0) {
            reasons.push(skippedNonNumeric === 1 ? "1 value is not a number and was left out" : `${skippedNonNumeric} values are not numbers and were left out`);
          }
          const verification = qualifyVerification(baseVerification, reasons);
          return {
            text: JSON.stringify({
              handle,
              version: ctx.version,
              expr,
              value: cleanRes.value,
              matched_rows: cleanRes.matched_rows ?? cleanedRows.length,
              skipped_non_numeric: skippedNonNumeric,
              total_rows: rows.length,
              complete: reasons.length === 0,
              verified: verification,
              ...partialFields,
            }),
            verified: verification === "passed",
          };
        }
      }
    }
  }
  // A filtered row listing (`order_id where status = "refunded"`, `all where ...`, a bare condition): the grammar
  // needs an aggregate, so list the matching rows here (see listing.ts).
  if (!res.ok) {
    const hidden = new Set<string>(Array.isArray(args[DERIVED_COLS_ARG]) ? (args[DERIVED_COLS_ARG] as string[]) : []);
    const known = new Set<string>();
    for (const r of rows) for (const k of Object.keys(r)) known.add(k);
    const req = parseListing(rawExpr, (c) => known.has(c) || (c.includes(".") && known.has(c.split(".")[0])));
    if (req) {
      const offset = typeof args.offset === "number" && Number.isInteger(args.offset) ? args.offset : undefined;
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : undefined;
      const listed = listRows(req, rows, hidden, offset, limit);
      if (!("error" in listed)) {
        const reasons = incompleteReasons(ctx);
        const verification = qualifyVerification(wantVerify ? listed.verified : "skipped", reasons);
        return {
          text: JSON.stringify({
            handle,
            version: ctx.version,
            expr: rawExpr,
            listing: true,
            ...listed,
            total_rows: rows.length,
            complete: reasons.length === 0,
            verified: verification,
            ...partialFields,
          }),
          verified: verification === "passed",
        };
      }
    }
  }
  if (!res.ok) {
    return { isError: true, text: `jdogo_query error on ${handle} (v${ctx.version}): ${res.error ?? "evaluation failed"}${/Parse error/.test(res.error ?? "") ? likeHint(rawExpr) : ""}` };
  }
  const grouped = groupByDetails(expr, rows, res.value);
  const reasons = incompleteReasons(ctx);
  const verification = qualifyVerification(
    !wantVerify ? "skipped" : grouped ? grouped.verified : verifyCanonical(expr, rows, res.value),
    reasons,
  );
  const matchedRows = res.matched_rows ?? rows.length;
  const zeroHints = (matchedRows === 0 || res.value === 0) ? zeroMatchValueHints(expr, rows) : undefined;
  const payload = {
    handle,
    version: ctx.version,
    expr,
    value: res.value,
    ...(grouped ? { groups: grouped.groups, total_groups: grouped.total_groups } : {}),
    matched_rows: matchedRows,
    total_rows: rows.length,
    complete: reasons.length === 0,
    verified: verification,
    ...partialFields,
    ...(zeroHints ? { hint: zeroHints } : {}),
    // the lens shows three (round 21: refs were 24% of its answers); the proxy keeps 20, as its frozen transcripts pin
    ...(res.row_refs ? { row_refs: res.row_refs.slice(0, refsShown(args)), row_refs_total: res.row_refs.length } : {}),
  };
  return { text: JSON.stringify(payload), verified: verification === "passed" };
}
