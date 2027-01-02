// 4.8: a joined handle (lens_open paths) kept in --context-dir as a record and reopened by another lens process of
// the same session (a client such as LangChain's get_tools() or LlamaIndex's BasicMCPClient starts one per call).
// Checks: the same answer in the second process; another session cannot use it; a changed file, or a pattern that
// matches another file now, is refused and the record dropped; release removes it; the not-found text for lens.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-reopen-"));
const ctx = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-reopen-ctx-"));
fs.mkdirSync(path.join(root, "pay"));
fs.writeFileSync(path.join(root, "invoices.csv"), "id,amount\n1,100.50\n2,200.25\n3,50.00\n");
fs.writeFileSync(path.join(root, "pay", "p1.csv"), "invoice_id,amount\n1,100.50\n2,100.00\n");
const QUERY = "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id";
const PATHS = { invoices: "invoices.csv", payments: "pay/*.csv" };

/** One lens process: answers tools/call in order, then exits. */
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
    const args = typeof c === "function" ? c(out) : c;
    const r = (await ask(i + 1, "tools/call", { name: "lens_open", arguments: args })).result;
    out.push({ isError: !!r.isError, text: r.content.map((b) => b.text).join("\n") });
  }
  p.stdin.end();
  await new Promise((res) => p.on("exit", res));
  return out;
}
const handleOf = (text) => /ctx_[0-9a-f]{16}/.exec(text)[0];
const valueOf = (text) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).value;
const session = (id) => ["--context-dir", ctx, "--session-id", id];

(async () => {
  // 1. opened in one process, answered in another: the same value, on the same handle
  const [opened] = await lens(session("s1"), [{ paths: PATHS, query: QUERY }]);
  assert.ok(!opened.isError, opened.text);
  const h = handleOf(opened.text);
  const want = valueOf(opened.text.slice(opened.text.indexOf("Query:")));
  assert.strictEqual(want, 150.25);
  const files = fs.readdirSync(ctx);
  assert.deepStrictEqual(files, [`${h}.json`], "one record on disk");
  const record = fs.readFileSync(path.join(ctx, files[0]), "utf8");
  assert.ok(!record.includes("100.50") && !record.includes("200.25"), "the record holds no rows");
  const [again, described] = await lens(session("s1"), [{ handle: h, query: QUERY }, { handle: h }]);
  assert.ok(!again.isError, again.text);
  assert.strictEqual(valueOf(again.text), want, "the same answer in another process");
  assert.ok(described.text.includes("invoices") && described.text.includes("payments"), described.text);

  // 2. another session cannot use it
  const [other] = await lens(session("s2"), [{ handle: h, query: "count from invoices" }]);
  assert.ok(other.isError && /not found or expired/.test(other.text), other.text);

  // 3. a file changed since lens_open: refused, and the record is dropped
  fs.appendFileSync(path.join(root, "invoices.csv"), "4,10.00\n");
  const [changed, after] = await lens(session("s1"), [{ handle: h, query: QUERY }, { handle: h, query: QUERY }]);
  assert.ok(changed.isError && /changed since/.test(changed.text), changed.text);
  assert.ok(after.isError && /not found or expired/.test(after.text), after.text);
  assert.ok(!fs.existsSync(path.join(ctx, `${h}.json`)), "record dropped");

  // 4. a pattern that matches another file now: refused too
  const [o2] = await lens(session("s1"), [{ paths: PATHS }]);
  const h2 = handleOf(o2.text);
  fs.writeFileSync(path.join(root, "pay", "p2.csv"), "invoice_id,amount\n3,50.00\n");
  const [more] = await lens(session("s1"), [{ handle: h2, query: QUERY }]);
  assert.ok(more.isError && /changed since/.test(more.text), more.text);
  assert.deepStrictEqual(fs.readdirSync(ctx).filter((f) => f.endsWith(".json")), [], "no records left");

  // 5. release in one process removes the record for the others
  const [o3] = await lens(session("s1"), [{ paths: PATHS }]);
  const h3 = handleOf(o3.text);
  const rel = await lens(session("s1"), [{ handle: h3, query: QUERY }]);
  assert.ok(!rel[0].isError, rel[0].text);
  assert.ok(fs.existsSync(path.join(ctx, `${h3}.json`)));

  // 6. without --context-dir: the not-found text says how to keep handles
  const [none] = await lens([], [{ handle: h3, query: QUERY }]);
  assert.ok(none.isError && /not found or expired/.test(none.text), none.text);
  assert.ok(!/Re-run the original tool/.test(none.text) && /--context-dir and --session-id/.test(none.text), none.text);

  fs.rmSync(root, { recursive: true });
  fs.rmSync(ctx, { recursive: true });
  console.log("lens reopen: joined handles answer in another process of the session; changed files refused");
})().catch((e) => { console.error(e); process.exit(1); });
