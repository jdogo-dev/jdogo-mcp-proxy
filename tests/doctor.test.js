// 4.3: the usage record (--record), `report` and `doctor`.
// - the record holds counts, tool names and outcomes, never payload values; it is private (0600 in a 0700 folder)
// - report adds it up per server and tool, and judges adaptive mode against format-only JDogo
// - doctor checks configs, memory limits, starts a server on request, and gives advice from the record
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { ProxyState, defaultConfig, trackClientLine, rewriteServerLine, interceptClientLine } = require("../dist/proxy");
const { Recorder, readRecord, serverNameFromCommand, verificationOf, RECORD_VERSION } = require("../dist/record");
const { buildReport, summarize, formatReport, parseWhen, runReport } = require("../dist/report");
const { runDoctor, describeEntry, checkConfigServers, checkNode, adviseFromReport, readConfigServers } = require("../dist/doctor");
const { parseArgs } = require("../dist/cli");
const { wrapCommand, runInitCli } = require("../dist/init");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-doctor-"));
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const FAKE = path.join(__dirname, "fake_server.js");
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function orders(n) {
  const regions = ["US", "EU", "APAC"];
  return Array.from({ length: n }, (_, i) => ({ id: `ORD-${i + 1}`, customer: `Secret Customer ${i + 1}`, region: regions[i % 3], amount: (i * 37) % 900 + 10 }));
}
const call = (id, name, args = {}) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const resp = (id, text) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
const lines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ------------------------------------------------------------------ the record

test("record: one line per call, counts only, private file", () => {
  const file = path.join(tmp, "sub", "rec.jsonl");
  const st = new ProxyState(defaultConfig({ minChars: 100 }));
  st.recorder = new Recorder(file, "s1", "shop");
  trackClientLine(st, call(1, "list_orders"));
  rewriteServerLine(st, resp(1, JSON.stringify(orders(60))));
  trackClientLine(st, call(2, "hello"));
  rewriteServerLine(st, resp(2, "Just a sentence."));
  trackClientLine(st, call(3, "broken"));
  rewriteServerLine(st, JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -1, message: "Secret Customer 1 not found" } }));

  const ev = lines(file);
  assert.strictEqual(ev.length, 3);
  const [a, b, c] = ev;
  assert.strictEqual(a.v, RECORD_VERSION);
  assert.strictEqual(a.server, "shop");
  assert.strictEqual(a.session, "s1");
  assert.strictEqual(a.tool, "list_orders");
  assert.strictEqual(a.measured, 1);
  assert.deepStrictEqual(a.routes, { jdogo: 1 });
  assert.ok(a.jsonTokens > a.sentTokens && a.sentTokens > 0, "tokens before and after");
  assert.strictEqual(a.plainTokens, a.sentTokens, "without adaptive mode sent = format-only");
  assert.strictEqual(a.maxRows, 60);
  assert.strictEqual(b.measured, 0);
  assert.strictEqual(b.blocks, 1);
  assert.strictEqual(c.error, true);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("Secret Customer") && !text.includes("ORD-") && !text.includes("not found"), "no payload values in the record");
  if (process.platform !== "win32") {
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, "file 0600");
    assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, "folder 0700");
  }
});

test("record: adaptive handles, jdogo_ctx calls charged to their tool, verification outcomes", () => {
  const file = path.join(tmp, "adaptive.jsonl");
  const st = new ProxyState(defaultConfig({ minChars: 100, lazyThresholdTokens: 1500, deltaSync: true }));
  st.recorder = new Recorder(file, "s2", "shop");
  trackClientLine(st, call(1, "list_orders"));
  const out = JSON.parse(rewriteServerLine(st, resp(1, JSON.stringify(orders(200)))));
  const handle = out.result.content[0]._meta.jdogo.handle;
  assert.ok(handle);
  const reply = interceptClientLine(st, call(2, "jdogo_ctx", { op: "query", handle, expr: "sum(amount) where region = \"EU\"" }));
  assert.ok(reply);
  interceptClientLine(st, call(3, "jdogo_ctx", { op: "slice", handle, offset: 0, limit: 2 }));
  interceptClientLine(st, call(4, "jdogo_ctx", { op: "query", handle: "ctx_0000000000000000", expr: "count" }));
  const [c, q, s, missing] = lines(file);
  assert.deepStrictEqual(c.routes, { lazy_handle: 1 });
  assert.ok(c.sentTokens < c.plainTokens, "the handle is smaller than the table as JDogo");
  assert.strictEqual(q.t, "ctx");
  assert.strictEqual(q.op, "query");
  assert.strictEqual(q.tool, "list_orders");
  assert.strictEqual(q.verified, "passed");
  assert.ok(q.replyTokens > 0 && q.argTokens > 0);
  assert.strictEqual(s.op, "slice");
  assert.strictEqual(s.verified, "none");
  assert.strictEqual(missing.verified, "error");
  assert.strictEqual(missing.tool, undefined);
  assert.ok(!fs.readFileSync(file, "utf8").includes("EU"), "query text is not recorded");
});

test("record: a write failure never breaks the session and is reported once", () => {
  const blocker = path.join(tmp, "a-file");
  fs.writeFileSync(blocker, "x");
  const warnings = [];
  const st = new ProxyState(defaultConfig({ minChars: 100 }));
  st.recorder = new Recorder(path.join(blocker, "rec.jsonl"), "s", "x", undefined, (w) => warnings.push(w));
  for (let i = 1; i <= 3; i++) {
    trackClientLine(st, call(i, "list_orders"));
    const out = rewriteServerLine(st, resp(i, JSON.stringify(orders(60))));
    assert.ok(out.includes('"_meta":{"jdogo":'), "still rewritten");
  }
  assert.strictEqual(warnings.length, 1);
});

test("verificationOf maps every outcome", () => {
  assert.strictEqual(verificationOf('{"verified":"passed"}'), "passed");
  assert.strictEqual(verificationOf('{"verified":"mismatch: compute=1, recount=2"}'), "mismatch");
  assert.strictEqual(verificationOf('{"verified":"incomplete: page=1"}'), "incomplete");
  assert.strictEqual(verificationOf('{"verified":"not checked: group-by"}'), "not_checked");
  assert.strictEqual(verificationOf('{"verified":"skipped"}'), "skipped");
  assert.strictEqual(verificationOf("not json"), "none");
  assert.strictEqual(verificationOf("x", true), "error");
});

test("server names from commands", () => {
  assert.strictEqual(serverNameFromCommand(["npx", "-y", "@modelcontextprotocol/server-sqlite@1.2.0", "--db", "x.db"]), "@modelcontextprotocol/server-sqlite");
  assert.strictEqual(serverNameFromCommand(["uvx", "mcp-server-sqlite", "--db-path", "a.db"]), "mcp-server-sqlite");
  assert.strictEqual(serverNameFromCommand(["node", "/opt/srv/server.js"]), "server");
  assert.strictEqual(serverNameFromCommand(["docker", "run", "-i", "--rm", "mcp/fetch"]), "fetch");
  assert.strictEqual(serverNameFromCommand(["C:\\tools\\my-mcp.exe"]), "my-mcp");
});

// ------------------------------------------------------------------ report

/** A synthetic record: sqlite with adaptive mode that cost more, memory without it and with big tables, git with plain text. */
function syntheticRecord(file) {
  const out = [];
  const ts = (m) => new Date(Date.UTC(2026, 11, 20, 10, m)).toISOString();
  const ev = (m, session, server, body) => out.push(JSON.stringify({ v: 1, ts: ts(m), session, server, ...body }));
  ev(0, "a", "sqlite", { t: "start", proxy: "4.3.0", node: "v20", platform: "linux x64", adaptive: true, lazyThreshold: 4000, deltaSync: true, dryRun: false, mode: "readable", tokenizer: "o200k_base", minChars: 2000 });
  for (let i = 0; i < 30; i++) {
    // each read_query: 5,000 JSON tokens, 2,400 as JDogo, sent as a 300-token handle
    ev(1 + i, "a", "sqlite", { t: "call", tool: "read_query", blocks: 1, chars: 20000, measured: 1, jsonTokens: 5000, sentTokens: 300, plainTokens: 2400, routes: { lazy_handle: 1 }, notExact: 0, maxTokens: 5000, maxRows: 120 });
    // ...then the model asks 3 questions with large answers
    for (let k = 0; k < 3; k++) ev(1 + i, "a", "sqlite", { t: "ctx", op: k === 2 ? "snapshot" : "query", tool: "read_query", verified: k === 2 ? "none" : i === 0 && k === 0 ? "mismatch" : i < 3 ? "incomplete" : "passed", argTokens: 40, replyTokens: 900 });
  }
  ev(40, "a", "sqlite", { t: "end", oversizedFrames: 0, oversizedBlocks: 2, expiredCalls: 0, droppedCalls: 0, cancelledCalls: 0 });
  ev(41, "b", "memory", { t: "start", proxy: "4.3.0", node: "v20", platform: "linux x64", adaptive: false, lazyThreshold: 0, deltaSync: false, dryRun: false, mode: "readable", tokenizer: "o200k_base", minChars: 2000 });
  for (let i = 0; i < 5; i++) ev(42 + i, "b", "memory", { t: "call", tool: "read_graph", blocks: 1, chars: 30000, measured: 1, jsonTokens: 8000, sentTokens: 3400, plainTokens: 3400, routes: { jdogo: 1 }, notExact: 0, maxTokens: 8000, maxRows: 300 });
  ev(47, "b", "memory", { t: "call", tool: "search_nodes", blocks: 1, chars: 3000, measured: 1, jsonTokens: 800, sentTokens: 800, plainTokens: 800, routes: { json: 1 }, notExact: 1, maxTokens: 800, maxRows: 4 });
  for (let i = 0; i < 25; i++) ev(48 + i, "c", "git", { t: "call", tool: "git_log", blocks: 1, chars: 5000, measured: 0, jsonTokens: 0, sentTokens: 0, plainTokens: 0, routes: {}, notExact: 0, maxTokens: 0, maxRows: 0 });
  fs.writeFileSync(file, out.join("\n") + "\nnot json, cut short\n");
}

const recFile = path.join(tmp, "synthetic.jsonl");
syntheticRecord(recFile);
const ENV = { nodeVersion: "v20.20.2", platform: "linux x64", heapLimitBytes: 4096 * 1024 * 1024, totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3, proxyVersion: "4.3.0", now: Date.UTC(2026, 11, 21) };

test("report: per server and tool, adaptive judged against format-only JDogo", () => {
  const r = buildReport(recFile);
  assert.strictEqual(r.badLines, 1);
  assert.strictEqual(r.sessions, 3);
  assert.deepStrictEqual(r.servers.map((s) => s.server), ["git", "memory", "sqlite"]);
  const sqlite = r.servers.find((s) => s.server === "sqlite");
  assert.strictEqual(sqlite.adaptive, "on");
  assert.strictEqual(sqlite.totals.calls, 30);
  assert.strictEqual(sqlite.totals.ctx.calls, 90);
  assert.deepStrictEqual(
    { passed: sqlite.totals.ctx.verified.passed, mismatch: sqlite.totals.ctx.verified.mismatch, incomplete: sqlite.totals.ctx.verified.incomplete },
    { passed: 54, mismatch: 1, incomplete: 5 });
  const a = sqlite.adaptiveEffect;
  // adaptive: 30*300 + 90*(40+900) = 93,600; format-only: 30*2,400 = 72,000 -> +30%
  assert.strictEqual(a.adaptiveTokens, 93600);
  assert.strictEqual(a.plainTokens, 72000);
  assert.strictEqual(a.deltaPct, 30);
  assert.strictEqual(a.verdict, "costs");
  assert.strictEqual(a.calls, 120);
  assert.strictEqual(sqlite.passedThrough.oversizedBlocks, 2);
  const memory = r.servers.find((s) => s.server === "memory");
  assert.strictEqual(memory.adaptive, "off");
  assert.strictEqual(memory.adaptiveEffect, undefined);
  assert.strictEqual(memory.totals.largeTables, 5);
  assert.strictEqual(memory.totals.notExact, 1);
  assert.strictEqual(memory.totals.rewritten, 5);
  assert.strictEqual(memory.totals.savedPct, Math.round(((40800 - 17800) / 40800) * 1000) / 10);
  const text = formatReport(r);
  assert.ok(text.includes("Server sqlite: adaptive on"), text);
  assert.ok(/read_query\s+30\s+30\/30\s+150,000\s+9,000/.test(text), text);
  assert.ok(text.includes("1 mismatch, 5 incomplete"), text);
  assert.ok(text.includes("(+30.0%) over 120 calls: adaptive mode cost more"), text);
});

test("report: filters by time, server and last session", () => {
  assert.deepStrictEqual(buildReport(recFile, { server: "git" }).servers.map((s) => s.server), ["git"]);
  assert.strictEqual(buildReport(recFile, { since: "2026-12-20T10:47:00Z" }).servers.length, 2);
  assert.strictEqual(buildReport(recFile, { until: "2026-12-20T10:00:30Z" }).events, 1);
  assert.strictEqual(buildReport(recFile, { session: "b" }).servers.length, 1);
  assert.strictEqual(buildReport(recFile, { session: "last" }).sessions, 3);
  assert.strictEqual(parseWhen("24h", Date.UTC(2026, 11, 2)), "2026-12-01T00:00:00.000Z");
  assert.strictEqual(parseWhen("2026-12-20"), "2026-12-20T00:00:00.000Z");
  assert.throws(() => parseWhen("yesterday"));
});

test("report CLI: text, --json, missing record", () => {
  let out = "";
  assert.strictEqual(runReport(["--record", recFile, "--json"], (s) => (out += s)), 0);
  assert.strictEqual(JSON.parse(out).servers.length, 3);
  out = "";
  assert.strictEqual(runReport(["--record", path.join(tmp, "nope.jsonl")], (s) => (out += s)), 1);
  assert.ok(out.includes("No recorded traffic"), out);
  let err = "";
  assert.strictEqual(runReport(["--since", "soon"], () => {}, (s) => (err += s)), 1);
  assert.ok(err.includes("not a time"), err);
});

// ------------------------------------------------------------------ doctor

test("doctor: advice from the record", () => {
  const f = adviseFromReport(buildReport(recFile), ENV);
  const msg = (server, re) => f.find((x) => x.server === server && re.test(x.message));
  const off = msg("sqlite", /^Turn adaptive mode off for sqlite: it cost 30\.0% more tokens than format-only JDogo over 120 calls/);
  assert.ok(off && off.level === "warn" && /Remove --adaptive/.test(off.action), JSON.stringify(f, null, 1));
  assert.ok(/3\.0 questions per handle/.test(off.message) === false, "3.0 is not more than 3");
  assert.strictEqual(msg("sqlite", /failed the independent recount/).level, "error");
  assert.ok(msg("sqlite", /covered only part of the data/));
  assert.ok(msg("sqlite", /longer than --max-block-chars/));
  assert.ok(msg("memory", /^Try --adaptive for memory: 5 results/));
  assert.ok(msg("memory", /left as JSON because JDogo would not have read back exactly/));
  assert.ok(msg("git", /changed nothing on git over 25 calls/));
});

test("doctor: adaptive that saves, and too little data", () => {
  const ev = [{ v: 1, ts: "2026-12-20T00:00:00Z", session: "x", server: "files", t: "start", adaptive: true, proxy: "4.3.0" }];
  for (let i = 0; i < 25; i++) ev.push({ v: 1, ts: "2026-12-20T00:01:00Z", session: "x", server: "files", t: "call", tool: "dump", measured: 1, jsonTokens: 9000, sentTokens: 200, plainTokens: 4000, routes: { lazy_handle: 1 }, maxTokens: 9000, maxRows: 500 });
  ev.push({ v: 1, ts: "2026-12-20T00:02:00Z", session: "x", server: "files", t: "ctx", op: "query", tool: "dump", verified: "passed", argTokens: 30, replyTokens: 80 });
  const r = summarize(ev, { record: "x", files: ["x"], badLines: 0, filter: {} });
  assert.strictEqual(r.servers[0].adaptiveEffect.verdict, "saves");
  assert.ok(adviseFromReport(r, ENV).some((x) => x.level === "ok" && /^Keep adaptive mode on for files/.test(x.message)));
  const small = summarize(ev.slice(0, 5), { record: "x", files: ["x"], badLines: 0, filter: {} });
  assert.strictEqual(small.servers[0].adaptiveEffect.verdict, "too_little_data");
  assert.ok(adviseFromReport(small, ENV).some((x) => /Too little adaptive traffic on files/.test(x.message)));
});

test("doctor: node, config entries, versions, lens memory, duplicate record names", () => {
  assert.strictEqual(checkNode({ ...ENV, nodeVersion: "v16.20.0" }).level, "error");
  assert.strictEqual(checkNode({ ...ENV, nodeVersion: "v18.20.0" }).level, "warn");
  assert.strictEqual(checkNode(ENV).level, "ok");
  const e = describeEntry("db", "f", "npx", ["-y", "@jdogo/mcp-proxy@^4.2.0", "--adaptive", "--record", "--name", "db", "--", "uvx", "mcp-server-sqlite"]);
  assert.deepStrictEqual([e.wrapped, e.pkgSpec, e.proxyArgs, e.command], [true, "@jdogo/mcp-proxy@^4.2.0", ["--adaptive", "--record", "--name", "db"], ["uvx", "mcp-server-sqlite"]]);
  const servers = [
    describeEntry("old", "f", "npx", ["-y", "@jdogo/mcp-proxy@^3.2.0", "--", "x"]),
    describeEntry("bare", "f", "npx", ["-y", "@jdogo/mcp-proxy", "--record", "--", "npx", "same-server"]),
    describeEntry("bare2", "f", "npx", ["-y", "@jdogo/mcp-proxy@^4.3.0", "--record", "--", "npx", "same-server"]),
    describeEntry("files", "f", "npx", ["-y", "@jdogo/mcp-proxy@^4.3.0", "lens", "--root", "/d", "--max-memory-mb", "4000"]),
    describeEntry("plain", "f", "uvx", ["mcp-server-git"]),
    describeEntry("ctx", "f", "npx", ["-y", "@jdogo/mcp-proxy@^4.3.0", "--session-id", "s", "--", "x"]),
  ];
  assert.strictEqual(servers[3].lens, true);
  const f = checkConfigServers(servers, ENV);
  const has = (server, re, level) => f.some((x) => x.server === server && re.test(x.message) && (!level || x.level === level));
  assert.ok(has("old", /older major/, "warn"));
  assert.ok(has("bare", /without a version/, "warn"));
  assert.ok(has("files", /heap limit here is 4,096 MB/, "warn"));
  assert.ok(has("plain", /does not run through the proxy/, "info"));
  assert.ok(has("ctx", /--session-id without --context-dir/, "warn"));
  assert.ok(f.some((x) => x.area === "record" && /bare, bare2 are all recorded as "same-server"/.test(x.message)));
  const ok = checkConfigServers([describeEntry("files", "f", "npx", ["-y", "@jdogo/mcp-proxy@^4.3.0", "lens", "--root", "/d"])], ENV);
  assert.strictEqual(ok[0].level, "ok");
});

test("doctor: reads JSON and Codex configs; env values never printed", async () => {
  const json = path.join(tmp, "claude.json");
  fs.writeFileSync(json, JSON.stringify({ mcpServers: {
    fake: { command: "npx", args: ["-y", "@jdogo/mcp-proxy@^4.3.0", "--", process.execPath, FAKE], env: { API_TOKEN: "s3cr3t-value" } },
    remote: { url: "https://example.invalid/mcp" },
  } }));
  const toml = path.join(tmp, "config.toml");
  fs.writeFileSync(toml, `[mcp_servers.git]\ncommand = "uvx"\nargs = ["mcp-server-git"]\n`);
  assert.strictEqual(readConfigServers(json).length, 1);
  assert.deepStrictEqual(readConfigServers(toml).map((s) => [s.name, s.wrapped]), [["git", false]]);
  let out = "";
  const code = await runDoctor(["--file", json, "--file", toml, "--record", recFile, "--start", "--timeout", "15", "--json"], (s) => (out += s), () => {}, ENV);
  assert.ok(!out.includes("s3cr3t-value"), "env values never printed");
  const d = JSON.parse(out);
  assert.deepStrictEqual(d.servers.find((s) => s.name === "fake").envNames, ["API_TOKEN"]);
  const start = d.findings.filter((x) => x.area === "start");
  assert.ok(start.some((x) => x.server === "fake" && x.level === "ok" && /started in/.test(x.message)), JSON.stringify(start));
  assert.ok(start.some((x) => x.server === "git"), "every stdio server is started");
  assert.strictEqual(code, 1, "the mismatch in the record is an error");
  assert.strictEqual(d.errors, d.findings.filter((x) => x.level === "error").length);
});

test("doctor: a server that does not start; text output; no record", async () => {
  let out = "";
  const code = await runDoctor(["--file", path.join(tmp, "config.toml"), "--record", path.join(tmp, "none.jsonl"), "--start", "--timeout", "5", "--", process.execPath, "-e", "process.exit(4)"], (s) => (out += s), () => {}, ENV);
  assert.strictEqual(code, 1);
  assert.ok(/ERROR  .* did not start: exited \(code 4\) before it answered/.test(out), out);
  assert.ok(out.includes("No usage record at"), out);
  assert.ok(out.includes("=== JDogo MCP Proxy doctor ==="), out);
});

// ------------------------------------------------------------------ options, init and the CLI

test("proxy options: --record with and without a path, --name", () => {
  const def = path.join(os.homedir(), ".jdogo", "mcp-proxy-record.jsonl");
  const saved = process.env.JDOGO_PROXY_RECORD;
  delete process.env.JDOGO_PROXY_RECORD;
  try {
    assert.strictEqual(parseArgs(["--record", "--", "x"]).record, def);
    assert.strictEqual(parseArgs(["--record", "--adaptive", "--", "x"]).record, def);
    assert.strictEqual(parseArgs(["--record", "/r.jsonl", "--", "x"]).record, "/r.jsonl");
    assert.strictEqual(parseArgs(["--record=/q.jsonl", "--", "x"]).record, "/q.jsonl");
    assert.strictEqual(parseArgs(["--name", "db", "--", "x"]).name, "db");
    assert.strictEqual(parseArgs(["--", "x"]).record, undefined);
    assert.strictEqual(parseArgs(["--name", "a b", "--", "x"], () => {}), null);
    process.env.JDOGO_PROXY_RECORD = "/env.jsonl";
    assert.strictEqual(parseArgs(["--record", "--", "x"]).record, "/env.jsonl");
  } finally {
    if (saved === undefined) delete process.env.JDOGO_PROXY_RECORD; else process.env.JDOGO_PROXY_RECORD = saved;
  }
});

test("init --record adds --record and --name per server", () => {
  const w = wrapCommand("uvx", ["mcp-server-sqlite"], { adaptive: true, report: false, pkgSpec: "@jdogo/mcp-proxy@^4.3.0", record: "/r.jsonl" }, "my db");
  assert.deepStrictEqual(w.args, ["-y", "@jdogo/mcp-proxy@^4.3.0", "--adaptive", "--record", "/r.jsonl", "--name", "my_db", "--", "uvx", "mcp-server-sqlite"]);
  const file = path.join(tmp, "cursor.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { sqlite: { command: "uvx", args: ["mcp-server-sqlite"] } } }));
  assert.strictEqual(runInitCli("init", ["--file", file, "--record", "/r.jsonl"], () => {}, () => {}), 0);
  const args = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.sqlite.args;
  assert.ok(args.join(" ").includes("--record /r.jsonl --name sqlite --"), args.join(" "));
  const toml = path.join(tmp, "codex.toml");
  fs.writeFileSync(toml, `[mcp_servers.git]\ncommand = "uvx"\nargs = ["mcp-server-git"]\n`);
  assert.strictEqual(runInitCli("init", ["--file", toml, "--record", "/r.jsonl", "--no-adaptive"], () => {}, () => {}), 0);
  assert.ok(fs.readFileSync(toml, "utf8").includes('"--record", "/r.jsonl", "--name", "git", "--"'));
  let err = "";
  assert.strictEqual(runInitCli("unwrap", ["--file", toml, "--record"], () => {}, (s) => (err += s)), 1);
});

test("CLI: a recorded session, then report and doctor on it", () => {
  const file = path.join(tmp, "cli.jsonl");
  const input = [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rows", arguments: {} } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "note", arguments: {} } },
  ].map((m) => JSON.stringify(m) + "\n").join("");
  const r = spawnSync(process.execPath, [CLI, "--record", file, "--name", "fake", "--min-chars", "400", "--", process.execPath, FAKE], { input, timeout: 30000 });
  assert.strictEqual(r.status, 3, r.stderr.toString());
  const ev = lines(file);
  assert.deepStrictEqual(ev.map((e) => e.t), ["start", "call", "call", "end"]);
  assert.strictEqual(ev[0].adaptive, false);
  assert.ok(!JSON.stringify(ev[0]).includes(FAKE), "the start line holds no command line or paths");
  assert.strictEqual(ev[1].tool, "rows");
  assert.ok(!fs.readFileSync(file, "utf8").includes("User_"), "no payload values");
  const rep = spawnSync(process.execPath, [CLI, "report", "--record", file], { timeout: 30000 });
  assert.strictEqual(rep.status, 0, rep.stderr.toString());
  assert.ok(/Server fake: adaptive off, 1 session/.test(rep.stdout.toString()), rep.stdout.toString());
  const doc = spawnSync(process.execPath, [CLI, "doctor", "--file", path.join(tmp, "config.toml"), "--record", file, "--json"], { timeout: 30000 });
  assert.strictEqual(doc.status, 0, doc.stdout.toString() + doc.stderr.toString());
  assert.ok(JSON.parse(doc.stdout.toString()).findings.some((x) => x.server === "fake" && /1 result rewritten, every rewrite exact/.test(x.message)));
  const help = spawnSync(process.execPath, [CLI, "doctor", "--help"]).stdout.toString();
  assert.ok(help.includes("--start"));
  assert.ok(spawnSync(process.execPath, [CLI, "--help"]).stderr.toString().includes("--record [path]"));
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (e) {
      console.error(`FAIL - ${name}`);
      throw e;
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`doctor/report: ${tests.length} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });

// ---- 4.3.2: --version prints the proxy and jdogo versions, and only as the first argument
{
  const { spawnSync } = require("child_process");
  const cli = require("path").join(__dirname, "..", "dist", "cli.js");
  const pkg = require("../package.json");
  const jd = require("jdogo/package.json").version;
  for (const flag of ["--version", "-v", "version"]) {
    const r = spawnSync(process.execPath, [cli, flag], { encoding: "utf8", timeout: 10000 });
    assert.strictEqual(r.status, 0, flag);
    assert.strictEqual(r.stdout, `@jdogo/mcp-proxy ${pkg.version} (jdogo ${jd})\n`, flag);
  }
  // after "--" it belongs to the wrapped server: the proxy runs it and does not answer itself
  const w = spawnSync(process.execPath, [cli, "--", process.execPath, "--version"], { encoding: "utf8", timeout: 10000, input: "" });
  assert.strictEqual(w.stdout.trim(), process.version);
}
console.log("✓ doctor 4.3.2: --version names the proxy and the jdogo it loads");

// ---- 4.4: a Codex server that is not required gets a warning (Codex may list no tools on a cold start)
{
  const os = require("os"), fs = require("fs"), path = require("path");
  const { readConfigServers, checkConfigServers, currentEnv } = require("../dist/doctor");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "doc-req-")), "config.toml");
  fs.writeFileSync(f, '[mcp_servers.files]\ncommand = "npx"\nargs = ["-y", "@jdogo/mcp-proxy@^4.3.1", "lens", "--root", "/d"]\n\n' +
    '[mcp_servers.ok]\ncommand = "npx"\nargs = ["-y", "@jdogo/mcp-proxy@^4.3.1", "--", "node", "s.js"]\nrequired = true\n');
  const found = checkConfigServers(readConfigServers(f), currentEnv()).filter((x) => /not required/.test(x.message));
  assert.deepStrictEqual(found.map((x) => [x.server, x.level]), [["files", "warn"]]);
  assert.match(found[0].action, /required = true/);
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
}
console.log("✓ doctor 4.4: Codex servers without required = true are flagged");
