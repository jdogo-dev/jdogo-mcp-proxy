// A tiny MCP server on stdin/stdout for the process test: answers tools/call "rows" with a JSON table, "note" with
// plain text, and anything else with an empty result. Its exit code is 3, so the test can check the proxy passes it on.
const rl = require("readline").createInterface({ input: process.stdin });
const rows = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: "User_" + (i + 1), active: i % 2 === 0, score: 1.5 + i })));
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  let result = { content: [] };
  if (m.method === "tools/call" && m.params.name === "rows") result = { structuredContent: { n: 1e3 }, content: [{ type: "text", text: rows }] };
  if (m.method === "tools/call" && m.params.name === "note") result = { content: [{ type: "text", text: "Just a sentence." }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }).replace('"n":1000', '"n":1e3') + "\n");
});
rl.on("close", () => process.exit(3));
