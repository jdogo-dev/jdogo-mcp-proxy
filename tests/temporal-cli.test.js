// D4 through the real proxy process: --temporal on top of the D3 policy, with --clock-file. tools/list offers the
// temporal schema; an exact as_of answers from the snapshot observed then; an unobserved time is refused; history and
// checkpoint work; the temporal counters reach --insights-json.
const assert = require("assert");
const path = require("path");
const { spawn } = require("child_process");

// A server whose pods table changes on every call: call n has n pods in CrashLoop. It logs what it was asked.
const serverSrc = `
const rl = require("readline").createInterface({ input: process.stdin });
let calls = 0;
rl.on("line", (line) => {
  const m = JSON.parse(line);
  process.stderr.write("REQ " + line + "\\n");
  if (m.id === undefined) return;
  let result = { content: [] };
  if (m.method === "tools/list") result = { tools: [{ name: "pods", inputSchema: { type: "object" } }] };
  if (m.method === "tools/call" && m.params.name === "pods") {
    calls++;
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: "p" + i, phase: i < calls ? "CrashLoop" : "Running", cpu: 0.25 }));
    result = { content: [{ type: "text", text: JSON.stringify(rows) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});`;

const fs = require("fs");
const os = require("os");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-temporal-"));
const clock = path.join(dir, "clock");
const insights = path.join(dir, "insights.json");
fs.writeFileSync(clock, String(1_700_000_000_000));
const proxy = spawn(process.execPath, [
  path.join(__dirname, "..", "dist", "cli.js"), "--adaptive", "--lazy-threshold", "10", "--lazy-min-rows", "1",
  "--min-chars", "10", "--refresh-tools", "pods", "--refresh-policy", "pods=max_age:30", "--clock-file", clock,
  "--temporal", "--insights-json", insights, "--", process.execPath, "-e", serverSrc,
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
  assert.ok(ctxTool.inputSchema.properties.op.enum.includes("history"), "temporal schema offered");
  const T0 = 1_700_000_000_000;
  const iso = (ms) => new Date(ms).toISOString();
  const card = (await send('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pods","arguments":{"ns":"prod"}}}')).result.content[0].text;
  const h = /ctx_[\w-]+/.exec(card)[0];
  const q = { op: "query", handle: h, expr: "count where phase = \"CrashLoop\"" };
  const raw = async (id, args) => (await send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "jdogo_ctx", arguments: args } })).result;
  const ask = async (id, args) => JSON.parse((await raw(id, args)).content[0].text);

  fs.writeFileSync(clock, String(T0 + 60_000)); // next turn: the policy refreshes (2 in CrashLoop)
  assert.strictEqual((await ask("a", q)).value, 2);
  const ck = await raw("b", { op: "checkpoint", handle: h, label: "start", at: { as_of: iso(T0) } });
  assert.match(ck.content[0].text, /Checkpoint "start" = v1/);

  fs.writeFileSync(clock, String(T0 + 120_000));
  const past = await ask("c", { ...q, at: { as_of: iso(T0) } });
  assert.strictEqual(past.value, 1, "exact observation at T0");
  assert.strictEqual(past.temporal.class, "exact");
  assert.strictEqual(past.freshness.status, "historical");
  const lab = await ask("d", { ...q, at: { label: "start" } });
  assert.strictEqual(lab.value, 1);
  const unk = await raw("e", { ...q, at: { as_of: iso(T0 + 30_000) } });
  assert.ok(unk.isError && unk.content[0].text.startsWith("NOT_OBSERVED_AT"));
  const hist = (await raw("f", { op: "history", handle: h })).content[0].text;
  assert.match(hist, /v1: observed .* label=start/);

  proxy.stdin.end();
  await new Promise((res) => proxy.on("close", res));
  const podCalls = err.split("\n").filter((l) => l.startsWith("REQ ") && l.includes('"name":"pods"'));
  assert.strictEqual(podCalls.length, 2, "one policy refresh; historical answers never call the source");
  const ins = JSON.parse(fs.readFileSync(insights, "utf8"));
  assert.deepStrictEqual({ ...ins.freshness.temporal, bytesInUse: undefined }, { resolved: 2, answered: 2, refused: 1, bytesInUse: undefined });
  assert.ok(ins.freshness.temporal.bytesInUse > 0);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("temporal-cli: temporal snapshots through the proxy process passed");
})().catch((e) => { console.error(e); console.error(err); proxy.kill(); process.exit(1); });
