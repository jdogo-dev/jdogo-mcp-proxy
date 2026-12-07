// The CLI in front of a real (fake) MCP server: rewritten results match the core rules byte for byte, other messages
// pass unchanged, the report prints, and the server's exit code is passed on. With JDOGO_JAVA_CLI set to a jdogo-cli
// jar, the same session also runs through the Java proxy and both outputs must be identical.
const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const P = require("../dist/proxy.js");

const server = ["node", path.join(__dirname, "fake_server.js")];
const input = [
  { jsonrpc: "2.0", id: 0, method: "initialize", params: {} },
  { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rows", arguments: {} } },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "note", arguments: {} } },
  { jsonrpc: "2.0", id: "3", method: "tools/call", params: { name: "rows", arguments: {} } },
].map((m) => JSON.stringify(m) + "\n").join("");

const run = (cmd, args) => spawnSync(cmd, args, { input: Buffer.from(input), timeout: 30000 });
const ts = run("node", [path.join(__dirname, "..", "dist", "cli.js"), "--report", "--min-chars", "400", "--", ...server]);
assert.strictEqual(ts.status, 3, "the server's exit code is passed on: " + ts.stderr);
const out = ts.stdout.toString("utf8").split("\n").filter(Boolean);
assert.strictEqual(out.length, 4, "one response per request");

// What the core rules give for the server's own output (the server answers in order)
const direct = run(server[0], [server[1]]);
const serverLines = direct.stdout.toString("utf8").split("\n").filter(Boolean);
const st = new P.ProxyState(P.defaultConfig({ minChars: 400 }));
input.split("\n").filter(Boolean).forEach((l) => P.trackClientMessage(st, Buffer.from(l + "\n")));
const expected = serverLines.map((l) => Buffer.from(P.rewriteServerMessage(st, Buffer.from(l + "\n"))).toString("utf8").trimEnd());
assert.deepStrictEqual(out, expected, "the CLI applies the core rules");
assert.ok(out[0].includes('"instructions":') && out[0].includes(P.SESSION_NOTE.slice(0, 40)), "the response to initialize gains the session note");
assert.strictEqual(out[0].replace(/,?"instructions":"[^"]*"/, ""), serverLines[0], "and nothing else in it changes");
assert.strictEqual(out[2], serverLines[2], "a short text result passes byte for byte");
assert.ok(out[1].includes('"_meta":{"jdogo":') && out[1].includes('"n":1e3'), "rows rewritten, other bytes kept");
assert.ok(out[3].includes('"_meta":{"jdogo":'), "string id rewritten too");
const report = ts.stderr.toString("utf8");
assert.ok(/rows\s+\|\s+2 \|\s+2 \|/.test(report) && report.includes("Total"), "report:\n" + report);

if (process.env.JDOGO_JAVA_CLI) {
  const java = run("java", ["-jar", process.env.JDOGO_JAVA_CLI, "mcp", "proxy", "--report", "--", ...server]);
  assert.strictEqual(java.status, 3);
  assert.ok(Buffer.compare(java.stdout, ts.stdout) === 0, "Java and TypeScript proxies send the same bytes");
  assert.strictEqual(java.stderr.toString("utf8").slice(java.stderr.indexOf("===")), report.slice(report.indexOf("===")), "same report");
  console.log("Java proxy: identical session bytes and report");
}
console.log("CLI session: rewrites match the core rules, other messages unchanged, report printed, exit code passed on");

// The default minimum (spec 2.4 rule 3.1): smaller results are left as they came
assert.strictEqual(P.defaultConfig().minChars, 2000, "default minChars");
