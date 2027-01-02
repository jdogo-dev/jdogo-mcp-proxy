// The JDogo MCP proxy under LangChain.js's MCP adapters and a LangChain.js agent (createAgent, on LangGraph.js), with
// no model: a scripted chat model makes the tool calls. Checks: tools listed; results unchanged byte for byte; the
// exact lens balance through the agent; the 60 s default timeout and how to raise it; clean exit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { createAgent } from "langchain";
import { PROXY, SHARED, servers } from "../servers.js";
import { BALANCE_QUERY, PATHS, answerJson, direct, expectedBalanceCents, gone, handleIn, pidsWith } from "./helpers.js";

const client = (opts = {}, only) => new MultiServerMCPClient({
  mcpServers: Object.fromEntries(Object.entries(servers()).filter(([n]) => !only || n === only).map(([n, s]) => [n, { transport: "stdio", ...s }])),
  prefixToolNameWithServerName: false, // the adapter's default is true: orders_note, lens_lens_open
  ...opts,
});
const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));
const texts = (content) => (typeof content === "string" ? [content] : content.map((b) => (typeof b === "string" ? b : b.text)));
const call = (tool, args) => tool.invoke({ type: "tool_call", id: "c1", name: tool.name, args });

/** A chat model that plays fixed steps: each a function of the messages so far, returning tool calls or a string. */
class Scripted extends BaseChatModel {
  constructor(steps) { super({}); this.steps = steps; }
  _llmType() { return "scripted"; }
  bindTools() { return this; }
  async _generate(messages) {
    const turn = messages.filter((m) => AIMessage.isInstance(m)).length;
    const out = this.steps[turn](messages);
    const message = typeof out === "string" ? new AIMessage(out)
      : new AIMessage({ content: "", tool_calls: out.map(([name, args], i) => ({ name, args, id: `c${turn}_${i}`, type: "tool_call" })) });
    return { generations: [{ text: typeof out === "string" ? out : "", message }] };
  }
}

test("tools listed (and the default prefixed names still call)", async () => {
  const c = client();
  try {
    const tools = byName(await c.getTools());
    assert.deepEqual(Object.keys(tools).sort(), ["fail", "lens_open", "note", "orders", "orders_typed", "slow", "two_blocks"]);
    assert.equal(tools.orders.description, "All orders as JSON.");
    assert.ok(tools.lens_open.description.includes("invoices.csv"), "lens names the files in lens_open");
    const props = Object.keys(tools.lens_open.schema.properties ?? tools.lens_open.schema.shape ?? {});
    for (const k of ["paths", "handle", "query"]) assert.ok(props.includes(k), `lens_open takes ${k}: ${props}`);
  } finally { await c.close(); }
  const p = client({ prefixToolNameWithServerName: true });
  try {
    const tools = byName(await p.getTools());
    assert.deepEqual(Object.keys(tools).sort(), ["lens_lens_open", "orders_fail", "orders_note", "orders_orders", "orders_orders_typed", "orders_slow", "orders_two_blocks"]);
    assert.deepEqual(texts((await call(tools.orders_note, {})).content), ["Orders are final after 30 days."]);
  } finally { await p.close(); }
});

test("results reach the model unchanged", async () => {
  const want = await direct(["--", "node", path.join(SHARED, "demo_server.js")], [["orders", {}], ["two_blocks", {}], ["note", {}]]);
  const c = client({}, "orders");
  try {
    const t = byName(await c.getTools());
    const [orders, two, note, fail] = [await call(t.orders, {}), await call(t.two_blocks, {}), await call(t.note, {}), await call(t.fail, {})];
    assert.ok(ToolMessage.isInstance(orders));
    assert.deepEqual(texts(orders.content), [want[0].content[0].text]);
    assert.ok(texts(orders.content)[0].startsWith("Data is a CSV table of all 200 rows"), "rewritten as JDogo");
    assert.deepEqual(texts(two.content), want[1].content.map((b) => b.text), "both blocks, in order");
    assert.deepEqual(texts(note.content), ["Orders are final after 30 days."]);
    assert.equal(fail.status, "error");
    assert.ok(texts(fail.content).join("\n").includes("The orders database is offline."));
  } finally { await c.close(); }
});

test("an agent gets the exact balance from a lens join", async () => {
  const lastTool = (m) => texts(m.filter((x) => ToolMessage.isInstance(x)).at(-1).content).join("\n");
  const model = new Scripted([
    () => [["lens_open", { paths: PATHS }]],
    (m) => [["lens_open", { handle: handleIn(lastTool(m)), query: BALANCE_QUERY }]],
    () => "done",
  ]);
  const c = client();
  try {
    const agent = createAgent({ model, tools: await c.getTools() });
    const result = await agent.invoke({ messages: [{ role: "user", content: "How much is still owed?" }] });
    const toolMsgs = result.messages.filter((m) => ToolMessage.isInstance(m));
    assert.deepEqual(toolMsgs.map((m) => m.name), ["lens_open", "lens_open"]);
    assert.ok(toolMsgs.every((m) => m.status !== "error"), texts(toolMsgs.at(-1).content)[0].slice(0, 300));
    const got = answerJson(texts(toolMsgs[1].content)[0]);
    assert.equal(Math.round(got.value * 100), expectedBalanceCents());
    assert.equal(got.verified, "passed");
    const d = await direct(["lens", "--root", path.join(SHARED, "data")], [["lens_open", { paths: PATHS, query: BALANCE_QUERY }]]);
    assert.equal(answerJson(d[0].content[0].text).value, got.value, "the same as from the proxy directly");
  } finally { await c.close(); }
});

test("calls time out after defaultToolTimeout (60 s unless set)", async () => {
  const c = client({ defaultToolTimeout: 1000 }, "orders");
  try {
    const slow = byName(await c.getTools()).slow;
    const r = await call(slow, { ms: 2500 }).then((m) => ({ m }), (e) => ({ e }));
    const said = r.e ? String(r.e) : texts(r.m.content).join("\n");
    assert.ok(r.e || r.m.status === "error", "the call did not fail: " + said);
    assert.match(said, /time ?out|timed out/i);
    await new Promise((res) => setTimeout(res, 2000)); // the late reply arrives; the connection stays usable
    assert.deepEqual(texts((await call(byName(await c.getTools()).note, {})).content), ["Orders are final after 30 days."]);
  } finally { await c.close(); }
  const d = client({ defaultToolTimeout: 10_000 }, "orders");
  try {
    assert.deepEqual(texts((await call(byName(await d.getTools()).slow, { ms: 2500 })).content), ["done after 2500 ms"]);
  } finally { await d.close(); }
});

test("close() stops the proxy and the server", { skip: !fs.existsSync("/proc") }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-exit-js-"));
  const server = path.join(tmp, "demo_server.js");
  fs.copyFileSync(path.join(SHARED, "demo_server.js"), server);
  const c = new MultiServerMCPClient({
    mcpServers: { orders: { transport: "stdio", command: PROXY[0], args: [...PROXY.slice(1), "--", "node", server] } },
    prefixToolNameWithServerName: false,
  });
  try {
    await call(byName(await c.getTools()).note, {});
    assert.ok(pidsWith(server).length >= 2, "proxy and server while open");
  } finally { await c.close(); }
  assert.deepEqual(await gone(server), [], "nothing left after close");
  fs.rmSync(tmp, { recursive: true });
});
