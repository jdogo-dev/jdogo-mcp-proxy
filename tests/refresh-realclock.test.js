// 4.4: refresh through the real proxy process on the real clock (no --clock-file): expiry boundaries, concurrent
// refreshes, an upstream timeout and its late reply, the rate limit, and a restart with --context-dir. Takes ~10 s.
// (A clock that jumps back is covered with an injected clock in refresh-hardening.test.js.)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
// A test whose proxy exits early would leave its promises pending and end with code 0: count that as a failure.
let finished = false;
process.on("exit", (code) => { if (!finished && code === 0) { console.error("test did not finish (did the proxy exit?)"); process.exitCode = 1; } });

// pods: call n has n pods in CrashLoop. SLOW_CALL=k makes call k answer after SLOW_MS. Logs every request.
const serverSrc = `
const rl = require("readline").createInterface({ input: process.stdin });
let calls = 0;
const slow = Number(process.env.SLOW_CALL || 0), slowMs = Number(process.env.SLOW_MS || 0);
rl.on("line", (line) => {
  const m = JSON.parse(line);
  process.stderr.write("REQ " + line + "\\n");
  if (m.id === undefined) return;
  let result = { content: [] };
  let delay = 0;
  if (m.method === "tools/list") result = { tools: [{ name: "pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
  if (m.method === "tools/call" && m.params.name === "pods") {
    calls++;
    if (calls === slow) delay = slowMs;
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: "p" + i, phase: i < calls ? "CrashLoop" : "Running" }));
    result = { content: [{ type: "text", text: JSON.stringify(rows) }] };
  }
  setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"), delay);
});`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-realclock-"));

function start(extra, env = {}) {
  const insights = path.join(dir, `insights-${Math.random().toString(36).slice(2)}.json`);
  const p = spawn(process.execPath, [
    path.join(__dirname, "..", "dist", "cli.js"), "--adaptive", "--lazy-threshold", "10", "--lazy-min-rows", "1",
    "--min-chars", "10", "--refresh-tools", "pods", "--refresh-read-only", "pods", "--refresh-policy", "pods=max_age:1", "--insights-json", insights,
    ...extra, "--", process.execPath, "-e", serverSrc,
  ], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let out = "", err = "";
  const pending = new Map();
  const stray = [];
  p.stdout.on("data", (b) => {
    out += b;
    let i;
    while ((i = out.indexOf("\n")) >= 0) {
      const m = JSON.parse(out.slice(0, i));
      out = out.slice(i + 1);
      const w = pending.get(String(m.id));
      if (w) { pending.delete(String(m.id)); w(m); } else stray.push(m);
    }
  });
  p.stderr.on("data", (b) => { err += b; });
  let n = 0;
  const send = (m) => new Promise((res) => { pending.set(String(m.id), res); p.stdin.write(JSON.stringify(m) + "\n"); });
  const api = {
    stray,
    get err() { return err; },
    list: () => send({ jsonrpc: "2.0", id: `l${n++}`, method: "tools/list" }),
    fetch: async () => (await send({ jsonrpc: "2.0", id: `f${n++}`, method: "tools/call", params: { name: "pods", arguments: { ns: "prod" } } })).result.content[0].text,
    ask: async (args) => JSON.parse((await send({ jsonrpc: "2.0", id: `q${n++}`, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } })).result.content[0].text),
    async close() {
      p.stdin.end();
      await new Promise((r) => p.on("close", r));
      return {
        podCalls: err.split("\n").filter((l) => l.startsWith("REQ ") && l.includes('"name":"pods"')).length,
        insights: JSON.parse(fs.readFileSync(insights, "utf8")),
      };
    },
  };
  return api;
}
const q = (h) => ({ op: "query", handle: h, expr: 'count where phase = "CrashLoop"' });

(async () => {
  // A. boundaries and B. concurrent refreshes
  {
    const s = start([]);
    await s.list();
    const h = /ctx_[\w-]+/.exec(await s.fetch())[0];
    const a = await s.ask(q(h));
    assert.strictEqual(a.freshness.status, "unverified", "inside max age: no refresh");
    assert.strictEqual(a.value, 1);
    await sleep(1300);
    const b = await s.ask(q(h));
    assert.strictEqual(b.freshness.status, "refreshed", "past max age on the wall clock: refreshed");
    assert.strictEqual(b.value, 2);
    const c = await s.ask(q(h));
    assert.strictEqual(c.freshness.status, "unverified", "just refreshed: no second call");
    await sleep(1300);
    const [d, e] = await Promise.all([s.ask(q(h)), s.ask({ op: "describe", handle: h })]);
    assert.strictEqual(d.freshness.status, "refreshed");
    assert.strictEqual(d.value, 3);
    const r = await s.close();
    assert.strictEqual(r.podCalls, 3, "the two concurrent asks shared one refresh");
    const ev = r.insights.freshness.events;
    assert.strictEqual(ev.upstreamCalls, 2);
    assert.strictEqual(ev.byStatus.joined, 1);
    assert.ok(ev.latency.n === 2 && ev.latency.maxMs < 1000, JSON.stringify(ev.latency));
    assert.deepStrictEqual(r.insights.freshness.readOnlyGate, { pods: "allowed" });
    assert.strictEqual(s.stray.length, 0);
  }

  // C. upstream timeout, then the late reply updates the store without reaching the client
  {
    const s = start(["--refresh-timeout-seconds", "1"], { SLOW_CALL: "2", SLOW_MS: "2500" });
    await s.list();
    const h = /ctx_[\w-]+/.exec(await s.fetch())[0];
    await sleep(1200);
    const t0 = Date.now();
    const a = await s.ask(q(h));
    const took = Date.now() - t0;
    assert.strictEqual(a.freshness.status, "refresh_failed");
    assert.match(a.freshness.note, /no reply from pods within 1 s/);
    assert.strictEqual(a.value, 1, "answered from the retained snapshot");
    assert.ok(took >= 900 && took < 2400, `answered at the timeout, not at the slow reply (${took} ms)`);
    await sleep(2000); // the slow reply arrives
    const b = await s.ask(q(h));
    assert.strictEqual(b.value, 2, "the late reply updated the store");
    assert.strictEqual(b.freshness.status, "unverified", "and counts as a fresh observation");
    const r = await s.close();
    assert.strictEqual(s.stray.length, 0, "the late reply was not sent to the client");
    assert.strictEqual(r.insights.freshness.events.byStatus.timeout, 1);
    assert.strictEqual(r.insights.freshness.events.byStatus.late, 1);
    assert.strictEqual(r.insights.freshness.events.newVersions, 1);
  }

  // D. rate limit on the real clock
  {
    const s = start(["--refresh-rate-limit", "1"]);
    await s.list();
    const h = /ctx_[\w-]+/.exec(await s.fetch())[0];
    await sleep(1200);
    assert.strictEqual((await s.ask(q(h))).freshness.status, "refreshed");
    await sleep(1200);
    const b = await s.ask(q(h));
    assert.strictEqual(b.freshness.status, "refresh_failed");
    assert.match(b.freshness.note, /rate limit of 1 refreshes per minute/);
    const r = await s.close();
    assert.strictEqual(r.podCalls, 2);
    assert.strictEqual(r.insights.freshness.events.byStatus.rate_limited, 1);
  }

  // E. restart with --context-dir: the handle comes back, but the proxy does not replay a call it did not see
  {
    const ctxDir = path.join(dir, "ctx");
    const args = ["--context-dir", ctxDir, "--session-id", "realclock-1"];
    const s1 = start(args);
    await s1.list();
    const h = /ctx_[\w-]+/.exec(await s1.fetch())[0];
    await s1.close();
    const s2 = start(args);
    await s2.list();
    await sleep(1200);
    const a = await s2.ask(q(h));
    assert.strictEqual(a.value, 1, "the handle was reloaded from disk");
    assert.strictEqual(a.freshness.status, "refresh_failed", "stale data is never labelled current");
    assert.match(a.freshness.note, /original call is not known in this session/);
    await s2.fetch(); // the client calls the tool again: the proxy knows the call now
    await sleep(1200);
    const b = await s2.ask(q(h));
    assert.strictEqual(b.freshness.status, "refreshed");
    const r = await s2.close();
    assert.strictEqual(r.insights.freshness.events.byStatus.rejected, 1);
  }

  // F. isolation: two clients, each with its own proxy and its own server (its own credentials), share handles
  // through the same --context-dir and --session-id. Neither replays the other's call, and refreshes are never
  // shared across processes: each refresh goes to the server of the client that asked.
  {
    const ctxDir = path.join(dir, "ctx-shared");
    const args = ["--context-dir", ctxDir, "--session-id", "shared-1"];
    const a = start(args), b = start(args);
    await a.list();
    await b.list();
    const h = /ctx_[\w-]+/.exec(await a.fetch())[0];
    await sleep(1200);
    const fromB = await b.ask(q(h));
    assert.strictEqual(fromB.freshness.status, "refresh_failed", "B cannot repeat A's call");
    assert.match(fromB.freshness.note, /original call is not known in this session/);
    await b.fetch(); // B makes the same call on its own server
    await sleep(1200);
    const [ra, rb] = await Promise.all([a.ask(q(h)), b.ask(q(h))]);
    assert.strictEqual(ra.freshness.status, "refreshed");
    assert.strictEqual(rb.freshness.status, "refreshed");
    const [ca, cb] = await Promise.all([a.close(), b.close()]);
    assert.strictEqual(ca.podCalls, 2, "A's server saw only A's fetch and A's refresh");
    assert.strictEqual(cb.podCalls, 2, "B's server saw only B's fetch and B's refresh");
    assert.strictEqual(ca.insights.freshness.events.byStatus.joined ?? 0, 0);
    assert.strictEqual(cb.insights.freshness.events.byStatus.joined ?? 0, 0);
  }

  fs.rmSync(dir, { recursive: true, force: true });
  finished = true;
  console.log("refresh-realclock: boundaries, concurrency, timeout, late reply, rate limit, restart and isolation passed");
})().catch((e) => { console.error(e); process.exit(1); });
