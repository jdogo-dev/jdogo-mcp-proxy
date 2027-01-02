# The JDogo MCP proxy in agent frameworks

Each folder is a small agent that reaches MCP servers through the proxy, with tests that run it without a model
(a scripted model makes the tool calls) in CI.

| Folder | Framework | CI job |
|---|---|---|
| [langgraph-python](langgraph-python) | LangChain / LangGraph (Python), `langchain-mcp-adapters` | Frameworks (Python) |
| [js](js) | LangChain.js / LangGraph.js (`@langchain/mcp-adapters`) and the Vercel AI SDK (`@ai-sdk/mcp`) | Frameworks (JS) |

`shared/demo_server.js` is a dependency-free MCP server (orders as JSON, a note, two blocks, an error, a slow call),
and `shared/data` holds 40 invoices and 37 payments for `lens` joins.
