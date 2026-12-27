// Experimental freshness (--freshness-info) and opt-in refresh (--refresh-tools), offline: a fake server answers
// the proxy's refresh calls, and a fake clock moves time.
const assert = require("assert");
const {
  ProxyState, defaultConfig, trackClientLine, interceptClientLine, rewriteServerLine,
  routeClientLine, routeServerLine, expireRefreshes,
} = require("../dist/proxy");

const TOOL = "list_pods";
function pods(n, restartsOf = () => 0) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i}`, status: i % 3 ? "Running" : "Pending", restarts: restartsOf(i), cpu: 1.5 }));
}

/** A session: proxy state, a clock, and helpers that play the client and the server. */
function session(opts = {}) {
  let now = 1_700_000_000_000;
  const cfg = defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, ...opts });
  if (cfg.refreshTools && !opts.refreshReadOnly) cfg.refreshReadOnly = new Set(cfg.refreshTools); // the CLI requires it
  const st = new ProxyState(cfg, () => now);
  if (!opts.noToolList) listTools(st);
  let id = 1;
  const s = {
    st,
    advance(sec) { now += sec * 1000; },
    /** The client calls the source tool; the server answers with rows. Returns the text the client gets. */
    fetch(rows, args = { namespace: "prod", limit: 1.50 }) {
      const myId = id++;
      const line = `{"jsonrpc":"2.0","id":${myId},"method":"tools/call","params":{"name":"${TOOL}","arguments":${JSON.stringify(args).replace("1.5", "1.50")}}}`;
      assert.strictEqual(routeClientLine(st, line), null, "a source call is forwarded");
      trackClientLine(st, line);
      const out = routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: myId, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } }));
      return JSON.parse(out).result.content[0].text;
    },
    /** The client calls jdogo_ctx: { reply } (parsed text) or { upstream } (the proxy's own call to the server). */
    ctx(args, allowUpstream = true) {
      const r = routeClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 900 + id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } }), allowUpstream);
      if (r.upstream) return { upstream: JSON.parse(r.upstream), raw: r.upstream };
      const res = JSON.parse(r.reply).result;
      return { reply: res.content[0].text, isError: !!res.isError, json: tryJson(res.content[0].text) };
    },
    /** The server answers the proxy's refresh call; returns what the client gets (parsed), or null. */
    serverReply(upstream, payload) {
      const out = routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: upstream.id, ...payload }));
      if (out === null) return null;
      const o = JSON.parse(out);
      return { id: o.id, text: o.result.content[0].text, isError: !!o.result.isError, json: tryJson(o.result.content[0].text) };
    },
  };
  return s;
}
function tryJson(t) { try { return JSON.parse(t); } catch { return null; } }
function handleOf(card) { return /ctx_[A-Za-z0-9_-]+/.exec(card)[0]; }
const rowsResult = (rows) => ({ result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });

/** 4.4: the server lists its tools first (as every MCP session does); the read-only gate needs that list. */
function listTools(st, tools = [{ name: "list_pods", annotations: { readOnlyHint: true } }, { name: "list_orders", annotations: { readOnlyHint: true } }]) {
  trackClientLine(st, '{"jsonrpc":"2.0","id":"tl-1","method":"tools/list"}');
  routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: "tl-1", result: { tools: tools.map((t) => ({ inputSchema: { type: "object" }, ...t })) } }));
}

let checks = 0;
function check(name, fn) { fn(); checks++; }

// 0. Off by default: the answer is byte for byte what it was, and the tool schema has no refresh fields.
check("off by default", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(40)));
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(!("freshness" in a.json), "no freshness field without the flag");
  assert.ok(!/Snapshot/.test(s.fetch(pods(40, (i) => i))), "no card line without the flag");
});

// 1. D1: the card and every answer say which snapshot, when, and that it is not live.
check("D1 metadata", () => {
  const s = session({ freshnessInfo: true });
  const card = s.fetch(pods(40));
  assert.match(card, /Snapshot taken 2023-11-14T22:13:20\.000Z \(v1\): retained data, not live\. Call list_pods again for current values\./);
  const h = handleOf(card);
  s.advance(95);
  const a = s.ctx({ op: "query", handle: h, expr: "count where status = \"Pending\"" });
  assert.strictEqual(a.json.value, 14);
  assert.deepStrictEqual(
    { ...a.json.freshness, note: undefined },
    { status: "unverified", source: TOOL, version: 1, latest_version: 1, observed_at: "2023-11-14T22:13:20.000Z", age_seconds: 95, refreshable: false, note: undefined },
  );
  assert.match(a.json.freshness.note, /^Retained snapshot, not live data: call list_pods again/);
  // text answers (slice) get a first line; the rows after it are unchanged
  const sl = s.ctx({ op: "slice", handle: h, offset: 0, limit: 2 });
  assert.match(sl.reply.split("\n")[0], /^Freshness: unverified, v1 of list_pods observed .* \(95 s ago\)\./);
  const plain = session();
  const ph = handleOf(plain.fetch(pods(40)));
  assert.strictEqual(sl.reply.split("\n").slice(1).join("\n"), plain.ctx({ op: "slice", handle: ph, offset: 0, limit: 2 }).reply.replace(ph, h));
  // freshness never claims "live": the UNCHANGED reply re-confirms the snapshot, so the age starts again
  s.advance(10);
  s.fetch(pods(40));
  assert.strictEqual(s.ctx({ op: "query", handle: h, expr: "count" }).json.freshness.age_seconds, 0);
  assert.strictEqual(s.ctx({ op: "query", handle: h, expr: "count" }).json.freshness.status, "unverified");
});

// 2. Source updated right after retrieval: D1 cannot know (stays unverified); D2 "latest" calls the source again.
check("update right after retrieval", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  const d1 = s.ctx({ op: "query", handle: h, expr: "sum(restarts)" });
  assert.strictEqual(d1.json.value, 0);
  assert.strictEqual(d1.json.freshness.status, "unverified");
  assert.strictEqual(d1.json.freshness.refreshable, true);
  const r = s.ctx({ op: "query", handle: h, expr: "sum(restarts)", freshness: "latest" });
  assert.ok(r.upstream, "latest sends the original call to the server");
  // the original arguments, byte for byte (1.50 stays 1.50), under the proxy's own id
  assert.strictEqual(r.raw, `{"jsonrpc":"2.0","id":${JSON.stringify(r.upstream.id)},"method":"tools/call","params":{"name":"list_pods","arguments":{"namespace":"prod","limit":1.50}}}`);
  assert.match(r.upstream.id, /^jdogo-refresh-[a-z0-9]+-\d+$/);
  const out = s.serverReply(r.upstream, rowsResult(pods(40, (i) => (i === 7 ? 4 : 0))));
  assert.strictEqual(out.json.value, 4, "answered over the new data");
  assert.strictEqual(out.json.freshness.status, "refreshed");
  assert.strictEqual(out.json.freshness.version, 2);
  assert.strictEqual(out.json.freshness.age_seconds, 0);
  assert.strictEqual(s.st.refreshStats.refreshed, 1);
  // the client's id comes back, not the proxy's
  assert.ok(typeof out.id === "number" && out.id >= 900);
});

// 3. Context compaction: the agent keeps only the handle; the proxy still knows the call, so recovery works.
check("after compaction", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  s.advance(1800 - 1); // just inside the 30 min TTL; the transcript in between is gone
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.strictEqual(a.json.freshness.age_seconds, 1799);
  assert.match(a.json.freshness.note, /pass freshness="latest"/);
  const r = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  const out = s.serverReply(r.upstream, rowsResult(pods(42)));
  assert.strictEqual(out.json.value, 42);
  assert.strictEqual(out.json.freshness.status, "refreshed");
});

// 4. Expired handle: an error that says how to recover; no refresh is attempted for a handle the store lost.
check("expired handle", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  s.advance(31 * 60);
  const a = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(a.isError);
  assert.match(a.reply, /not found or expired\. Re-run list_pods to refresh the dataset\./);
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

// 5. Unavailable source: a JSON-RPC error and a refresh that never answers both fall back to the snapshot, labelled.
check("unavailable source", () => {
  const s = session({ refreshTools: new Set([TOOL]), refreshTimeoutMillis: 5000 });
  const h = handleOf(s.fetch(pods(40)));
  const r = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  const out = s.serverReply(r.upstream, { error: { code: -32000, message: "connection refused" } });
  assert.strictEqual(out.json.value, 40, "the retained snapshot answers");
  assert.strictEqual(out.json.freshness.status, "refresh_failed");
  assert.match(out.json.freshness.note, /^Refresh failed \(the server answered with an error: connection refused\); answered from the retained snapshot, not live/);
  // no reply at all: after the timeout the call is answered from the snapshot; the late reply updates the store only
  const r2 = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  s.advance(4);
  assert.deepStrictEqual(expireRefreshes(s.st), []);
  s.advance(2);
  const late = expireRefreshes(s.st).map((l) => JSON.parse(JSON.parse(l).result.content[0].text));
  assert.strictEqual(late.length, 1);
  assert.strictEqual(late[0].freshness.status, "refresh_failed");
  assert.match(late[0].freshness.note, /no reply from list_pods within 5 s/);
  assert.strictEqual(s.serverReply(r2.upstream, rowsResult(pods(41))), null, "a reply after the timeout is not sent twice");
  assert.strictEqual(s.ctx({ op: "query", handle: h, expr: "count" }).json.value, 41, "but the store has it");
  assert.strictEqual(s.st.refreshStats.timedOut, 1);
});

// 6. Failed refresh: a tool error, or a reply that is no longer a table.
check("failed refresh", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  let r = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  let out = s.serverReply(r.upstream, { result: { isError: true, content: [{ type: "text", text: "forbidden" }] } });
  assert.strictEqual(out.json.freshness.status, "refresh_failed");
  assert.match(out.json.freshness.note, /the tool returned an error/);
  r = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  out = s.serverReply(r.upstream, { result: { content: [{ type: "text", text: "service restarting" }] } });
  assert.strictEqual(out.json.freshness.status, "refresh_failed");
  assert.match(out.json.freshness.note, /could not be read as a table/);
  assert.strictEqual(out.json.value, 40);
  assert.strictEqual(s.st.refreshStats.failed, 2);
});

// 7. Historical versions: an older version says so; "latest" never answers from an old version.
check("historical versions", () => {
  const s = session({ freshnessInfo: true });
  const h = handleOf(s.fetch(pods(40)));
  s.advance(60);
  s.fetch(pods(40, (i) => (i < 3 ? 1 : 0)));
  const old = s.ctx({ op: "query", handle: h, expr: "sum(restarts)", version: 1 });
  assert.strictEqual(old.json.value, 0);
  assert.strictEqual(old.json.freshness.status, "historical");
  assert.strictEqual(old.json.freshness.latest_version, 2);
  assert.match(old.json.freshness.note, /^Historical version v1 \(latest retained: v2\)/);
  const cur = s.ctx({ op: "query", handle: h, expr: "sum(restarts)" });
  assert.strictEqual(cur.json.value, 3);
  assert.strictEqual(cur.json.freshness.status, "unverified");
  const d = s.ctx({ op: "diff", handle: h, fromVersion: 1, toVersion: 2 });
  assert.match(d.reply, /^Freshness: unverified, v2 of list_pods/);
});

// 8. Stale snapshot recovery: after a refresh the change is visible with diff, and snapshot returns the new rows.
check("stale snapshot recovery", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  const r = s.ctx({ op: "snapshot", handle: h, freshness: "latest" });
  const out = s.serverReply(r.upstream, rowsResult(pods(40, (i) => (i === 0 ? 9 : 0))));
  assert.match(out.text, /^Freshness: refreshed, v2 of list_pods/);
  assert.match(out.text, /9/);
  const d = s.ctx({ op: "diff", handle: h, fromVersion: 1, toVersion: 2 });
  assert.match(d.reply, /~1 changed/);
  // an unchanged refresh is still "refreshed" (the source was asked), at the same version
  const r2 = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  const out2 = s.serverReply(r2.upstream, rowsResult(pods(40, (i) => (i === 0 ? 9 : 0))));
  assert.strictEqual(out2.json.freshness.status, "refreshed");
  assert.strictEqual(out2.json.freshness.version, 2);
});

// 9. Authorization: only the operator's tools are called again; describe/release never refresh; the default
//    interceptClientLine (no upstream) answers from the snapshot.
check("authorization boundary", () => {
  const s = session({ refreshTools: new Set(["some_other_tool"]) });
  const h = handleOf(s.fetch(pods(40)));
  const a = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(a.reply, "no upstream call for a tool the operator did not name");
  assert.match(a.json.freshness.note, /the proxy may not call list_pods again/);
  assert.strictEqual(a.json.freshness.refreshable, false);
  assert.strictEqual(s.st.refreshStats.requested, 0);
  assert.strictEqual(s.st.refreshStats.notAllowed, 1);
  const s2 = session({ refreshTools: new Set([TOOL]) });
  const h2 = handleOf(s2.fetch(pods(40)));
  assert.ok(s2.ctx({ op: "describe", handle: h2, freshness: "latest" }).reply);
  assert.ok(s2.ctx({ op: "query", handle: h2, expr: "count", freshness: "latest" }, false).reply);
  const line = interceptClientLine(s2.st, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "jdogo_ctx", arguments: { op: "query", handle: h2, expr: "count", freshness: "latest" } } }));
  assert.match(JSON.parse(line).result.content[0].text, /this caller cannot refresh/);
  assert.strictEqual(s2.st.refreshStats.requested, 0);
});

// 10. Session isolation: another session's proxy neither sees the handle nor knows the call.
check("session isolation", () => {
  const a = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(a.fetch(pods(40)));
  const b = session({ refreshTools: new Set([TOOL]) });
  const r = b.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(r.isError);
  assert.strictEqual(b.st.refreshStats.requested, 0);
  assert.strictEqual(b.st.callArgs.size, 0);
});

// 11. max_age: no call while the snapshot is young enough, one when it is older.
check("max_age", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  s.advance(30);
  const young = s.ctx({ op: "query", handle: h, expr: "count", freshness: "max_age", max_age_seconds: 60 });
  assert.ok(young.reply);
  assert.strictEqual(young.json.freshness.status, "unverified");
  assert.match(young.json.freshness.note, /observed within 60 s; not checked again/);
  s.advance(31);
  const old = s.ctx({ op: "query", handle: h, expr: "count", freshness: "max_age", max_age_seconds: 60 });
  assert.ok(old.upstream);
  const bad = s.ctx({ op: "query", handle: h, expr: "count", freshness: "max_age" });
  assert.match(bad.json.freshness.note, /max_age needs max_age_seconds/);
});

// 12. Ordinary server traffic passes through routeServerLine as before while a refresh is waiting.
check("other replies unchanged", () => {
  const s = session({ refreshTools: new Set([TOOL]) });
  const h = handleOf(s.fetch(pods(40)));
  s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  const line = JSON.stringify({ jsonrpc: "2.0", id: 77, result: { content: [{ type: "text", text: "hello" }] } });
  assert.strictEqual(routeServerLine(s.st, line), rewriteServerLine(s.st, line));
});

console.log(`freshness: ${checks} offline scenarios passed`);
