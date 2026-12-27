// D3 through the real proxy process: --refresh-policy with --clock-file. The proxy refreshes on its own once the file
// clock passes the maximum age, keeps explicit historical queries, and writes the policy counters to --insights-json.
const assert = require("assert");
const path = require("path");
const { spawn } = require("child_process");
// A test whose proxy exits early would leave its promises pending and end with code 0: count that as a failure.
let finished = false;
process.on("exit", (code) => { if (!finished && code === 0) { console.error("test did not finish (did the proxy exit?)"); process.exitCode = 1; } });

// A server whose pods table changes on every call: call n has n pods in CrashLoop. It logs what it was asked.
const serverSrc = `
const rl = require("readline").createInterface({ input: process.stdin });
let calls = 0;
rl.on("line", (line) => {
  const m = JSON.parse(line);
  process.stderr.write("REQ " + line + "\\n");
  if (m.id === undefined) return;
  let result = { content: [] };
  if (m.method === "tools/list") result = { tools: [{ name: "pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
  if (m.method === "tools/call" && m.params.name === "pods") {
    calls++;
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: "p" + i, phase: i < calls ? "CrashLoop" : "Running", cpu: 0.25 }));
    result = { content: [{ type: "text", text: JSON.stringify(rows) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});`;

const fs = require("fs");
const os = require("os");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-policy-"));
const clock = path.join(dir, "clock");
const insights = path.join(dir, "insights.json");
fs.writeFileSync(clock, String(1_700_000_000_000));
const proxy = spawn(process.execPath, [
  path.join(__dirname, "..", "dist", "cli.js"), "--adaptive", "--lazy-threshold", "10", "--lazy-min-rows", "1",
  "--min-chars", "10", "--refresh-tools", "pods", "--refresh-read-only", "pods", "--refresh-policy", "pods=max_age:30", "--clock-file", clock,
  "--insights-json", insights, "--", process.execPath, "-e", serverSrc,
], { stdio: ["pipe", "pipe", "pipe"] });

let out = "";
let err = "";
const waiters = [];
proxy.stdout.on("data", (b) => {
  out += b;
  let i;
  while ((i = out.indexOf("\n")) >= 0) {
    const line = out.slice(0, i);
    out = out.slice(i + 1);
    waiters.shift()(JSON.parse(line));
  }
});
proxy.stderr.on("data", (b) => { err += b; });
const send = (m) => new Promise((res) => { waiters.push(res); proxy.stdin.write((typeof m === "string" ? m : JSON.stringify(m)) + "\n"); });

(async () => {
  await send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const card = (await send('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pods","arguments":{"ns":"prod","cpu_min":0.10}}}')).result.content[0].text;
  const h = /ctx_[\w-]+/.exec(card)[0];
  const q = { op: "query", handle: h, expr: "count where phase = \"CrashLoop\"" };
  const ask = async (id, args) => JSON.parse((await send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } })).result.content[0].text);

  fs.writeFileSync(clock, String(1_700_000_000_000 + 20_000)); // 20 s: within the 30 s rule
  const a = await ask("a", q);
  assert.strictEqual(a.value, 1);
  assert.strictEqual(a.freshness.status, "unverified");

  fs.writeFileSync(clock, String(1_700_000_000_000 + 60_000)); // next turn: past the rule
  const b = await ask("b", q);
  assert.strictEqual(b.value, 2, "the proxy refreshed on its own");
  assert.strictEqual(b.freshness.status, "refreshed");
  assert.strictEqual(b.trigger, "policy");

  fs.writeFileSync(clock, String(1_700_000_000_000 + 200_000));
  const c = await ask("c", { ...q, version: 1 });
  assert.strictEqual(c.value, 1, "an explicit version stays historical");
  assert.strictEqual(c.freshness.status, "historical");
  assert.match(c.freshness.note, /NOT current/);

  proxy.stdin.end();
  await new Promise((res) => proxy.on("close", res));
  const reqs = err.split("\n").filter((l) => l.startsWith("REQ ")).map((l) => l.slice(4));
  const podCalls = reqs.filter((l) => l.includes('"name":"pods"'));
  assert.strictEqual(podCalls.length, 2, "one policy refresh, none for the historical query");
  assert.match(podCalls[1], /"arguments":\{"ns":"prod","cpu_min":0\.10\}/);
  const ins = JSON.parse(fs.readFileSync(insights, "utf8"));
  const pol = ins.freshness.policy;
  assert.strictEqual(pol.policy, 1);
  assert.strictEqual(pol.historicalAsks, 1);
  assert.strictEqual(pol.latency.n, 1);
  assert.ok(pol.upstreamBytes > 0);
  assert.deepStrictEqual(pol.rules, { pods: 30 });
  fs.rmSync(dir, { recursive: true, force: true });
  finished = true;
  console.log("freshness-policy-cli: policy refresh through the proxy process passed");
})().catch((e) => { console.error(e); console.error(err); proxy.kill(); process.exit(1); });
