#!/usr/bin/env node
// A small MCP server on stdio, with no dependencies, for the framework examples and their tests. Its tools:
//   orders      200 orders as a JSON array (the kind of result the proxy rewrites as JDogo)
//   note        one sentence (left as it is)
//   two_blocks  a table and a sentence in two content blocks
//   orders_typed the orders as JSON text and as structuredContent (MCP 2025-06-18 structured output)
//   fail        an error result (isError)
//   slow        answers after `ms` milliseconds
"use strict";
const readline = require("readline");

const REGIONS = ["north", "south", "east", "west"];
const orders = Array.from({ length: 200 }, (_, i) => ({
  id: i + 1,
  customer: `C${String((i * 7) % 40 + 1).padStart(3, "0")}`,
  region: REGIONS[i % 4],
  status: i % 5 === 0 ? "refunded" : "paid",
  amount: Number((((i * 37) % 900) + 10.25).toFixed(2)),
}));

const TOOLS = [
  { name: "orders", description: "All orders as JSON.", inputSchema: { type: "object", properties: {} } },
  { name: "note", description: "A short note.", inputSchema: { type: "object", properties: {} } },
  { name: "two_blocks", description: "The first 50 orders and a note, in two blocks.", inputSchema: { type: "object", properties: {} } },
  { name: "orders_typed", description: "All orders, as text and as structuredContent.", inputSchema: { type: "object", properties: {} } },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
  {
    name: "slow", description: "Answers after ms milliseconds.",
    inputSchema: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
  },
];

const text = (t) => ({ type: "text", text: t });
function call(name, args) {
  switch (name) {
    case "orders": return { content: [text(JSON.stringify(orders))] };
    case "note": return { content: [text("Orders are final after 30 days.")] };
    case "two_blocks": return { content: [text(JSON.stringify(orders.slice(0, 50))), text("Refunds are listed as refunded.")] };
    case "orders_typed": return { structuredContent: { orders }, content: [text(JSON.stringify(orders))] };
    case "fail": return { isError: true, content: [text("The orders database is offline.")] };
    default: return null;
  }
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return; // notifications
  const p = m.params || {};
  if (m.method === "initialize") {
    return send({ id: m.id, result: { protocolVersion: p.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo-orders", version: "1.0.0" } } });
  }
  if (m.method === "ping") return send({ id: m.id, result: {} });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: TOOLS } });
  if (m.method === "tools/call") {
    if (p.name === "slow") {
      const ms = Math.max(0, Number((p.arguments || {}).ms) || 0);
      return setTimeout(() => send({ id: m.id, result: { content: [text(`done after ${ms} ms`)] } }), ms);
    }
    const r = call(p.name, p.arguments || {});
    return r ? send({ id: m.id, result: r }) : send({ id: m.id, error: { code: -32602, message: `Unknown tool: ${p.name}` } });
  }
  send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
});
