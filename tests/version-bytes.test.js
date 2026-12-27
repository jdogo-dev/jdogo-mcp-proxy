// Regression: every retained version of a handle counts against maxBytes (it used to count the current version only).
const assert = require("assert");
const { ContextStore, entryBytes, DEFAULT_MAX_VERSIONS_PER_HANDLE } = require("../dist/context.js");

function table(n, seed) {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}`, v: seed * 1000 + i, pad: "x".repeat(40) }));
}
function put(store, tool, rows) {
  const raw = JSON.stringify(rows);
  return store.put(tool, "{}", rows, rows, undefined, raw, 0);
}

// 1. bytes in use = sum of the retained versions, and the version cap still holds
{
  const s = new ContextStore({});
  let entry;
  for (let k = 1; k <= 12; k++) entry = put(s, "list_t", table(50, k)).entry;
  assert.strictEqual(entry.versions.size, DEFAULT_MAX_VERSIONS_PER_HANDLE, "version cap unchanged (8)");
  const sum = [...entry.versions.values()].reduce((a, v) => a + v.rawBytes, 0);
  assert.strictEqual(s.bytesInUse, sum, "all retained versions are charged");
  assert.strictEqual(entryBytes(entry), sum);
  assert.ok(sum > entry.rawBytes * 7, "history is several times the current version");
}

// 2. an UNCHANGED reply adds no bytes
{
  const s = new ContextStore({});
  put(s, "list_t", table(50, 1));
  const before = s.bytesInUse;
  put(s, "list_t", table(50, 1));
  assert.strictEqual(s.bytesInUse, before);
}

// 3. maxBytes is enforced on the whole history: the old accounting let it grow to about 8x the limit
{
  const one = Buffer.byteLength(JSON.stringify(table(50, 1)));
  const s = new ContextStore({ maxBytes: one * 3 + 10 });
  for (let k = 1; k <= 6; k++) {
    const e = put(s, "list_t", table(50, k)).entry;
    const held = s.has(e.handle) ? entryBytes(e) : 0; // what memory really holds, not the store's own counter
    assert.ok(held <= one * 3 + 10, `history within maxBytes after put ${k}: ${held}`);
  }
}

// 4. release and a second handle keep the total exact
{
  const s = new ContextStore({});
  const a = put(s, "list_a", table(30, 1)).entry;
  put(s, "list_a", table(30, 2));
  const b = put(s, "list_b", table(20, 1)).entry;
  assert.strictEqual(s.bytesInUse, entryBytes(s.get(a.handle)) + entryBytes(b));
  s.release(a.handle);
  assert.strictEqual(s.bytesInUse, entryBytes(b));
  s.release(b.handle);
  assert.strictEqual(s.bytesInUse, 0);
}
console.log("version-bytes: 4 storage-accounting checks passed");
