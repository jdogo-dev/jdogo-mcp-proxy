// 4.8: pattern and streamed lens handles kept in --context-dir as records (no rows) and opened again by another lens
// process of the same session, under the same handle. Checks, for a pattern read into memory, a file streamed from
// disk and a pattern streamed from disk: the same answer in the second process, the record holds no rows, another
// session cannot use it, a changed file or a pattern that matches another file now is refused and the record
// dropped, and release from another process removes the record.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-records-"));
const ctx = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-records-ctx-"));
for (const d of ["small", "big", "bigs"]) fs.mkdirSync(path.join(root, d));
fs.writeFileSync(path.join(root, "small", "a.csv"), "id,amount\n1,100.50\n2,200.25\n");
fs.writeFileSync(path.join(root, "small", "b.csv"), "id,amount\n3,50.00\n");
/** A CSV of n rows whose amounts are 0.25, 0.50, ...: rows past 1 MiB, so --max-memory-mb 1 streams it. */
function bigCsv(file, n, from) {
  const lines = ["id,amount,note"];
  for (let i = 0; i < n; i++) lines.push(`${from + i},${((i % 4) + 1) * 0.25},${"x".repeat(40)}`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
}
bigCsv(path.join(root, "big", "orders.csv"), 30000, 1);
bigCsv(path.join(root, "bigs", "p1.csv"), 20000, 1);
bigCsv(path.join(root, "bigs", "p2.csv"), 20000, 20001);

/** One lens process: answers tools/call in order, then exits. A call is lens_open arguments, or [tool, arguments]. */
async function lens(extra, calls) {
  const p = spawn(process.execPath, [CLI, "lens", "--root", root, ...extra], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  readline.createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.id !== undefined && waiting.has(m.id)) waiting.get(m.id)(m);
  });
  const ask = (id, method, params) => new Promise((res) => {
    waiting.set(id, res);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await ask(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const out = [];
  for (const [i, c] of calls.entries()) {
    const [name, args] = Array.isArray(c) ? c : ["lens_open", c];
    const r = (await ask(i + 1, "tools/call", { name, arguments: args })).result;
    out.push({ isError: !!r.isError, text: r.content.map((b) => b.text).join("\n") });
  }
  p.stdin.end();
  await new Promise((res) => p.on("exit", res));
  return out;
}
const handleOf = (text) => /ctx_[0-9a-f]{16}/.exec(text)[0];
const valueOf = (text) => {
  const t = text.includes("Query:") ? text.slice(text.indexOf("Query:")) : text;
  return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)).value;
};
const session = (id, more = []) => ["--context-dir", ctx, "--session-id", id, ...more];
const records = () => fs.readdirSync(ctx).filter((f) => f.endsWith(".json"));

async function caseOf(label, source, more, want, streamed) {
  for (const f of records()) fs.unlinkSync(path.join(ctx, f));
  // opened in one process, answered in another: the same value on the same handle
  const [opened] = await lens(session("s1", more), [{ path: source, query: "sum(amount)" }]);
  assert.ok(!opened.isError, `${label}: ${opened.text}`);
  assert.strictEqual(/streamed/.test(opened.text.split("\n")[0]), streamed, `${label}: ${opened.text.split("\n")[0]}`);
  const h = handleOf(opened.text);
  assert.strictEqual(valueOf(opened.text), want, label);
  assert.deepStrictEqual(records(), [`${h}.json`], `${label}: one record on disk`);
  const rec = fs.readFileSync(path.join(ctx, `${h}.json`), "utf8");
  assert.ok(!rec.includes("100.50") && !rec.includes("xxxxxxxx"), `${label}: the record holds no rows`);
  const [again, described] = await lens(session("s1", more), [{ handle: h, query: "sum(amount)" }, { handle: h }]);
  assert.ok(!again.isError, `${label}: ${again.text}`);
  assert.strictEqual(valueOf(again.text), want, `${label}: the same answer in another process`);
  assert.ok(!described.isError && described.text.includes("amount"), `${label}: ${described.text}`);
  assert.deepStrictEqual(records(), [`${h}.json`], `${label}: still one record, on the same handle`);
  // another session cannot use it
  const [other] = await lens(session("s2", more), [{ handle: h, query: "sum(amount)" }]);
  assert.ok(other.isError && /not found or expired/.test(other.text), `${label}: ${other.text}`);
  // release from another process removes the record
  const [rel] = await lens(session("s1", more), [["jdogo_ctx", { op: "release", handle: h }]]);
  assert.ok(!rel.isError && /released/.test(rel.text), `${label}: ${rel.text}`);
  assert.deepStrictEqual(records(), [], `${label}: record removed on release`);
}

(async () => {
  await caseOf("pattern in memory", "small/*.csv", [], 350.75, false);
  // 30,000 rows of 0.25..1.00: 7,500 of each, sum 18,750
  await caseOf("file streamed from disk", "big/orders.csv", ["--max-memory-mb", "1"], 18750, true);
  await caseOf("pattern streamed from disk", "bigs/*.csv", ["--max-memory-mb", "1"], 25000, true);

  // a file changed since lens_open: refused, and the record dropped (for a streamed file and a pattern)
  const cases = [["big/orders.csv", ["--max-memory-mb", "1"], "big/orders.csv", "99999,1.00,y\n"], ["small/*.csv", [], "small/b.csv", "9,1.00\n"]];
  for (const [source, more, file, line] of cases) {
    const [o] = await lens(session("s1", more), [{ path: source }]);
    const h = handleOf(o.text);
    fs.appendFileSync(path.join(root, file), line);
    const [changed, after] = await lens(session("s1", more), [{ handle: h, query: "sum(amount)" }, { handle: h, query: "sum(amount)" }]);
    assert.ok(changed.isError && /changed since \(1 of them\)/.test(changed.text), changed.text);
    assert.ok(/Open the files again with lens_open/.test(changed.text), changed.text);
    assert.ok(after.isError && /not found or expired/.test(after.text), after.text);
    assert.deepStrictEqual(records(), [], `${source}: record dropped`);
  }

  // a pattern that matches another file now: refused too
  const [o2] = await lens(session("s1"), [{ path: "small/*.csv" }]);
  const h2 = handleOf(o2.text);
  fs.writeFileSync(path.join(root, "small", "c.csv"), "id,amount\n4,1.00\n");
  const [more] = await lens(session("s1"), [{ handle: h2, query: "sum(amount)" }]);
  assert.ok(more.isError && /changed since/.test(more.text), more.text);
  assert.deepStrictEqual(records(), [], "no records left");

  // an adaptive proxy sharing the folder never answers from a record (it has no rows): not found
  const [o3] = await lens(session("s1"), [{ path: "small/*.csv" }]);
  const h3 = handleOf(o3.text);
  const proxy = await new Promise((res) => {
    const p = spawn(process.execPath, [CLI, "--adaptive", "--context-dir", ctx, "--session-id", "s1", "--", process.execPath, "-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    p.stdout.on("data", (d) => { buf += d; if (buf.includes('"id":1')) { p.stdin.end(); p.kill(); res(JSON.parse(buf.split("\n").find((l) => l.includes('"id":1')))); } });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "jdogo_ctx", arguments: { op: "query", handle: h3, expr: "sum(amount)" } } }) + "\n");
  });
  assert.ok(proxy.result && proxy.result.isError && /not found or expired/.test(proxy.result.content[0].text), JSON.stringify(proxy));

  for (const d of [root, ctx]) fs.rmSync(d, { recursive: true });
  console.log("lens records: pattern and streamed handles answer in another process of the session; changed files refused");
})().catch((e) => { console.error(e); process.exit(1); });
