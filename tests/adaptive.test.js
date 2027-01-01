// Tests for JDogo 4.0 RC Adaptive AI Context Runtime in @jdogo/mcp-proxy:
// - Phase 1 & 4: Opaque high-entropy handles (ctx_<16-hex>), immutable version snapshots,
//   disk persistence & session isolation, all 7 virtual deterministic tools
//   (jdogo_describe, jdogo_query, jdogo_slice, jdogo_lookup, jdogo_snapshot, jdogo_diff, jdogo_release).
// - Phase 2: Cross-turn Delta Sync (UNCHANGED + typed +added/~changed/-removed patches) + Insights telemetry.
// - Phase 9: MCP outputSchema protection & tools/list pagination safety.
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  ProxyState,
  defaultConfig,
  trackClientLine,
  interceptClientLine,
  rewriteServerLine,
  VIRTUAL_TOOL_NAMES,
} = require("../dist/proxy");
const { ContextStore, compactFieldTypes, detectIdField, normalizeQueryExpr } = require("../dist/context");
const { parseArgs, report, insightsSummary } = require("../dist/cli");
const { countTokens } = require("../dist/tokens");

function makeOrders(count, mutate) {
  const regions = ["US", "EU", "APAC", "LATAM"];
  const statuses = ["paid", "pending", "refunded"];
  const rows = [];
  for (let i = 1; i <= count; i++) {
    rows.push({
      id: `ORD-${String(i).padStart(4, "0")}`,
      customer: `Customer ${i}`,
      region: regions[i % regions.length],
      status: statuses[i % statuses.length],
      amount: (i * 17) % 500 + 10,
      items: (i % 5) + 1,
    });
  }
  return mutate ? mutate(rows) : rows;
}

function callMsg(id, name, args = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

function respMsg(id, text) {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
}

// 1. CLI parsing for --adaptive, --context-dir, and 4.0 RC flags
{
  const p = parseArgs(["--adaptive", "--report", "--context-dir", "/tmp/jdogo-ctx", "--price-per-m", "5", "--", "node", "srv.js"]);
  assert.ok(p, "parseArgs should accept --adaptive");
  assert.strictEqual(p.config.lazyThresholdTokens, 4000);
  assert.strictEqual(p.config.deltaSync, true);
  assert.strictEqual(p.config.contextDir, "/tmp/jdogo-ctx");
  assert.strictEqual(p.config.pricePerMillionTokens, 5);
  assert.strictEqual(p.report, true);
}

// 2. initialize + tools/list pagination + outputSchema tracking
{
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 1500, deltaSync: true, minChars: 100 }));
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
  const initOut = JSON.parse(rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } })));
  assert.ok(initOut.result.instructions.includes("jdogo_ctx"));
  assert.ok(initOut.result.instructions.includes("Delta Sync"));

  // Page 1 (has nextCursor): must NOT inject virtual tools yet, but MUST record outputSchema tools
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
  const page1 = JSON.parse(rewriteServerLine(st, JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: {
      tools: [
        { name: "strict_orders", description: "Strict schema", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
      ],
      nextCursor: "page2",
    },
  })));
  assert.strictEqual(page1.result.tools.length, 1, "paginated tools/list page 1 should not inject virtual tools");
  assert.ok(st.schemaProtectedTools.has("strict_orders"), "outputSchema tool must be recorded as schema-protected");

  // Page 2 (final page, no nextCursor): MUST inject the single unified jdogo_ctx tool (<330 tokens)
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: "page2" } }));
  const page2 = JSON.parse(rewriteServerLine(st, JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    result: { tools: [{ name: "list_orders", description: "List orders", inputSchema: { type: "object" } }] },
  })));
  const names = new Set(page2.result.tools.map((t) => t.name));
  assert.ok(names.has("jdogo_ctx"), "tools/list final page should inject unified jdogo_ctx tool");
  assert.strictEqual(page2.result.tools.length, 2, "only 1 virtual tool schema should be added to keep overhead minimal");
  const vtTokens = countTokens(JSON.stringify(page2.result.tools[1]));
  // 295 tokens through 4.5.0; the MCP tool annotations (readOnlyHint etc.) add 27, read once with the tool list
  assert.ok(vtTokens < 330, `unified jdogo_ctx schema should be <330 tokens, got ${vtTokens}`);
  assert.ok(page2.result.tools[1].description.includes("count distinct(col)"), "jdogo_ctx should document count distinct(col)");

  // Calling schema-protected tool must NEVER produce a lazy_handle
  const bigOrders = JSON.stringify(makeOrders(200));
  trackClientLine(st, callMsg(4, "strict_orders", {}));
  const strictOut = JSON.parse(rewriteServerLine(st, respMsg(4, bigOrders)));
  assert.notStrictEqual(strictOut.result.content[0]._meta?.jdogo?.route, "lazy_handle");
  assert.strictEqual(st.routes.schemaProtectedPassthrough, 1);
}

// 3. Opaque handles + all 7 virtual tools + versioned history + Delta Sync + Insights
{
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 1500, lazyMinRows: 20, deltaSync: true, minChars: 100 }));
  const orders = makeOrders(200);
  const rawJson = JSON.stringify(orders);
  const rawTokens = countTokens(rawJson);

  trackClientLine(st, callMsg(10, "list_orders", { page: 1 }));
  const out = JSON.parse(rewriteServerLine(st, respMsg(10, rawJson)));
  const block = out.result.content[0];
  const handle = block._meta.jdogo.handle;
  assert.match(handle, /^ctx_[a-f0-9]{16}$/, `handle must be opaque high-entropy hex, got ${handle}`);
  assert.strictEqual(block._meta.jdogo.route, "lazy_handle");
  const pctSaved = ((rawTokens - countTokens(block.text)) / rawTokens) * 100;
  assert.ok(pctSaved > 90, `expected >90% saved, got ${pctSaved.toFixed(1)}%`);

  // 3a. Unified jdogo_ctx(op="describe")
  const desc = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(101, "jdogo_ctx", { op: "describe", handle }))).result.content[0].text);
  assert.strictEqual(desc.protocol, "jcp/1.0");
  assert.strictEqual(desc.version, 1);
  assert.strictEqual(desc.recordCount, 200);
  assert.strictEqual(desc.idField, "id");

  // 3b. Unified jdogo_ctx(op="query") + legacy jdogo_query backwards compatibility
  const expectedPaidSum = orders.filter((o) => o.status === "paid").reduce((a, b) => a + b.amount, 0);
  const qPayload = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(11, "jdogo_ctx", {
    op: "query",
    handle,
    expr: 'sum(amount) where status = "paid"',
  }))).result.content[0].text);
  assert.strictEqual(qPayload.value, expectedPaidSum);
  // this call was paged (page=1): the sum is right for the page, but never an unqualified "passed" (4.1.2)
  assert.strictEqual(qPayload.verified, "incomplete: computed over a paged subset (page=1)");
  assert.strictEqual(qPayload.complete, false);

  // 3c. jdogo_slice + jdogo_lookup
  const sReply = JSON.parse(interceptClientLine(st, callMsg(13, "jdogo_slice", { handle, offset: 10, limit: 3, fields: ["id", "amount"] })));
  assert.ok(sReply.result.content[0].text.includes("ORD-0011"));
  const lReply = JSON.parse(interceptClientLine(st, callMsg(14, "jdogo_lookup", { handle, field: "id", value: "ORD-0042" })));
  assert.ok(lReply.result.content[0].text.includes("showing 1 of 1 match(es)"));

  // 4. Delta Sync: UNCHANGED then PATCH (v1 -> v2)
  trackClientLine(st, callMsg(16, "list_orders", { page: 1 }));
  const unchangedOut = JSON.parse(rewriteServerLine(st, respMsg(16, rawJson)));
  assert.strictEqual(unchangedOut.result.content[0]._meta.jdogo.route, "delta_unchanged");

  const mutated = makeOrders(200, (rows) => {
    const next = rows.filter((r) => r.id !== "ORD-0005");
    next[0] = { ...next[0], status: "paid", amount: 999 };
    next[1] = { ...next[1], amount: 888 };
    next.push({ id: "ORD-0201", customer: "Customer 201", region: "US", status: "paid", amount: 777, items: 2 });
    return next;
  });
  trackClientLine(st, callMsg(17, "list_orders", { page: 1 }));
  const patchOut = JSON.parse(rewriteServerLine(st, respMsg(17, JSON.stringify(mutated))));
  assert.strictEqual(patchOut.result.content[0]._meta.jdogo.route, "delta_patch");
  assert.ok(patchOut.result.content[0].text.includes("+1 added, ~2 changed, -1 removed"));

  // 4a. Immutable versioned query: v1 still returns original paid sum, v2 returns updated paid sum!
  const qV1 = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(18, "jdogo_query", {
    handle, version: 1, expr: 'sum(amount) where status = "paid"',
  }))).result.content[0].text);
  assert.strictEqual(qV1.version, 1);
  assert.strictEqual(qV1.value, expectedPaidSum);

  const qV2 = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(19, "jdogo_query", {
    handle, expr: 'sum(amount) where status = "paid"',
  }))).result.content[0].text);
  assert.strictEqual(qV2.version, 2);
  assert.notStrictEqual(qV2.value, expectedPaidSum);

  // 4b. jdogo_diff replay (v1 -> v2)
  const diffReply = JSON.parse(interceptClientLine(st, callMsg(20, "jdogo_diff", { handle, fromVersion: 1, toVersion: 2 })));
  assert.ok(!diffReply.result.isError);
  assert.ok(diffReply.result.content[0].text.includes("+1 added, ~2 changed, -1 removed"));

  // 4c. jdogo_snapshot recovery
  const snapReply = JSON.parse(interceptClientLine(st, callMsg(21, "jdogo_snapshot", { handle, version: 2, format: "json", maxRows: 5 })));
  assert.ok(!snapReply.result.isError);
  assert.ok(snapReply.result.content[0].text.includes("5 of 200 rows"));

  // 4d. jdogo_release frees handle
  const relReply = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(22, "jdogo_release", { handle }))).result.content[0].text);
  assert.strictEqual(relReply.released, true);
  const afterRel = JSON.parse(interceptClientLine(st, callMsg(23, "jdogo_describe", { handle })));
  assert.strictEqual(afterRel.result.isError, true);

  // 5. Insights telemetry
  const rep = report(st);
  assert.ok(rep.includes("Adaptive routes:"));
  const summary = insightsSummary(st);
  assert.strictEqual(summary.routes.lazy_handle, 1);
  assert.strictEqual(summary.routes.delta_unchanged, 1);
  assert.strictEqual(summary.routes.delta_patch, 1);
  assert.ok(summary.totals.savedPct > 95);
}

// 6. Disk persistence + session isolation
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-ctx-test-"));
  try {
    const rows = makeOrders(30);
    const raw = JSON.stringify(rows);
    const storeA = new ContextStore({ sessionId: "sess_alpha", persistDir: tmpDir });
    const { entry } = storeA.put("list_orders", "k1", rows, rows, undefined, raw, countTokens(raw));

    // Same sessionId after restart loads persisted handle
    const storeARestart = new ContextStore({ sessionId: "sess_alpha", persistDir: tmpDir });
    const reloaded = storeARestart.get(entry.handle);
    assert.ok(reloaded, "same session should reload persisted handle after restart");
    assert.strictEqual(reloaded.rows.length, 30);

    // Different sessionId MUST NOT access storeA's persisted handle
    const storeB = new ContextStore({ sessionId: "sess_beta", persistDir: tmpDir });
    assert.strictEqual(storeB.get(entry.handle), undefined, "cross-session handle access must be denied");

    // Release cleans up disk file
    assert.strictEqual(storeARestart.release(entry.handle), true);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, `${entry.handle}.json`)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 7. Round-2 ablation fixes: sku over name, flexible query word orders, count distinct, and group-by ties
{
  // 7a. sku preferred over name even when both are unique
  const catalog = [
    { name: "Alpha", sku: "SKU-001", region: "US", amount: 100 },
    { name: "Beta", sku: "SKU-002", region: "EU", amount: 100 },
    { name: "Gamma", sku: "SKU-003", region: "APAC", amount: 50 },
  ];
  assert.strictEqual(detectIdField(catalog), "sku", "sku must be preferred over name");

  // 7b. Flexible query normalization + group-by tie returns valid tied result instead of error
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 }));
  const raw = JSON.stringify(catalog);
  const { entry } = st.context.put("list_catalog", "k", catalog, catalog, undefined, raw, countTokens(raw));
  const handle = entry.handle;

  // count(distinct region) -> 3
  const cd1 = JSON.parse(interceptClientLine(st, callMsg(71, "jdogo_ctx", { op: "query", handle, expr: "count(distinct region)" })));
  assert.ok(!cd1.result.isError, cd1.result.content[0].text);
  assert.strictEqual(JSON.parse(cd1.result.content[0].text).value, 3);

  // count_distinct(region) -> 3
  const cd2 = JSON.parse(interceptClientLine(st, callMsg(72, "jdogo_ctx", { op: "query", handle, expr: "count_distinct(region)" })));
  assert.ok(!cd2.result.isError, cd2.result.content[0].text);
  assert.strictEqual(JSON.parse(cd2.result.content[0].text).value, 3);

  // Alternate word order + single quotes + tie between US (100) and EU (100) -> returns tied result, NOT error!
  const tieRes = JSON.parse(interceptClientLine(st, callMsg(73, "jdogo_ctx", {
    op: "query",
    handle,
    expr: "sum(amount) where region != 'NONE' group by region",
  })));
  assert.ok(!tieRes.result.isError, `group-by tie should not error: ${tieRes.result.content[0].text}`);
  const tiePayload = JSON.parse(tieRes.result.content[0].text);
  assert.strictEqual(tiePayload.tied, true);
  assert.strictEqual(tiePayload.verified, "not checked: group-by-tie");
  assert.deepStrictEqual(tiePayload.value.sort(), ["EU", "US"]);
  assert.strictEqual(tiePayload.groups.find((g) => g.group === "US").score, 100);
  assert.strictEqual(tiePayload.groups.find((g) => g.group === "EU").score, 100);

  // 7c. Regression test for sec_top_failed_ip: top 5 with 3 strict leaders (107, 104, 94) + 82 tied at count 1
  const secRows = [];
  for (let i = 0; i < 107; i++) secRows.push({ ip: "198.51.100.23", action: "login", result: "failure" });
  for (let i = 0; i < 104; i++) secRows.push({ ip: "203.0.113.77", action: "login", result: "failure" });
  for (let i = 0; i < 94; i++) secRows.push({ ip: "192.0.2.144", action: "login", result: "failure" });
  for (let i = 1; i <= 82; i++) secRows.push({ ip: `10.0.0.${i}`, action: "login", result: "failure" });
  secRows.push({ ip: "10.9.9.9", action: "login", result: "success" }); // filtered out
  const secRaw = JSON.stringify(secRows);
  const { entry: secEntry } = st.context.put("list_logs", "ksec", secRows, secRows, undefined, secRaw, countTokens(secRaw));
  const secRes = JSON.parse(interceptClientLine(st, callMsg(74, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'top 5 group by ip with count where action = "login" and result = "failure"',
  })));
  assert.ok(!secRes.result.isError, secRes.result.content[0].text);
  const secPayload = JSON.parse(secRes.result.content[0].text);
  assert.strictEqual(secPayload.tied, true);
  assert.strictEqual(secPayload.tied_at_position, 5);
  assert.strictEqual(secPayload.cutoff_score, 1);
  assert.strictEqual(secPayload.tied_at_cutoff_count, 82);
  assert.strictEqual(secPayload.verified, "not checked: group-by-tie");
  // Strict top 3 leaders MUST be preserved in exact descending order!
  assert.deepStrictEqual(secPayload.leaders, [
    { group: "198.51.100.23", score: 107 },
    { group: "203.0.113.77", score: 104 },
    { group: "192.0.2.144", score: 94 },
  ]);
  assert.strictEqual(secPayload.groups.length, 10); // 3 leaders + the 2 places left + 5 more of the 82 tied (round 22: not all of them)
  assert.strictEqual(secPayload.truncated, true);
  assert.match(secPayload.tie_hint, /82 groups tie at 1, 7 named; the 3 ahead of the tie are all listed/);
  assert.strictEqual(secPayload.value[0], "198.51.100.23");
  assert.strictEqual(secPayload.value[1], "203.0.113.77");
  assert.strictEqual(secPayload.value[2], "192.0.2.144");

  // 7d. Same top-5 query with count() parentheses -> identical tie resolution
  const secParen = JSON.parse(interceptClientLine(st, callMsg(75, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'top 5 group by ip with count() where action = "login" and result = "failure"',
  })));
  assert.ok(!secParen.result.isError, secParen.result.content[0].text);
  assert.deepStrictEqual(JSON.parse(secParen.result.content[0].text).leaders, secPayload.leaders);

  // 7e. Omitted aggregate ("group by ip where ...") -> defaults to count
  const noAggRes = JSON.parse(interceptClientLine(st, callMsg(76, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'group by ip where action = "login" and result = "failure"',
  })));
  assert.ok(!noAggRes.result.isError, noAggRes.result.content[0].text);
  assert.strictEqual(JSON.parse(noAggRes.result.content[0].text).value, "198.51.100.23");

  // 7f. "count() by ip where ..." (missing 'group' before 'by')
  const byOnlyRes = JSON.parse(interceptClientLine(st, callMsg(77, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'count() by ip where action = "login" and result = "failure"',
  })));
  assert.ok(!byOnlyRes.result.isError, byOnlyRes.result.content[0].text);
  assert.strictEqual(JSON.parse(byOnlyRes.result.content[0].text).value, "198.51.100.23");

  // 7g. avg over dirty "N/A" values -> skips non-numeric strings cleanly and reports skipped_non_numeric (scoped to where clause!)
  const sensorRows = [
    { id: 1, zone: "A", temp: 20 },
    { id: 2, zone: "A", temp: "N/A" },
    { id: 3, zone: "A", temp: null },
    { id: 4, zone: "A", temp: 30 },
    { id: 5, zone: "B", temp: "N/A" },
    { id: 6, zone: "B", temp: "ERR" },
  ];
  const { entry: sensorEntry } = st.context.put("sensors", "ksens", sensorRows, sensorRows, undefined, JSON.stringify(sensorRows), 60);
  const avgRes = JSON.parse(interceptClientLine(st, callMsg(78, "jdogo_ctx", {
    op: "query",
    handle: sensorEntry.handle,
    expr: 'avg(temp) where zone = "A"',
  })));
  assert.ok(!avgRes.result.isError, avgRes.result.content[0].text);
  const avgPayload = JSON.parse(avgRes.result.content[0].text);
  assert.strictEqual(avgPayload.value, 25);
  assert.strictEqual(avgPayload.skipped_non_numeric, 1, "skipped_non_numeric must count only filtered zone=A rows (1), not zone=B rows (3)");

  // 7h. Gemini Hydrogen form 1: "group by <col> where <cond> with count" (where before with)
  const whereBeforeWithRes = JSON.parse(interceptClientLine(st, callMsg(79, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'group by result where action = "login" with count',
  })));
  assert.ok(!whereBeforeWithRes.result.isError, whereBeforeWithRes.result.content[0].text);
  assert.strictEqual(JSON.parse(whereBeforeWithRes.result.content[0].text).value, "failure");

  // 7i. Gemini Hydrogen form 2: multi-column "group by action, result with count()"
  const multiColRes = JSON.parse(interceptClientLine(st, callMsg(80, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: "group by action, result with count()",
  })));
  assert.ok(!multiColRes.result.isError, multiColRes.result.content[0].text);
  const multiPayload = JSON.parse(multiColRes.result.content[0].text);
  // since 4.5: the one-column answer shape over the group values, checked like any group by
  assert.deepStrictEqual(multiPayload.group_columns, ["action", "result"]);
  assert.strictEqual(multiPayload.total_groups, 2);
  assert.deepStrictEqual(multiPayload.value, { action: "login", result: "failure" });
  assert.deepStrictEqual(multiPayload.groups[0].group, { action: "login", result: "failure" });
  assert.strictEqual(multiPayload.groups[0].value, 387); // 107 + 104 + 94 + 82
  assert.deepStrictEqual(multiPayload.groups[1].group, { action: "login", result: "success" });
  assert.strictEqual(multiPayload.groups[1].value, 1);
  assert.strictEqual(multiPayload.verified, "passed");

  // Missing 'with' in 'top 2 group by region sum(amount)'
  assert.strictEqual(
    normalizeQueryExpr("top 2 group by region sum(amount)"),
    "top 2 group by region with sum(amount)",
  );

  // 8. Round-3 Haiku UX fixes:
  // 8a. Paged-call warning when limit/offset was passed to upstream tool
  const pagedSt = new ProxyState(defaultConfig({ lazyThresholdTokens: 1500, lazyMinRows: 20, deltaSync: true, minChars: 100 }));
  const pagedJson = JSON.stringify(makeOrders(200));
  trackClientLine(pagedSt, callMsg(81, "list_orders", { limit: 200, offset: 0 }));
  const pagedOut = JSON.parse(rewriteServerLine(pagedSt, respMsg(81, pagedJson)));
  assert.ok(
    pagedOut.result.content[0].text.includes("upstream call used limit=200, offset=0"),
    "paged handle must warn that upstream call used limit/offset",
  );
  // Querying a paged handle must repeat partial: true + paging_args in the query result!
  const pagedHandle = pagedOut.result.content[0]._meta.jdogo.handle;
  const pagedQuery = JSON.parse(JSON.parse(interceptClientLine(pagedSt, callMsg(810, "jdogo_ctx", {
    op: "query", handle: pagedHandle, expr: "count",
  }))).result.content[0].text);
  assert.strictEqual(pagedQuery.partial, true);
  assert.strictEqual(pagedQuery.paging_args, "limit=200, offset=0");
  assert.ok(pagedQuery.partial_warning.includes("limit=200, offset=0"));

  trackClientLine(pagedSt, callMsg(82, "list_orders", {}));
  const fullOut = JSON.parse(rewriteServerLine(pagedSt, respMsg(82, pagedJson)));
  assert.ok(
    !fullOut.result.content[0].text.includes("holds only that page"),
    "unpaged handle must not include page warning",
  );
  const fullHandle = fullOut.result.content[0]._meta.jdogo.handle;
  const fullQuery = JSON.parse(JSON.parse(interceptClientLine(pagedSt, callMsg(820, "jdogo_ctx", {
    op: "query", handle: fullHandle, expr: "count",
  }))).result.content[0].text);
  assert.strictEqual(fullQuery.partial, undefined, "unpaged handle query must not set partial");

  // 8b. 0-match distinct-values hint when where literal doesn't exist in low-cardinality column
  const typoRes = JSON.parse(interceptClientLine(st, callMsg(83, "jdogo_ctx", {
    op: "query",
    handle: secEntry.handle,
    expr: 'count where result = "failed"',
  })));
  assert.ok(!typoRes.result.isError);
  const typoPayload = JSON.parse(typoRes.result.content[0].text);
  assert.strictEqual(typoPayload.value, 0);
  assert.deepStrictEqual(typoPayload.hint, {
    result: { queried: "failed", available_values: ["failure", "success"] },
  });

  // 8c. Do NOT inject jdogo_ctx into tools/list when lazy handles are off (lazyThresholdTokens=0, deltaSync=true)
  const noLazySt = new ProxyState(defaultConfig({ lazyThresholdTokens: 0, deltaSync: true }));
  trackClientLine(noLazySt, JSON.stringify({ jsonrpc: "2.0", id: 84, method: "tools/list", params: {} }));
  const noLazyList = JSON.parse(rewriteServerLine(noLazySt, JSON.stringify({
    jsonrpc: "2.0",
    id: 84,
    result: { tools: [{ name: "list_orders", description: "List orders", inputSchema: { type: "object" } }] },
  })));
  assert.strictEqual(noLazyList.result.tools.length, 1, "jdogo_ctx must not be injected when lazy handles are off");
}

// 9. Group-by results list the leading groups with exact values and a real check
{
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 }));
  const orders = makeOrders(120);
  const raw = JSON.stringify(orders);
  const { entry } = st.context.put("list_orders", "k", orders, orders, undefined, raw, countTokens(raw));
  const q = (id, expr) => {
    const res = JSON.parse(interceptClientLine(st, callMsg(id, "jdogo_ctx", { op: "query", handle: entry.handle, expr })));
    assert.ok(!res.result.isError, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  const expected = (where) => {
    const sums = new Map();
    for (const o of orders) if (where(o)) sums.set(o.region, (sums.get(o.region) || 0) + o.amount);
    return [...sums.entries()].sort((a, b) => b[1] - a[1]);
  };

  // 9a. Winner plus every group's exact sum, best first, verified by the independent recount
  const want = expected((o) => o.status === "paid");
  const top = q(91, 'group by region with sum(amount) where status = "paid"');
  assert.strictEqual(top.value, want[0][0]);
  assert.deepStrictEqual(top.groups.map((g) => [g.group, g.value]), want);
  assert.strictEqual(top.total_groups, want.length);
  assert.strictEqual(top.verified, "passed");

  // 9b. bottom and top N keep their own order; rank lists all groups
  const bottom = q(92, "bottom group by region with sum(amount)");
  assert.strictEqual(bottom.verified, "passed");
  assert.ok(bottom.groups.every((g, i, a) => i === 0 || a[i - 1].value <= g.value), "bottom must list smallest first");
  assert.strictEqual(bottom.value, bottom.groups[0].group);
  const top2 = q(93, "top 2 group by region with sum(amount)");
  assert.deepStrictEqual(top2.value, top2.groups.slice(0, 2).map((g) => g.group));
  assert.strictEqual(top2.verified, "passed");
  const rank = q(94, "rank group by status with avg(amount)");
  assert.strictEqual(rank.groups.length, 3);
  assert.deepStrictEqual(rank.value, rank.groups.map((g) => g.group));

  // 9c. Small table with many groups: all recounted, 10 listed
  const small = q(95, "group by id with sum(amount)");
  assert.strictEqual(small.groups.length, 10);
  assert.strictEqual(small.total_groups, 120);
  assert.strictEqual(small.verified, "passed");

  // 9d. 800 groups of 800 rows: one pass splits the rows by group, so every group is recounted (4.3)
  const bigRows = makeOrders(800, (rows) => rows.map((r, i) => ({ ...r, amount: i + 1 })));
  const bigRaw = JSON.stringify(bigRows);
  const big = st.context.put("list_orders", "k2", bigRows, bigRows, undefined, bigRaw, countTokens(bigRaw)).entry;
  const many = JSON.parse(JSON.parse(interceptClientLine(st, callMsg(97, "jdogo_ctx", { op: "query", handle: big.handle, expr: "group by id with sum(amount)" }))).result.content[0].text);
  assert.strictEqual(many.groups.length, 10);
  assert.strictEqual(many.total_groups, 800);
  assert.strictEqual(many.verified, "passed");
  assert.strictEqual(many.value, "ORD-0800");
  assert.strictEqual(many.value, many.groups[0].group);

  // 9e. Plain aggregates are unchanged (no groups field)
  const plain = q(96, 'sum(amount) where status = "paid"');
  assert.strictEqual(plain.groups, undefined);
  assert.strictEqual(plain.verified, "passed");
}

// 10. The handle's schema line reads every row: real servers return nullable columns and sparse keys
{
  const rows = [
    { id: "A", paid_at: null, total: 5, tags: null },
    { id: "B", paid_at: "2026-11-02", total: 7, note: "x", tags: null },
    { id: "C", paid_at: "2026-11-03", total: "n/a", tags: null },
  ];
  assert.strictEqual(compactFieldTypes(rows), "id:str,paid_at:str?,total:num|str,tags:null,note:str?");
  assert.strictEqual(compactFieldTypes([{ a: 1 }, { a: 2 }]), "a:num");
  assert.strictEqual(compactFieldTypes([]), "");
}

console.log("✓ JDogo 4.0 RC: opaque handles, unified jdogo_ctx + 7 ops, versioned snapshots, disk persistence, session isolation, MCP outputSchema & pagination guards, and round-2 query/tie/sku fixes all passed");
