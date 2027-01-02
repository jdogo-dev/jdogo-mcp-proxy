// A LangChain.js agent (createAgent, which runs on LangGraph.js) whose MCP tools go through the JDogo MCP proxy.
//
//   npm install && npm install @langchain/anthropic      # or your model provider's package
//   JDOGO_MODEL=anthropic:claude-haiku-5-5 node agent-langchain.js "How much is still owed on the invoices?"
//
// MultiServerMCPClient keeps each server running until close(), so a lens handle lasts for the whole run. Calls time
// out after 60 s by default (the MCP SDK's); a join over millions of rows can take longer, so raise it.
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { createAgent, initChatModel } from "langchain";
import { servers } from "./servers.js";

const question = process.argv.slice(2).join(" ") || "How much is still owed on the invoices, and which are unpaid?";
const client = new MultiServerMCPClient({
  mcpServers: Object.fromEntries(Object.entries(servers()).map(([name, s]) => [name, { transport: "stdio", ...s }])),
  defaultToolTimeout: 180_000,
});
try {
  const model = await initChatModel(process.env.JDOGO_MODEL ?? "anthropic:claude-haiku-5-5");
  const agent = createAgent({ model, tools: await client.getTools() });
  const result = await agent.invoke({ messages: [{ role: "user", content: question }] });
  console.log(result.messages.at(-1).content);
} finally {
  await client.close();
}
