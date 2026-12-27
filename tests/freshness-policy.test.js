// Experimental D3: the operator's refresh policy (--refresh-policy), offline. A fake server answers the proxy's
// refresh calls and a fake clock moves data time; a separate timer clock times refreshes out.
const assert = require("assert");
const { ProxyState, defaultConfig, trackClientLine, routeClientLine, routeServerLine, expireRefreshes } = require("../dist/proxy");

const TOOL = "list_pods";
function pods(n, restartsOf = () => 0, extra = {}) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i}`, status: i % 3 ? "Running" : "Pending", restarts: restartsOf(i), ...extra }));
}

function session(opts = {}, policy = { [TOOL]: 30 }) {
  let now = 1_700_000_000_000;
  let timer = 5_000;
  const cfg = defaultConfig({
    lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, freshnessInfo: true,
    refreshTools: new Set([TOOL, "list_orders"]),
    refreshPolicy: policy ? new Map(Object.entries(policy).map(([t, s]) => [t, s * 1000])) : undefined,
    ...opts,
  });
  if (cfg.refreshTools && !opts.refreshReadOnly) cfg.refreshReadOnly = new Set(cfg.refreshTools); // the CLI requires it
  const st = new ProxyState(cfg, () => now, () => timer);
  if (!opts.noToolList) listTools(st);
  let id = 1;
  return {
    st,
    advance(sec) { now += sec * 1000; },
    tick(ms) { timer += ms; },
    fetch(rows, args = { namespace: "prod", limit: 1.50 }, tool = TOOL) {
      const myId = id++;
      const line = `{"jsonrpc":"2.0","id":${myId},"method":"tools/call","params":{"name":"${tool}","arguments":${JSON.stringify(args).replace("1.5", "1.50")}}}`;
      assert.strictEqual(routeClientLine(st, line), null);
      trackClientLine(st, line);
      return JSON.parse(routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: myId, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } }))).result.content[0].text;
    },
    ctx(args) {
      const r = routeClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 900 + id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } }));
      if (r.absorbed) return { absorbed: true };
      if (r.upstream) return { upstream: JSON.parse(r.upstream), raw: r.upstream };
      const text = JSON.parse(r.reply).result.content[0].text;
      return { reply: text, json: tryJson(text) };
    },
    serverReply(upstream, payload) {
      const out = routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: upstream.id, ...payload }));
      return out === null ? null : out.split("\n").map((l) => { const o = JSON.parse(l); const t = o.result.content[0].text; return { id: o.id, text: t, json: tryJson(t) }; });
    },
  };
}
function tryJson(t) { try { return JSON.parse(t); } catch { return null; } }
const handleOf = (card) => /ctx_[A-Za-z0-9_-]+/.exec(card)[0];
const rowsResult = (rows) => ({ result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });

/** 4.4: the server lists its tools first (as every MCP session does); the read-only gate needs that list. */
function listTools(st, tools = [{ name: "list_pods", annotations: { readOnlyHint: true } }, { name: "list_orders", annotations: { readOnlyHint: true } }]) {
  trackClientLine(st, '{"jsonrpc":"2.0","id":"tl-1","method":"tools/list"}');
  routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: "tl-1", result: { tools: tools.map((t) => ({ inputSchema: { type: "object" }, ...t })) } }));
}

let checks = 0;
function check(name, fn) { fn(); checks++; }

check("within max age: no refresh, ordinary unverified answer", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.advance(20);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.strictEqual(a.json.freshness.status, "unverified");
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("past max age: the proxy refreshes on its own, with the original arguments", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count where status == \"Pending\"" });
  assert.ok(a.upstream, "policy refresh sent");
  assert.ok(a.raw.includes('"limit":1.50'), "verbatim arguments");
  const [r] = s.serverReply(a.upstream, rowsResult(pods(30, () => 0).map((p, i) => (i < 3 ? { ...p, status: "Pending" } : p))));
  assert.strictEqual(r.json.freshness.status, "refreshed");
  assert.strictEqual(r.json.trigger, "policy");
  assert.strictEqual(s.st.policyStats.policy, 1);
});

check("querying a handle never resets the observation clock", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  for (let i = 0; i < 3; i++) { s.advance(9); assert.ok(s.ctx({ op: "query", handle: h, expr: "count" }).reply); }
  s.advance(4); // 31 s since the source was observed, though the handle was queried 4 s ago
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count" }).upstream, "age counts from the source observation");
});

check("an UNCHANGED source reply counts as an observation; the refresh is counted unchanged", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.advance(40);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  s.serverReply(a.upstream, rowsResult(pods(30)));
  assert.strictEqual(s.st.policyStats.unchanged, 1);
  s.advance(10);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count" }).reply, "fresh again after the unchanged reply");
});

check("explicit historical queries are never refreshed and say they are not current", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.fetch(pods(30, (i) => i));
  s.advance(100);
  const a = s.ctx({ op: "query", handle: h, expr: "count", version: 1 });
  assert.ok(a.reply, "no refresh for an explicit version");
  assert.strictEqual(a.json.freshness.status, "historical");
  assert.match(a.json.freshness.note, /NOT current: the latest retained is v2\. Omit version for current data\./);
  const d = s.ctx({ op: "diff", handle: h, fromVersion: 1, toVersion: 2 });
  assert.ok(d.reply, "diff with toVersion is historical: no refresh");
  assert.strictEqual(s.st.refreshStats.requested, 0);
  assert.strictEqual(s.st.policyStats.historicalAsks, 2);
});

check("describe refreshes too (schema), so a new column is seen", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.advance(31);
  const a = s.ctx({ op: "describe", handle: h });
  assert.ok(a.upstream);
  const [r] = s.serverReply(a.upstream, rowsResult(pods(30, () => 0, { owner_team: "team-1" })));
  assert.match(r.text, /owner_team/);
  assert.strictEqual(s.st.policyStats.schema, 1);
});

check("freshness snapshot from the agent is kept; tools without a rule are not refreshed", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  const o = handleOf(s.fetch(pods(30), { region: "eu" }, "list_orders"));
  s.advance(100);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", freshness: "snapshot" }).reply);
  assert.ok(s.ctx({ op: "query", handle: o, expr: "count" }).reply, "list_orders has no rule");
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("a policy tool missing from refreshTools is never called (authorization boundary)", () => {
  const s = session({ refreshTools: new Set(["list_orders"]) });
  const h = handleOf(s.fetch(pods(30)));
  s.advance(100);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count" }).reply);
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("concurrent asks for the same source share one refresh", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  const b = s.ctx({ op: "slice", handle: h, offset: 0, limit: 2 });
  assert.ok(a.upstream);
  assert.ok(b.absorbed, "second ask waits for the first refresh");
  const out = s.serverReply(a.upstream, rowsResult(pods(31)));
  assert.strictEqual(out.length, 2, "both callers answered");
  assert.ok(out.every((r) => /refreshed/.test(r.text)));
  assert.strictEqual(s.st.refreshStats.requested, 1);
  assert.strictEqual(s.st.policyStats.deduplicated, 1);
});

check("rate limit: beyond N per minute the answer is labelled refresh_failed, never current", () => {
  const s = session({ refreshRateLimit: 2 }, { [TOOL]: 5 });
  const h = handleOf(s.fetch(pods(30)));
  for (let i = 0; i < 2; i++) {
    s.advance(6);
    const a = s.ctx({ op: "query", handle: h, expr: "count" });
    s.serverReply(a.upstream, rowsResult(pods(30 + i + 1)));
  }
  s.advance(6); // a third refresh within the same minute
  const c = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(c.reply);
  assert.strictEqual(c.json.freshness.status, "refresh_failed");
  assert.match(c.json.freshness.note, /rate limit of 2 refreshes per minute/);
  assert.strictEqual(s.st.policyStats.rateLimited, 1);
});

check("failed and timed-out policy refreshes are labelled, and the timer clock decides timeouts", () => {
  const s = session({ refreshTimeoutMillis: 1000 });
  const h = handleOf(s.fetch(pods(30)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  const [r] = s.serverReply(a.upstream, { error: { code: -32000, message: "down" } });
  assert.strictEqual(r.json.freshness.status, "refresh_failed");
  const b = s.ctx({ op: "query", handle: h, expr: "count" });
  s.advance(600); // data clock jumps (within the handle TTL); the refresh must not time out on it
  assert.deepStrictEqual(expireRefreshes(s.st), []);
  s.tick(1001);
  const late = expireRefreshes(s.st);
  assert.strictEqual(late.length, 1);
  assert.match(late[0], /refresh_failed/);
  assert.ok(b.upstream);
});

check("expired handle: an error that names the tool, no refresh", () => {
  const s = session();
  const r = s.ctx({ op: "query", handle: "ctx_missing", expr: "count" });
  assert.ok(r.reply && /not found|expired|Unknown/i.test(r.reply));
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("agent asks still work under the policy and are counted as agent", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(30)));
  const a = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(a.upstream);
  const [r] = s.serverReply(a.upstream, rowsResult(pods(31)));
  assert.strictEqual(r.json.trigger, "agent");
  assert.strictEqual(s.st.policyStats.agent, 1);
});

check("no policy: identical to D2 (no trigger field, no dedupe, no rate limit)", () => {
  const s = session({}, null);
  const h = handleOf(s.fetch(pods(30)));
  s.advance(1000);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.strictEqual(a.json.freshness.status, "unverified");
  const b = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  const c = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(b.upstream && c.upstream, "two separate refreshes, as in D2");
  const [r] = s.serverReply(b.upstream, rowsResult(pods(31)));
  assert.ok(!("trigger" in r.json));
  assert.match(s.ctx({ op: "query", handle: h, expr: "count", version: 1 }).json.freshness.note, /\(latest retained: v2\); not live/);
});

console.log(`freshness-policy: ${checks} offline scenarios passed`);
