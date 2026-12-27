// 4.4 hardening of refresh (offline): contradictory freshness requests (H1), validation before a refresh (H2),
// refresh metadata on error replies (H3), the metadata-only refresh event log (H4), the read-only gate (S1), a clock
// that goes back, and that nothing changes while refresh is off.
const assert = require("assert");
const { ProxyState, defaultConfig, trackClientLine, routeClientLine, routeServerLine, rewriteServerLine, expireRefreshes } = require("../dist/proxy");
const { refreshVerdict } = require("../dist/freshness");

const TOOL = "list_pods";
const ARGS = { namespace: "secret-ns-42", limit: 50 };
function pods(n, extra = {}) {
  return Array.from({ length: n }, (_, i) => ({ id: `pod-${i}`, status: i % 3 ? "Running" : "Pending", restarts: i % 4, ...extra }));
}
const rowsResult = (rows) => ({ result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });
function tryJson(t) { try { return JSON.parse(t); } catch { return null; } }
const handleOf = (card) => /ctx_[A-Za-z0-9_-]+/.exec(card)[0];

const READ_ONLY = [{ name: TOOL, annotations: { readOnlyHint: true } }];

function session({ policy = 30, list = READ_ONLY, cfg = {} } = {}) {
  let now = 1_800_000_000_000;
  let timer = 1_000;
  const config = defaultConfig({
    lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, freshnessInfo: true,
    refreshTools: new Set([TOOL]),
    refreshPolicy: policy === null ? undefined : new Map([[TOOL, policy * 1000]]),
    refreshTimeoutMillis: 2_000,
    ...cfg,
  });
  if (!cfg.refreshReadOnly) config.refreshReadOnly = new Set(config.refreshTools); // the CLI requires it
  const st = new ProxyState(config, () => now, () => timer);
  const warnings = [];
  st.warn = (s) => warnings.push(s);
  let id = 1;
  const s = {
    st, warnings,
    advance(sec) { now += sec * 1000; },
    setNow(ms) { now = ms; },
    get now() { return now; },
    tick(ms) { timer += ms; },
    listTools(tools) {
      const lid = `tl-${id++}`;
      trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: lid, method: "tools/list" }));
      return JSON.parse(routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: lid, result: { tools: tools.map((t) => ({ inputSchema: { type: "object" }, ...t })) } })));
    },
    fetch(rows, args = ARGS) {
      const myId = id++;
      const line = JSON.stringify({ jsonrpc: "2.0", id: myId, method: "tools/call", params: { name: TOOL, arguments: args } });
      assert.strictEqual(routeClientLine(st, line), null);
      trackClientLine(st, line);
      return JSON.parse(routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: myId, ...rowsResult(rows) }))).result.content[0].text;
    },
    ctx(args) {
      const r = routeClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 900 + id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } }));
      if (r.absorbed) return { absorbed: true };
      if (r.upstream) return { upstream: JSON.parse(r.upstream) };
      const res = JSON.parse(r.reply).result;
      return { text: res.content[0].text, isError: !!res.isError, json: tryJson(res.content[0].text) };
    },
    reply(upstream, payload) {
      const out = routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: upstream.id, ...payload }));
      if (out === null) return null;
      return out.split("\n").map((l) => { const r = JSON.parse(l).result; return { text: r.content[0].text, isError: !!r.isError, json: tryJson(r.content[0].text) }; });
    },
    events(status) { return st.refreshEvents.filter((e) => !status || e.status === status); },
  };
  if (list) s.listTools(list);
  return s;
}

let checks = 0;
function check(name, fn) {
  try { fn(); checks++; } catch (e) { console.error(`FAILED: ${name}`); throw e; }
}

// ---------------------------------------------------------------- H1

check("H1: version + freshness latest is rejected, nothing is sent upstream", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.fetch(pods(20, { restarts: 9 }));
  const r = s.ctx({ op: "query", handle: h, expr: "count", version: 1, freshness: "latest" });
  assert.ok(r.isError);
  assert.ok(r.text.includes("CONFLICTING_FRESHNESS_REQUEST"), r.text);
  assert.ok(r.text.includes('omit "version"'));
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("H1: diff toVersion + freshness max_age is rejected too", () => {
  const s = session({ policy: null });
  const h = handleOf(s.fetch(pods(20)));
  s.fetch(pods(20, { restarts: 9 }));
  const r = s.ctx({ op: "diff", handle: h, fromVersion: 1, toVersion: 2, freshness: "max_age", max_age_seconds: 1 });
  assert.ok(r.isError && r.text.includes("CONFLICTING_FRESHNESS_REQUEST") && r.text.includes("toVersion"), r.text);
});

check("H1: a version alone stays historical and is never refreshed", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.fetch(pods(20, { restarts: 9 }));
  s.advance(120);
  const r = s.ctx({ op: "query", handle: h, expr: "count", version: 1 });
  assert.strictEqual(r.json.freshness.status, "historical");
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

// ---------------------------------------------------------------- H2

check("H2: a malformed query past max age is answered without contacting the source", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(60);
  const r = s.ctx({ op: "query", handle: h, expr: "count wher status" });
  assert.ok(r.isError, "an error, not a refresh");
  assert.ok(/Parse error/.test(r.text) && /No refresh was made/.test(r.text), r.text);
  assert.strictEqual(s.st.refreshStats.requested, 0);
  assert.strictEqual(s.events("invalid_query").length, 1);
  assert.strictEqual(s.st.context.get(h).version, 1, "no new version");
});

check("H2: a missing expr is an input error too", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(60);
  const r = s.ctx({ op: "query", handle: h });
  assert.ok(r.isError && /Missing required parameter/.test(r.text));
  assert.strictEqual(s.st.refreshStats.requested, 0);
});

check("H2: an unknown column still refreshes (the new data may add it), then H3 labels the error", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(60);
  const a = s.ctx({ op: "query", handle: h, expr: "sum(memory_mb)" });
  assert.ok(a.upstream, "refresh sent");
  const [r] = s.reply(a.upstream, rowsResult(pods(20, { restarts: 7 })));
  assert.ok(r.isError);
  assert.ok(r.text.startsWith("Freshness: refreshed, v2 of list_pods"), r.text);
  assert.ok(r.text.includes("trigger policy"));
  assert.ok(r.text.includes("Unknown column 'memory_mb'"));
});

check("H2: the same malformed query within max age is the ordinary error (no refresh was due)", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  const r = s.ctx({ op: "query", handle: h, expr: "avg(restarts" });
  assert.ok(r.isError && !/No refresh was made/.test(r.text));
});

// ---------------------------------------------------------------- H3

check("H3: an error after a failed refresh says the refresh failed and which data was used", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(60);
  const a = s.ctx({ op: "query", handle: h, expr: "sum(memory_mb)" });
  const [r] = s.reply(a.upstream, { error: { code: -32000, message: "backend down" } });
  assert.ok(r.isError);
  assert.ok(r.text.startsWith("Freshness: refresh_failed (the server answered with an error: backend down)"), r.text);
  assert.ok(r.text.includes("v1 of list_pods"));
});

// ---------------------------------------------------------------- H4

check("H4: a successful refresh is one explainable event with versions, change and timing", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  s.tick(84);
  s.reply(a.upstream, rowsResult(pods(20, { restarts: 9 })));
  const [e] = s.events();
  assert.deepStrictEqual(
    { event: e.event, tool: e.tool, trigger: e.trigger, rule: e.rule, status: e.status, previousVersion: e.previousVersion, newVersion: e.newVersion, changed: e.changed, durationMs: e.durationMs, waiters: e.waiters },
    { event: "refresh", tool: TOOL, trigger: "policy", rule: "max_age:30s", status: "success", previousVersion: 1, newVersion: 2, changed: true, durationMs: 84, waiters: 1 },
  );
  assert.ok(e.replyChars > 0);
});

check("H4: an unchanged reply is success with changed false; agent and schema triggers are named", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(31);
  const a = s.ctx({ op: "describe", handle: h });
  s.reply(a.upstream, rowsResult(pods(20)));
  const b = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  s.reply(b.upstream, rowsResult(pods(20)));
  const ev = s.events();
  assert.deepStrictEqual(ev.map((e) => [e.trigger, e.status, e.changed]), [["schema", "success", false], ["agent", "success", false]]);
});

check("H4: joined, rate-limited, timeout and late replies are all logged", () => {
  const s = session({ cfg: { refreshRateLimit: 1 } });
  const h = handleOf(s.fetch(pods(20)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count where restarts > 1" }).absorbed);
  s.tick(2_500);
  const expired = expireRefreshes(s.st);
  assert.strictEqual(expired.length, 2, "both waiters answered from the snapshot");
  assert.strictEqual(s.reply(a.upstream, rowsResult(pods(20, { restarts: 5 }))), null, "late reply is not sent on");
  const r = s.ctx({ op: "query", handle: h, expr: "count" }); // new data is fresh again: no refresh due
  assert.ok(!r.upstream);
  s.advance(31);
  const c = s.ctx({ op: "query", handle: h, expr: "count" }); // within the minute: rate limit of 1 reached
  assert.ok(c.json && c.json.freshness.status === "refresh_failed", JSON.stringify(c));
  assert.deepStrictEqual(s.events().map((e) => e.status), ["joined", "timeout", "late", "rate_limited"]);
  const late = s.events("late")[0];
  assert.strictEqual(late.changed, true);
  assert.strictEqual(late.newVersion, 2);
});

check("H4: counters come from the events and reconcile with the store's versions", () => {
  const { summarizeRefreshEvents } = require("../dist/freshness");
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  for (let i = 0; i < 4; i++) {
    s.advance(31);
    const a = s.ctx({ op: "query", handle: h, expr: "count" });
    s.reply(a.upstream, rowsResult(pods(20, { restarts: i % 2 ? 1 : 2 }))); // changes every time
  }
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  s.reply(a.upstream, rowsResult(pods(20, { restarts: 1 }))); // same as the last: unchanged
  const sum = summarizeRefreshEvents(s.events());
  assert.strictEqual(sum.upstreamCalls, 5);
  assert.strictEqual(sum.newVersions, 4);
  assert.strictEqual(sum.unchanged, 1);
  assert.strictEqual(s.st.context.get(h).version, 1 + sum.newVersions, "store versions = first fetch + new versions from refreshes");
});

check("H4: events hold no argument values, rows or response text", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  s.reply(a.upstream, rowsResult(pods(20, { restarts: 3 })));
  s.advance(31);
  const b = s.ctx({ op: "query", handle: h, expr: "count" });
  s.reply(b.upstream, { error: { code: -1, message: "denied" } });
  const text = JSON.stringify(s.events());
  for (const secret of ["secret-ns-42", "pod-1", "Running", "Pending"]) assert.ok(!text.includes(secret), `event log leaks ${secret}`);
});

check("H4: events go to the usage record when --record is on", () => {
  const s = session();
  const written = [];
  s.st.recorder = { write: (b) => written.push(b) };
  const h = handleOf(s.fetch(pods(20)));
  written.length = 0;
  s.advance(31);
  const a = s.ctx({ op: "query", handle: h, expr: "count" });
  s.reply(a.upstream, rowsResult(pods(20, { restarts: 3 })));
  const rec = written.filter((w) => w.t === "refresh");
  assert.strictEqual(rec.length, 1);
  assert.strictEqual(rec[0].status, "success");
});

// ---------------------------------------------------------------- S1 read-only gate

check("S1: verdicts: the operator's confirmation is always needed; hints can only take permission away", () => {
  assert.strictEqual(refreshVerdict({ readOnlyHint: true }, false), "needs_read_only_confirmation");
  assert.strictEqual(refreshVerdict({ readOnlyHint: true }, true), "allowed");
  assert.strictEqual(refreshVerdict({ readOnlyHint: true, destructiveHint: true }, true), "destructive");
  assert.strictEqual(refreshVerdict({ readOnlyHint: false }, true), "write_capable");
  assert.strictEqual(refreshVerdict({ destructiveHint: true }, true), "destructive");
  assert.strictEqual(refreshVerdict(undefined, false), "needs_read_only_confirmation");
  assert.strictEqual(refreshVerdict({}, true), "allowed");
});

function refusedPolicyRefresh(s, pattern) {
  const h = handleOf(s.fetch(pods(20)));
  s.advance(31);
  const r = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(!r.upstream, "no call to the source");
  assert.strictEqual(r.json.freshness.status, "refresh_failed", "never labelled current");
  assert.ok(pattern.test(r.json.freshness.note), r.json.freshness.note);
  assert.strictEqual(s.events("rejected").length, 1);
  return r;
}

check("S1: a tool declared writing is never refreshed, even when listed and confirmed read-only", () => {
  const s = session({ list: [{ name: TOOL, annotations: { readOnlyHint: false } }], cfg: { refreshReadOnly: new Set([TOOL]) } });
  refusedPolicyRefresh(s, /readOnlyHint false/);
  assert.ok(s.warnings.some((w) => w.includes("never refreshed automatically")));
});

check("S1: a destructive tool is never refreshed", () => {
  const s = session({ list: [{ name: TOOL, annotations: { readOnlyHint: true, destructiveHint: true } }] });
  refusedPolicyRefresh(s, /destructive/);
});

check("S1: a server that declares the tool read-only is not enough: refused until the operator confirms", () => {
  refusedPolicyRefresh(session({ cfg: { refreshReadOnly: new Set() } }), /not confirmed read-only by the operator/);
  const ok = session({ cfg: { refreshReadOnly: new Set([TOOL]) } });
  const h = handleOf(ok.fetch(pods(20)));
  ok.advance(31);
  assert.ok(ok.ctx({ op: "query", handle: h, expr: "count" }).upstream);
});

check("S1: no annotations: refused until the operator confirms read-only", () => {
  refusedPolicyRefresh(session({ list: [{ name: TOOL }], cfg: { refreshReadOnly: new Set() } }), /--refresh-read-only/);
  const ok = session({ list: [{ name: TOOL }], cfg: { refreshReadOnly: new Set([TOOL]) } });
  const h = handleOf(ok.fetch(pods(20)));
  ok.advance(31);
  assert.ok(ok.ctx({ op: "query", handle: h, expr: "count" }).upstream);
});

check("S1: a tool the server has not listed is not refreshed", () => {
  refusedPolicyRefresh(session({ list: null }), /not in the server's current tool list/);
  refusedPolicyRefresh(session({ list: [{ name: "other_tool", annotations: { readOnlyHint: true } }] }), /not in the server's current tool list/);
});

check("S1: the agent's freshness latest obeys the same gate", () => {
  const s = session({ policy: null, list: [{ name: TOOL, annotations: { readOnlyHint: false } }] });
  const h = handleOf(s.fetch(pods(20)));
  const r = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest" });
  assert.ok(!r.upstream);
  assert.ok(/readOnlyHint false/.test(r.json.freshness.note));
});

check("S1: tools/list_changed suspends refresh until the server lists the tools again", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  routeServerLine(s.st, JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
  s.advance(31);
  assert.ok(!s.ctx({ op: "query", handle: h, expr: "count" }).upstream, "suspended");
  s.listTools(READ_ONLY);
  s.advance(1);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count" }).upstream, "allowed again after the new list");
});

check("S1: the client reconnects (new initialize): no refresh until the tool list is checked again, then the kept call is repeated", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  trackClientLine(s.st, JSON.stringify({ jsonrpc: "2.0", id: "init-2", method: "initialize", params: {} }));
  s.advance(31);
  const before = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(!before.upstream, "no refresh before the server's tool list is seen again");
  assert.ok(/not in the server's current tool list/.test(before.json.freshness.note), before.json.freshness.note);
  s.listTools(READ_ONLY);
  const after = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(after.upstream, "the call made before the reconnect is repeated");
  assert.strictEqual(after.upstream.params.name, TOOL);
  assert.deepStrictEqual(after.upstream.params.arguments, ARGS, "with the client's own arguments");
});

check("S1: after a reconnect, a tool list that now declares the tool destructive stops the kept call from being repeated", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  trackClientLine(s.st, JSON.stringify({ jsonrpc: "2.0", id: "init-2", method: "initialize", params: {} }));
  s.listTools([{ name: TOOL, annotations: { readOnlyHint: true, destructiveHint: true } }]);
  s.advance(31);
  const r = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(!r.upstream);
  assert.ok(/destructive/.test(r.json.freshness.note), r.json.freshness.note);
});

// ---------------------------------------------------------------- clock

check("clock moved back: an observation dated in the future counts as too old", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20)));
  s.setNow(s.now - 3_600_000); // the system clock jumps back one hour
  const r = s.ctx({ op: "query", handle: h, expr: "count" });
  assert.ok(r.upstream, "refreshed instead of trusting a future-dated observation for an hour");
});

// ---------------------------------------------------------------- refresh off

check("refresh off: no events, no freshness fields, tools/list as without the feature", () => {
  const cfgOff = defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 });
  const st = new ProxyState(cfgOff, () => 1_800_000_000_000);
  trackClientLine(st, '{"jsonrpc":"2.0","id":"l","method":"tools/list"}');
  const list = JSON.parse(rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: "l", result: { tools: [{ name: TOOL, inputSchema: { type: "object" } }] } })));
  const ctxTool = list.result.tools.find((t) => t.name === "jdogo_ctx");
  assert.ok(ctxTool && !ctxTool.inputSchema.properties.freshness, "no refresh parameters offered");
  const line = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: TOOL, arguments: ARGS } });
  trackClientLine(st, line);
  const card = JSON.parse(rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: 5, ...rowsResult(pods(20)) }))).result.content[0].text;
  const h = handleOf(card);
  assert.ok(!/Snapshot taken|not live/.test(card), "no freshness line on the card");
  const r = JSON.parse(routeClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "jdogo_ctx", arguments: { op: "query", handle: h, expr: "count", freshness: "latest", version: 1 } } })).reply).result;
  assert.ok(!r.isError, "H1 applies only with freshness on; the extra arguments are ignored as before");
  assert.ok(!("freshness" in JSON.parse(r.content[0].text)));
  assert.strictEqual(st.refreshEvents.length, 0);
});

console.log(`refresh-hardening: ${checks} offline checks passed`);
