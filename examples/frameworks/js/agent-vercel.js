// A Vercel AI SDK agent (generateText with tools) whose MCP tools go through the JDogo MCP proxy.
//
//   npm install && npm install @ai-sdk/anthropic          # or your model provider's package
//   node agent-vercel.js "How much is still owed on the invoices?"
import { createMCPClient } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport as StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { generateText, isStepCount } from "ai";
import { servers } from "./servers.js";

const question = process.argv.slice(2).join(" ") || "How much is still owed on the invoices, and which are unpaid?";
const clients = await Promise.all(Object.values(servers()).map((s) => createMCPClient({ transport: new StdioMCPTransport(s) })));
try {
  const tools = Object.assign({}, ...(await Promise.all(clients.map((c) => c.tools()))));
  const { anthropic } = await import("@ai-sdk/anthropic");
  const { text } = await generateText({ model: anthropic("claude-haiku-5-5"), tools, stopWhen: isStepCount(8), prompt: question });
  console.log(text);
} finally {
  await Promise.all(clients.map((c) => c.close()));
}
