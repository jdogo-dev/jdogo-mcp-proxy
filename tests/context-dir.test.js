// A context folder shared by several proxies (--context-dir): privacy, expiry that follows use, and quotas that
// evict only the writer's own handles.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ContextStore } = require("../dist/context");

const rows = Array.from({ length: 30 }, (_, i) => ({ id: "R" + i, v: i }));
const raw = JSON.stringify(rows);
const put = (s, tool, r = rows) => s.put(tool, "{}", r, r, undefined, JSON.stringify(r), 500).entry;
const mode = (p) => fs.statSync(p).mode & 0o777;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jctx-"));
try {
  // 1. private folder and files, also when the folder already existed with a loose mode
  const old = process.umask(0);
  const d1 = path.join(tmp, "new");
  const alice = new ContextStore({ sessionId: "alice", persistDir: d1 });
  const ea = put(alice, "list");
  if (process.platform !== "win32") {
    assert.strictEqual(mode(d1), 0o700);
    assert.strictEqual(mode(path.join(d1, ea.handle + ".json")), 0o600);
    const loose = path.join(tmp, "loose");
    fs.mkdirSync(loose, { mode: 0o755 });
    new ContextStore({ persistDir: loose });
    assert.strictEqual(mode(loose), 0o700);
  }
  process.umask(old);

  // 2. sessions are separate; the same --session-id reloads; the default id is random
  assert.strictEqual(new ContextStore({ sessionId: "bob", persistDir: d1 }).get(ea.handle), undefined);
  assert.ok(new ContextStore({ sessionId: "alice", persistDir: d1 }).get(ea.handle));
  assert.strictEqual(new ContextStore({ persistDir: d1 }).get(ea.handle), undefined);
  assert.strictEqual(new ContextStore({ persistDir: d1 }).get("../../etc/passwd"), undefined);

  // 3. a handle in use stays on disk past a TTL counted from its last write
  let now = Date.now();
  const d3 = path.join(tmp, "ttl");
  const s1 = new ContextStore({ sessionId: "s", persistDir: d3, ttlMillis: 1000, clock: () => now });
  const e3 = put(s1, "list");
  now += 800; s1.get(e3.handle);
  now += 800;
  new ContextStore({ sessionId: "other", persistDir: d3, ttlMillis: 1000, clock: () => now }); // prunes the folder
  assert.ok(fs.existsSync(path.join(d3, e3.handle + ".json")), "a handle read 0.8 s ago was pruned");
  assert.ok(new ContextStore({ sessionId: "s", persistDir: d3, ttlMillis: 1000, clock: () => now }).get(e3.handle));
  now += 5000;
  assert.strictEqual(new ContextStore({ sessionId: "s", persistDir: d3, ttlMillis: 1000, clock: () => now }).get(e3.handle), undefined);

  // 4. a small quota evicts the writer's own older handles, never another client's
  const d4 = path.join(tmp, "quota");
  const eb = put(new ContextStore({ sessionId: "big", persistDir: d4 }), "list");
  const small = new ContextStore({ sessionId: "small", persistDir: d4, maxDiskBytes: 6000 }) // one 40-row handle file is about 3.7 KB;
  const r2 = Array.from({ length: 40 }, (_, i) => ({ id: "Q" + i, v: i }));
  const first = put(small, "a", r2);
  const second = put(small, "b", r2);
  assert.ok(fs.existsSync(path.join(d4, eb.handle + ".json")), "another client's handle was evicted");
  assert.ok(!fs.existsSync(path.join(d4, first.handle + ".json")), "own older handle kept past the quota");
  assert.ok(fs.existsSync(path.join(d4, second.handle + ".json")));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("✓ Shared context folder: private modes, separate sessions, expiry follows use, quotas evict only own handles");
