// The lens server over stdio (4.5A): a running query can be cancelled (MCP notifications/cancelled), reports progress
// (MCP notifications/progress) when asked, and the server answers ping while a query runs.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-lens-server-"));
const rows = ["id,g,v"];
for (let i = 0; i < 1_000_000; i++) rows.push(`${i},g${i % 50},${i % 997}`);
fs.writeFileSync(path.join(tmp, "big.csv"), rows.join("\n") + "\n");
let want = 0;
for (let i = 0; i < 1_000_000; i++) if (i % 50 === 7) want += i % 997;

const srv = spawn(process.execPath, [path.join(__dirname, "..", "dist", "cli.js"), "lens", "--root", tmp, "--max-memory-mb", "12"], { stdio: ["pipe", "pipe", "inherit"] });
const seen = [];            // every message, in order, with the time it came
const waiters = [];
let buf = "";
srv.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    m.at = Date.now();
    seen.push(m);
    for (const w of waiters.splice(0)) if (!w(m)) waiters.push(w);
  }
});
const write = (m) => srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const until = (test, ms = 60000) => new Promise((res, rej) => {
  const hit = seen.find(test);
  if (hit) return res(hit);
  const t = setTimeout(() => rej(new Error("timed out waiting")), ms);
  waiters.push((m) => (test(m) ? (clearTimeout(t), res(m), true) : false));
});
const reply = (id) => until((m) => m.id === id);
const call = (id, name, args, token) => write({ id, method: "tools/call", params: { name, arguments: args, ...(token !== undefined ? { _meta: { progressToken: token } } : {}) } });
const text = (m) => m.result.content[0].text;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUERY = 'sum(v) where g = "g7"';

(async () => {
  write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  await reply(1);
  call(2, "lens_open", { path: "big.csv" });
  const opened = text(await reply(2));
  const handle = (/ctx_[0-9a-f]{16}/.exec(opened) ?? assert.fail(opened))[0];
  assert.ok(/streamed/.test(text(seen.find((m) => m.id === 2))), "read from disk");

  // 1. progress: only for a request that asks, always increasing, rows of the file; the answer as without it
  let t0 = Date.now();
  call(3, "jdogo_ctx", { op: "query", handle, expr: QUERY }, "p3");
  const full = await reply(3);
  const fullMs = full.at - t0;
  const progress = seen.filter((m) => m.method === "notifications/progress");
  assert.ok(progress.length >= 2, `progress notifications: ${progress.length} in ${fullMs} ms`);
  assert.ok(progress.every((m) => m.params.progressToken === "p3" && m.params.total === 1_000_000 && /of 1000000 rows/.test(m.params.message)));
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].params.progress > progress[i - 1].params.progress, "increasing");
  assert.ok(progress.every((m) => m.at <= full.at), "progress comes before the answer");
  const a3 = JSON.parse(text(full));
  assert.strictEqual(a3.value, want);
  assert.strictEqual(a3.verified, "passed");
  call(4, "jdogo_ctx", { op: "query", handle, expr: "count" });
  await reply(4);
  assert.strictEqual(seen.filter((m) => m.method === "notifications/progress").length, progress.length, "no progress without a token");

  // 2. ping is answered while a query runs
  call(10, "jdogo_ctx", { op: "query", handle, expr: QUERY }, "p10");
  await until((m) => m.method === "notifications/progress" && m.params.progressToken === "p10");
  write({ id: 11, method: "ping" });
  const ping = await reply(11), q10 = await reply(10);
  assert.ok(ping.at < q10.at, "ping answered before the running query");
  assert.strictEqual(JSON.parse(text(q10)).value, want);

  // 3. cancel the running query: no answer for it, and the server is free again long before the query would end
  call(20, "jdogo_ctx", { op: "query", handle, expr: QUERY }, "p20");
  await until((m) => m.method === "notifications/progress" && m.params.progressToken === "p20");
  const cancelAt = Date.now();
  write({ method: "notifications/cancelled", params: { requestId: 20, reason: "test" } });
  call(21, "jdogo_ctx", { op: "describe", handle });
  const after = await reply(21);
  assert.ok(after.at - cancelAt < fullMs / 2, `free ${after.at - cancelAt} ms after cancel; the query takes ${fullMs} ms`);
  await sleep(300);
  assert.ok(!seen.some((m) => m.id === 20), "no answer to a cancelled request");
  assert.ok(!seen.some((m) => m.method === "notifications/progress" && m.params.progressToken === "p20" && m.at > after.at), "no progress after it stopped");

  // 4. cancel a queued call: it never runs; the calls around it are answered in order. A string id works too.
  call("q30", "jdogo_ctx", { op: "query", handle, expr: QUERY });
  call("q31", "jdogo_ctx", { op: "query", handle, expr: QUERY });
  write({ method: "notifications/cancelled", params: { requestId: "q31" } });
  call("35", "jdogo_ctx", { op: "query", handle, expr: "count" });
  write({ method: "notifications/cancelled", params: { requestId: 35 } }); // the number 35 is not the id "35": ignored
  call(32, "jdogo_ctx", { op: "query", handle, expr: "count" });
  const r30 = await reply("q30"), r35 = await reply("35"), r32 = await reply(32);
  assert.ok(r35.at <= r32.at && JSON.parse(text(r35)).value === 1_000_000, "a cancel names an id exactly");
  assert.ok(r30.at <= r32.at && JSON.parse(text(r32)).value === 1_000_000);
  await sleep(300);
  assert.ok(!seen.some((m) => m.id === "q31"), "the cancelled queued call is not answered");
  // cancelling a request that already finished, or one never sent, changes nothing
  write({ method: "notifications/cancelled", params: { requestId: 32 } });
  write({ method: "notifications/cancelled", params: { requestId: 999 } });
  call(33, "jdogo_ctx", { op: "query", handle, expr: "count" });
  assert.strictEqual(JSON.parse(text(await reply(33))).value, 1_000_000);

  // 5. answers keep the order asked; an unknown method is answered in its turn
  call(40, "jdogo_ctx", { op: "query", handle, expr: QUERY });
  write({ id: 41, method: "nope" });
  const r40 = await reply(40), r41 = await reply(41);
  assert.ok(r40.at <= r41.at && r41.error.code === -32601);

  // 6. the server ends when its input ends
  t0 = Date.now();
  srv.stdin.end();
  const code = await new Promise((r) => srv.on("exit", r));
  assert.strictEqual(code, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`✓ lens server: progress (${progress.length} notices over ${fullMs} ms), ping while a query runs, cancel a running query (free ${after.at - cancelAt} ms later) and a queued one, answers in order`);
})().catch((e) => { srv.kill(); fs.rmSync(tmp, { recursive: true, force: true }); console.error(e); process.exit(1); });
