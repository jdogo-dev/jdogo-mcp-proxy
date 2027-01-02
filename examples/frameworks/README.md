# The JDogo MCP proxy in agent frameworks

Each folder is a small agent that reaches MCP servers through the proxy, with tests that run it without a model
(a scripted model makes the tool calls) in CI.

| Folder | Framework | CI job |
|---|---|---|
| [langgraph-python](langgraph-python) | LangChain / LangGraph (Python), `langchain-mcp-adapters` | Frameworks (Python) |
| [js](js) | LangChain.js / LangGraph.js (`@langchain/mcp-adapters`) and the Vercel AI SDK (`@ai-sdk/mcp`) | Frameworks (JS) |
| [openai-agents-python](openai-agents-python) | OpenAI Agents SDK (Python), `MCPServerStdio` | Frameworks (Python) |
| [llamaindex-python](llamaindex-python) | LlamaIndex (Python), `llama-index-tools-mcp` | Frameworks (Python) |

`shared/demo_server.js` is a dependency-free MCP server (orders as JSON, the same with `structuredContent`, a note, two
blocks, an error, a slow call), `shared/data` holds 40 invoices and 37 payments for `lens` joins, and `shared/fw.py`
holds what the Python tests share.
