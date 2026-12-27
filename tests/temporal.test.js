// Experimental D4 (--temporal): snapshot selectors by observation time and checkpoint label, offline, on top of the
// D3 refresh policy. A fake clock moves data time one minute per "turn"; the fake server answers policy refreshes.
const assert = require("assert");
const { ProxyState, defaultConfig, trackClientLine, routeClientLine, routeServerLine } = require("../dist/proxy");
const { VIRTUAL_TOOLS_TEMPORAL, VIRTUAL_TOOLS_REFRESH } = require("../dist/context");

const TOOL = "list_pods";
const T0 = Date.parse("2026-12-28T10:00:00Z");
const at = (min, sec = 0) => new Date(T0 + min * 60_000 + sec * 1000).toISOString();
function pods(n, k) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i}`, status: i < k ? "Pending" : "Running", restarts: k }));
}

function session(opts = {}) {
  let now = T0;
  const cfg = defaultConfig({
    lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, freshnessInfo: true,
    refreshTools: new Set([TOOL]), refreshPolicy: new Map([[TOOL, 30_000]]), temporal: true, ...opts,
  });
  const st = new ProxyState(cfg, () => now, () => 0);
  let id = 1;
  const s = {
    st,
    toMinute(m) { now = T0 + m * 60_000; },
    fetch(rows) {
      const myId = id++;
      const line = `{"jsonrpc":"2.0","id":${myId},"method":"tools/call","params":{"name":"${TOOL}","arguments":{"ns":"prod"}}}`;
      assert.strictEqual(routeClientLine(st, line), null);
      trackClientLine(st, line);
      return JSON.parse(routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: myId, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } }))).result.content[0].text;
    },
    ctx(args) {
      const r = routeClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 900 + id++, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } }));
      if (r.upstream) return { upstream: JSON.parse(r.upstream) };
      const o = JSON.parse(r.reply).result;
      const text = o.content[0].text;
      return { reply: text, isError: !!o.isError, json: tryJson(text) };
    },
    /** One "turn": the clock moves to minute m and the policy refreshes the handle with `rows` before answering. */
    turn(h, m, rows, args = { op: "query", handle: h, expr: "count" }) {
      s.toMinute(m);
      const a = s.ctx(args);
      assert.ok(a.upstream, `policy refresh at minute ${m}`);
      const out = routeServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: a.upstream.id, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } }));
      const text = JSON.parse(out.split("\n")[0]).result.content[0].text;
      return { reply: text, json: tryJson(text) };
    },
  };
  return s;
}
function tryJson(t) { try { return JSON.parse(t); } catch { return null; } }
const handleOf = (card) => /ctx_[A-Za-z0-9_-]+/.exec(card)[0];
const pending = 'count where status == "Pending"';

/** v1 observed 10:00 (1 pending), v2 10:01 (2), v3 10:02 (3), v3 confirmed again 10:03 (unchanged). */
function timeline() {
  const s = session();
  const h = handleOf(s.fetch(pods(20, 1)));
  s.turn(h, 1, pods(20, 2));
  s.turn(h, 2, pods(20, 3));
  s.turn(h, 3, pods(20, 3));
  s.toMinute(4);
  return { s, h };
}

let checks = 0;
function check(name, fn) { fn(); checks++; }

check("exact observation: as_of a time the source was observed answers from that snapshot, never refreshed", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(1) } });
  assert.ok(!a.isError, a.reply);
  assert.strictEqual(a.json.value, 2);
  assert.strictEqual(a.json.temporal.class, "exact");
  assert.strictEqual(a.json.temporal.resolved, "v2");
  assert.strictEqual(a.json.freshness.status, "historical");
  assert.ok(/NOT current/.test(a.json.freshness.note));
  assert.strictEqual(s.st.policyStats.historicalAsks, 1, "past max age, but a historical ask is not refreshed");
});

check("an UNCHANGED reply is an observation too", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(3) } });
  assert.strictEqual(a.json.value, 3);
  assert.strictEqual(a.json.temporal.resolved, "v3");
});

check("an unobserved moment is unknown: NOT_OBSERVED_AT with the nearest observations and no data", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(1, 30) } });
  assert.ok(a.isError);
  assert.ok(a.reply.startsWith("NOT_OBSERVED_AT"), a.reply);
  assert.ok(a.reply.includes("v2 at 2026-12-28T10:01:00Z (before)") && a.reply.includes("v3 at 2026-12-28T10:02:00Z (after)"), a.reply);
  assert.ok(!/"value"/.test(a.reply));
});

check("last_before answers from the last observation and says the moment itself was not observed", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(1, 30), match: "last_before" } });
  assert.strictEqual(a.json.value, 2);
  assert.strictEqual(a.json.temporal.class, "last_observed_before");
  assert.strictEqual(a.json.temporal.observed_at, "2026-12-28T10:01:00Z");
  assert.ok(/was not observed/.test(a.json.temporal.warning));
});

check("an identical re-read at the same instant is one observation, not two", () => {
  const { s, h } = timeline();
  s.toMinute(3);
  s.fetch(pods(20, 3)); // the client calls the source again in the minute the policy already refreshed it
  const hist = s.ctx({ op: "history", handle: h }).reply;
  assert.ok(/v3: observed 10:02, 10:03 \(current\)/.test(hist), hist);
});

check("tolerance_seconds widens an exact match, within bounds", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(1, 20), tolerance_seconds: 30 } });
  assert.strictEqual(a.json.temporal.resolved, "v2");
});

check("before the first observation, in the future, or without a time zone: refused", () => {
  const { s, h } = timeline();
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(-1) } }).reply.startsWith("BEFORE_FIRST_OBSERVATION"));
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(9) } }).reply.startsWith("IN_THE_FUTURE"));
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: "2026-12-28T10:01:00" } }).reply.startsWith("BAD_TIME"));
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(1), label: "x" } }).reply.startsWith("BAD_SELECTOR"));
});

check("evicted versions: their observations are still known, their data is not (NOT_RETAINED, never a neighbour)", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20, 1)));
  for (let m = 1; m <= 9; m++) s.turn(h, m, pods(20, m + 1)); // v1..v10; the store keeps v3..v10
  s.toMinute(10);
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(0) } });
  assert.ok(a.reply.startsWith("NOT_RETAINED"), a.reply);
  const lb = s.ctx({ op: "query", handle: h, expr: pending, at: { as_of: at(1, 30), match: "last_before" } });
  assert.ok(lb.reply.startsWith("NOT_RETAINED"), "the last observation before was v2: evicted, not replaced by v3");
  const hist = s.ctx({ op: "history", handle: h }).reply;
  assert.ok(/v1: observed 10:00 \(evicted: no data\)/.test(hist), hist);
  assert.ok(/v10: observed 10:09 \(current\)/.test(hist), hist);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { version: 1 } }).reply.startsWith("NOT_RETAINED"));
});

check("checkpoints: label a snapshot, address it later, move it; unknown and evicted labels are refused", () => {
  const { s, h } = timeline();
  const c = s.ctx({ op: "checkpoint", handle: h, label: "deploy-start", at: { as_of: at(1) } });
  assert.ok(!c.isError && /Checkpoint "deploy-start" = v2/.test(c.reply), c.reply);
  const a = s.ctx({ op: "query", handle: h, expr: pending, at: { label: "deploy-start" } });
  assert.strictEqual(a.json.value, 2);
  const moved = s.ctx({ op: "checkpoint", handle: h, label: "deploy-start" });
  assert.ok(/= v3 .*moved from v2/.test(moved.reply), moved.reply);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { label: "nope" } }).reply.startsWith("UNKNOWN_LABEL"));
  assert.ok(s.ctx({ op: "checkpoint", handle: h, label: "bad label!" }).reply.startsWith("BAD_LABEL"));
  assert.ok(/label=deploy-start \(current\)/.test(s.ctx({ op: "history", handle: h }).reply));
});

check("a label survives later versions and resolves to NOT_RETAINED once its version is evicted", () => {
  const s = session();
  const h = handleOf(s.fetch(pods(20, 1)));
  s.ctx({ op: "checkpoint", handle: h, label: "start" });
  for (let m = 1; m <= 9; m++) s.turn(h, m, pods(20, m + 1));
  s.toMinute(10);
  assert.ok(s.ctx({ op: "query", handle: h, expr: "count", at: { label: "start" } }).reply.startsWith("NOT_RETAINED"));
});

check("diff from a past time to now: the 'to' side is current, so the policy refreshes it first", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "diff", handle: h, from: { as_of: at(1) } });
  assert.ok(a.upstream, "to = current data under the policy");
  const out = routeServerLine(s.st, JSON.stringify({ jsonrpc: "2.0", id: a.upstream.id, result: { content: [{ type: "text", text: JSON.stringify(pods(20, 5)) }] } }));
  const text = JSON.parse(out).result.content[0].text;
  assert.ok(/^Freshness: refreshed/.test(text) && /v2->v4/.test(text), text);
  assert.ok(text.includes('"temporal"') && text.includes('"from"'), "resolution carried through the refresh");
});

check("diff between two past moments is historical: no refresh, exact versions", () => {
  const { s, h } = timeline();
  const a = s.ctx({ op: "diff", handle: h, from: { as_of: at(0) }, to: { as_of: at(2) } });
  assert.ok(a.reply && !a.isError, a.reply);
  assert.ok(/v1->v3/.test(a.reply), a.reply);
  assert.ok(s.ctx({ op: "diff", handle: h, at: { as_of: at(1) } }).reply.startsWith("BAD_SELECTOR"));
  assert.ok(s.ctx({ op: "diff", handle: h, from: { as_of: at(1, 30) } }).reply.startsWith("from: NOT_OBSERVED_AT"));
});

check("conflicting freshness requests are refused before anything runs", () => {
  const { s, h } = timeline();
  for (const extra of [{ at: { as_of: at(1) } }, { version: 2 }]) {
    const a = s.ctx({ op: "query", handle: h, expr: "count", freshness: "latest", ...extra });
    assert.ok(a.isError && a.reply.startsWith("CONFLICTING_FRESHNESS_REQUEST"), a.reply);
  }
  const d = s.ctx({ op: "diff", handle: h, fromVersion: 1, toVersion: 2, freshness: "max_age", max_age_seconds: 1 });
  assert.ok(d.reply.startsWith("CONFLICTING_FRESHNESS_REQUEST"));
  assert.strictEqual(s.st.refreshStats.requested, 3, "only the timeline's own refreshes");
});

check("session isolation: another proxy session cannot address this handle or its labels", () => {
  const { h } = timeline();
  const other = session();
  const a = other.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(1) } });
  assert.ok(a.isError && /not found or expired/.test(a.reply), a.reply);
  assert.ok(other.ctx({ op: "history", handle: h }).isError);
});

check("the temporal schema is offered only with the flag", () => {
  const ops = VIRTUAL_TOOLS_TEMPORAL[0].inputSchema.properties.op.enum;
  assert.ok(ops.includes("history") && ops.includes("checkpoint"));
  assert.ok(!VIRTUAL_TOOLS_REFRESH[0].inputSchema.properties.op.enum.includes("history"));
  assert.ok(VIRTUAL_TOOLS_TEMPORAL[0].inputSchema.properties.at);
});

check("without --temporal the build behaves as D3: at is not interpreted, history is not an op", () => {
  const s = session({ temporal: false });
  const h = handleOf(s.fetch(pods(20, 1)));
  const hist = s.ctx({ op: "history", handle: h });
  assert.ok(hist.isError && !/History of/.test(hist.reply));
  assert.strictEqual(s.st.temporalStats.resolved, 0);
});

check("counters: resolved selectors, answered temporal ops, refusals", () => {
  const { s, h } = timeline();
  s.ctx({ op: "history", handle: h });
  s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(1) } });
  s.ctx({ op: "query", handle: h, expr: "count", at: { as_of: at(1, 30) } });
  assert.deepStrictEqual(s.st.temporalStats, { resolved: 1, answered: 1, refused: 1 });
});

console.log(`temporal: ${checks} offline scenarios passed`);
