// The JDogo MCP proxy under the Vercel AI SDK's MCP client (@ai-sdk/mcp) and generateText, with no model: the SDK's
// mock model makes the tool calls, and the test reads the tool results it is sent. Checks: tools listed; results
// reach the model unchanged; the exact lens balance over several steps; a slow call; clean exit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMCPClient } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport as StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { PROXY, SHARED, servers } from "../servers.js";
import { BALANCE_QUERY, PATHS, answerJson, direct, expectedBalanceCents, gone, handleIn, pidsWith } from "./helpers.js";

const USAGE = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };
const connect = (s) => createMCPClient({ transport: new StdioMCPTransport(s) });

/** A mock model that plays fixed steps: each a function of the tool results so far, returning tool calls or text. */
function scripted(steps) {
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const turn = prompt.filter((m) => m.role === "assistant").length;
      const out = steps[turn](toolResults(prompt));
      const content = typeof out === "string" ? [{ type: "text", text: out }]
        : out.map(([toolName, args], i) => ({ type: "tool-call", toolCallId: `c${turn}_${i}`, toolName, input: JSON.stringify(args) }));
      return { content, finishReason: { unified: typeof out === "string" ? "stop" : "tool-calls", raw: undefined }, usage: USAGE, warnings: [] };
    },
  });
  return model;
}

/** The tool results in a prompt, in order: { toolName, texts, isError }. */
function toolResults(prompt) {
  return prompt.filter((m) => m.role === "tool").flatMap((m) => m.content).filter((p) => p.type === "tool-result").map((p) => ({
    toolName: p.toolName,
    isError: p.output.type.startsWith("error"),
    texts: p.output.type === "content" ? p.output.value.filter((v) => v.type === "text").map((v) => v.text)
      : typeof p.output.value === "string" ? [p.output.value] : [JSON.stringify(p.output.value)],
  }));
}

test("tools listed", async () => {
  const [orders, lens] = await Promise.all([connect(servers().orders), connect(servers().lens)]);
  try {
    const tools = { ...(await orders.tools()), ...(await lens.tools()) };
    assert.deepEqual(Object.keys(tools).sort(), ["fail", "lens_open", "note", "orders", "orders_typed", "slow", "two_blocks"]);
    assert.equal(tools.orders.description, "All orders as JSON.");
    assert.ok(tools.lens_open.description.includes("invoices.csv"));
  } finally { await Promise.all([orders.close(), lens.close()]); }
});

test("results reach the model unchanged", async () => {
  const want = await direct(["--", "node", path.join(SHARED, "demo_server.js")], [["orders", {}], ["two_blocks", {}], ["note", {}]]);
  const orders = await connect(servers().orders);
  try {
    let seen;
    const model = scripted([
      () => [["orders", {}], ["two_blocks", {}], ["note", {}], ["fail", {}]],
      (results) => { seen = results; return "done"; },
    ]);
    await generateText({ model, tools: await orders.tools(), stopWhen: isStepCount(3), prompt: "orders" });
    const by = Object.fromEntries(seen.map((r) => [r.toolName, r]));
    assert.deepEqual(by.orders.texts, [want[0].content[0].text]);
    assert.ok(by.orders.texts[0].startsWith("Data is a CSV table of all 200 rows"), "rewritten as JDogo");
    assert.deepEqual(by.two_blocks.texts, want[1].content.map((b) => b.text), "both blocks, in order");
    assert.deepEqual(by.note.texts, ["Orders are final after 30 days."]);
    assert.ok(by.fail.texts.join("\n").includes("The orders database is offline."), JSON.stringify(by.fail));
  } finally { await orders.close(); }
});

test("a generateText loop gets the exact balance from a lens join", async () => {
  const lens = await connect(servers().lens);
  try {
    let answer;
    const model = scripted([
      () => [["lens_open", { paths: PATHS }]],
      (r) => [["lens_open", { handle: handleIn(r.at(-1).texts.join("\n")), query: BALANCE_QUERY }]],
      (r) => { answer = r.at(-1); return "done"; },
    ]);
    const { text } = await generateText({ model, tools: await lens.tools(), stopWhen: isStepCount(4), prompt: "How much is still owed?" });
    assert.equal(text, "done");
    assert.ok(!answer.isError, answer.texts[0].slice(0, 300));
    const got = answerJson(answer.texts[0]);
    assert.equal(Math.round(got.value * 100), expectedBalanceCents());
    assert.equal(got.verified, "passed");
  } finally { await lens.close(); }
});

test("no default timeout cuts a slow call", async () => {
  // The slow call is 2.5 s; this checks only that no short default applies. Pass a timeout per call if you need one.
  const orders = await connect(servers().orders);
  try {
    const out = await (await orders.tools()).slow.execute({ ms: 2500 }, { toolCallId: "s", messages: [] });
    assert.deepEqual(out.content.map((c) => c.text), ["done after 2500 ms"]);
  } finally { await orders.close(); }
});

test("close() stops the proxy and the server", { skip: !fs.existsSync("/proc") }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-exit-vercel-"));
  const server = path.join(tmp, "demo_server.js");
  fs.copyFileSync(path.join(SHARED, "demo_server.js"), server);
  const c = await connect({ command: PROXY[0], args: [...PROXY.slice(1), "--", "node", server] });
  try {
    await (await c.tools()).note.execute({}, { toolCallId: "n", messages: [] });
    assert.ok(pidsWith(server).length >= 2, "proxy and server while open");
  } finally { await c.close(); }
  assert.deepEqual(await gone(server), [], "nothing left after close");
  fs.rmSync(tmp, { recursive: true });
});
