// The opt-in refresh through the real proxy process: the jdogo_ctx call reaches the server as the client's
// original pods call, the server's reply never reaches the client, and the client gets one answer under its own id.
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

const proxy = spawn(process.execPath, [
  path.join(__dirname, "..", "dist", "cli.js"), "--adaptive", "--lazy-threshold", "10", "--lazy-min-rows", "1",
  "--min-chars", "10", "--refresh-tools", "pods", "--refresh-read-only", "pods", "--", process.execPath, "-e", serverSrc,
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
  const list = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const ctxTool = list.result.tools.find((t) => t.name === "jdogo_ctx");
  assert.ok(ctxTool.inputSchema.properties.freshness, "the refresh parameters are offered with --refresh-tools");

  const card = (await send('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pods","arguments":{"ns":"prod","cpu_min":0.10}}}')).result.content[0].text;
  assert.match(card, /Snapshot taken .* \(v1\): retained data, not live\. Call pods again for current values, or pass freshness="latest" to jdogo_ctx\./);
  const h = /ctx_[\w-]+/.exec(card)[0];

  const q = { op: "query", handle: h, expr: "count where phase = \"CrashLoop\"" };
  const snap = JSON.parse((await send({ jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "jdogo_ctx", arguments: q } })).result.content[0].text);
  assert.strictEqual(snap.value, 1);
  assert.strictEqual(snap.freshness.status, "unverified");

  const fresh = await send({ jsonrpc: "2.0", id: "b", method: "tools/call", params: { name: "jdogo_ctx", arguments: { ...q, freshness: "latest" } } });
  assert.strictEqual(fresh.id, "b", "the answer comes back under the client's id");
  const body = JSON.parse(fresh.result.content[0].text);
  assert.strictEqual(body.value, 2, "answered over the source's current data");
  assert.strictEqual(body.freshness.status, "refreshed");
  assert.strictEqual(body.freshness.version, 2);

  proxy.stdin.end();
  await new Promise((res) => proxy.on("close", res));
  const reqs = err.split("\n").filter((l) => l.startsWith("REQ ")).map((l) => l.slice(4));
  const podCalls = reqs.filter((l) => l.includes('"name":"pods"'));
  assert.strictEqual(podCalls.length, 2, "exactly one refresh call");
  assert.match(podCalls[1], /"arguments":\{"ns":"prod","cpu_min":0\.10\}/, "the original arguments, as written");
  assert.ok(!reqs.some((l) => l.includes("jdogo_ctx")), "jdogo_ctx never reaches the server");
  assert.strictEqual(out, "", "nothing else was sent to the client");
  finished = true;
  console.log("freshness-cli: refresh through the proxy process passed");
})().catch((e) => { console.error(e); console.error(err); proxy.kill(); process.exit(1); });
