// MCP tool annotations on the proxy's own tools (jdogo_ctx, lens_list, lens_open). They are hints that clients and
// registries read: every one of these tools only reads (the proxy's copy of a result, or files under lens's roots),
// is never destructive and gives the same effect when repeated; only jdogo_ctx with refresh contacts the source again.
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ProxyState, defaultConfig, trackClientLine, rewriteServerLine } = require("../dist/proxy");
const { VIRTUAL_TOOLS, VIRTUAL_TOOLS_REFRESH } = require("../dist/context");
const { Lens, LENS_TOOLS, parseLensArgs } = require("../dist/lens");

const CLOSED = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const OPEN = { ...CLOSED, openWorldHint: true };

// the tool definitions
assert.deepStrictEqual(VIRTUAL_TOOLS[0].annotations, CLOSED, "jdogo_ctx without refresh");
assert.deepStrictEqual(VIRTUAL_TOOLS_REFRESH[0].annotations, OPEN, "jdogo_ctx with refresh calls the source again");
for (const t of LENS_TOOLS) assert.deepStrictEqual(t.annotations, CLOSED, `lens tool ${t.name}`);

// what the proxy injects into an upstream server's tools/list, with and without refresh
function injected(config) {
  const st = new ProxyState(defaultConfig({ lazyThresholdTokens: 1500, minChars: 100, ...config }));
  trackClientLine(st, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  const out = JSON.parse(rewriteServerLine(st, JSON.stringify({
    jsonrpc: "2.0", id: 1, result: { tools: [{ name: "pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] },
  })));
  return Object.fromEntries(out.result.tools.map((t) => [t.name, t]));
}
{
  const tools = injected({});
  assert.deepStrictEqual(tools.jdogo_ctx.annotations, CLOSED);
  assert.deepStrictEqual(tools.pods.annotations, { readOnlyHint: true }, "the server's own annotations are left as they are");
}
{
  const tools = injected({ refreshTools: new Set(["pods"]), refreshReadOnly: new Set(["pods"]) });
  assert.ok(tools.jdogo_ctx.inputSchema.properties.freshness, "the refresh variant is the one offered");
  assert.deepStrictEqual(tools.jdogo_ctx.annotations, OPEN);
}

// what the lens server lists: the full set (no files to name) and lens_open alone (files named)
{
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-annot-"));
  const all = new Lens(parseLensArgs(["--root", empty])).tools();
  assert.deepStrictEqual(all.map((t) => t.name), ["lens_list", "lens_open", "jdogo_ctx"]);
  for (const t of all) assert.deepStrictEqual(t.annotations, CLOSED, `listed ${t.name}`);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-annot-"));
  fs.writeFileSync(path.join(root, "a.csv"), "id,v\n1,2\n");
  const one = new Lens(parseLensArgs(["--root", root])).tools();
  assert.deepStrictEqual(one.map((t) => t.name), ["lens_open"]);
  assert.deepStrictEqual(one[0].annotations, CLOSED, "lens_open with the files named keeps its annotations");
  fs.rmSync(empty, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("annotations: jdogo_ctx (with and without refresh), lens_list, lens_open, as defined, injected and listed");
