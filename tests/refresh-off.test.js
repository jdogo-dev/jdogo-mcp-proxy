// 4.4 rollback path: with no refresh options the proxy answers byte for byte as 4.3.1 + the merged main did. The
// fixture was written by this same script running main's build (763c79e):
//   REFRESH_OFF_WRITE=1 REFRESH_OFF_DIST=<main checkout>/dist node tests/refresh-off.test.js
// Rewritten after 4.5.0 for one intended change: the injected jdogo_ctx in step 3 (tools/list) now carries MCP tool
// annotations; the other 25 steps were checked to be identical to the earlier fixture.
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const FIXTURE = path.join(__dirname, "fixtures", "refresh-off-transcript.json");

function transcript(dist) {
  // Handles are random by design; for a byte-for-byte comparison the test makes them a fixed sequence.
  const crypto = require("crypto");
  let n = 0;
  crypto.randomBytes = (size) => { const b = Buffer.alloc(size); b.writeUInt32BE(++n, size - 4); return b; };
  const mod = require(path.join(dist, "proxy"));
  const { ProxyState, defaultConfig, trackClientLine } = mod;
  // main (4.3.x) has interceptClientLine/rewriteServerLine; the refresh builds route through routeClientLine/routeServerLine
  const routeClientLine = mod.routeClientLine
    ? (st, l) => { const r = mod.routeClientLine(st, l); return r ? { reply: r.reply, upstream: r.upstream } : null; }
    : (st, l) => { const r = mod.interceptClientLine(st, l); return r === null ? null : { reply: r }; };
  const routeServerLine = mod.routeServerLine ?? mod.rewriteServerLine;
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, sessionId: "refresh-off" }), () => 1_800_000_000_000);
  const out = [];
  const client = (m) => {
    const line = JSON.stringify(m);
    const r = routeClientLine(st, line);
    if (r) { out.push(["client-answered", r.reply ?? r.upstream ?? "absorbed"]); return; }
    trackClientLine(st, line);
    out.push(["client-forwarded", line]);
  };
  const server = (m) => out.push(["server", routeServerLine(st, JSON.stringify(m))]);
  const pods = (n, k) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, ns: i % 2 ? "prod" : "dev", phase: i < k ? "CrashLoop" : "Running", restarts: (i * 7) % 5 }));

  client({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  server({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } } });
  client({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  server({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "note", inputSchema: { type: "object" } }] } });
  let id = 10;
  const call = (args, rows) => {
    const myId = id++;
    client({ jsonrpc: "2.0", id: myId, method: "tools/call", params: { name: "pods", arguments: args } });
    server({ jsonrpc: "2.0", id: myId, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });
    return out[out.length - 1][1];
  };
  const card = call({ ns: "all" }, pods(30, 2));
  const h = /ctx_[\w-]+/.exec(card)[0];
  call({ ns: "all" }, pods(30, 2)); // unchanged
  call({ ns: "all" }, pods(30, 5)); // patch
  const ctx = (a) => client({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: { handle: h, ...a } } });
  ctx({ op: "query", expr: 'count where phase = "CrashLoop"' });
  ctx({ op: "query", expr: "top 1 group by ns with count" });
  ctx({ op: "query", expr: "avg(restarts) where ns = \"prod\"" });
  ctx({ op: "query", expr: "count wher phase" });
  ctx({ op: "query", expr: "count", version: 1 });
  ctx({ op: "query", expr: "count", version: 1, freshness: "latest" }); // ignored while refresh is off
  ctx({ op: "lookup", field: "id", value: "p3" });
  ctx({ op: "slice", offset: 0, limit: 3 });
  ctx({ op: "describe" });
  ctx({ op: "diff", fromVersion: 1, toVersion: 2 });
  ctx({ op: "snapshot", format: "json", version: 1 });
  client({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "note", arguments: {} } });
  server({ jsonrpc: "2.0", id: id - 1, result: { content: [{ type: "text", text: "plain text, not a table" }] } });
  client({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "pods", arguments: { ns: "x" } } });
  server({ jsonrpc: "2.0", id: id - 1, error: { code: -32000, message: "boom" } });
  server({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  return out;
}

if (process.env.REFRESH_OFF_WRITE) {
  const dist = process.env.REFRESH_OFF_DIST;
  if (!dist) throw new Error("set REFRESH_OFF_DIST to the dist folder of the reference build");
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  fs.writeFileSync(FIXTURE, JSON.stringify(transcript(path.resolve(dist)), null, 1) + "\n");
  console.log(`refresh-off: fixture written from ${dist}`);
} else {
  const want = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const got = transcript(path.join(__dirname, "..", "dist"));
  assert.strictEqual(got.length, want.length);
  for (let i = 0; i < want.length; i++) assert.deepStrictEqual(got[i], want[i], `step ${i} differs from the 4.3.1/main transcript`);
  console.log(`refresh-off: ${want.length} steps identical to main with refresh off`);
}
