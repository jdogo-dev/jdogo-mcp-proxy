# LangChain.js / LangGraph.js and the Vercel AI SDK

Two agents with the same two MCP servers, each through the proxy (`servers.js`):

- **orders:** the demo server wrapped by the proxy, so its JSON tables reach the model as JDogo.
- **lens:** the proxy's `lens` server over `../shared/data`. The model opens `invoices.csv` and `payments.csv` as one
  handle and asks exact questions with `lens_open` (`handle` and `query`).

| File | Framework |
|---|---|
| `agent-langchain.js` | LangChain.js `createAgent` (runs on LangGraph.js), with `@langchain/mcp-adapters` |
| `agent-vercel.js` | Vercel AI SDK `generateText` with tools, with `@ai-sdk/mcp` |

```bash
npm install
npm install @langchain/anthropic   # or your model provider's package
JDOGO_MODEL=anthropic:claude-haiku-5-5 node agent-langchain.js "How much is still owed on the invoices?"

npm install @ai-sdk/anthropic
node agent-vercel.js "How much is still owed on the invoices?"
```

Both clients keep each server running until `close()`, so a `lens` handle lasts for the whole run. Node 22 or later
(the Vercel AI SDK needs it).

## Things to know

- **Timeouts:**
  - *LangChain.js:* calls time out after 60 s (the MCP SDK's default). A `lens` join over millions of rows can take
    longer (up to 100 s at 5 million invoices on a busy machine), so set `defaultToolTimeout` (`agent-langchain.js`
    uses 180 s).
  - *Vercel AI SDK:* no default timeout.
- **Tool names:** LangChain.js prefixes them with the server's name by default (`orders_note`, `lens_lens_open`). Set
  `prefixToolNameWithServerName: false` for the plain names.
- **Closing:** the Vercel AI SDK closes a stdio server with a signal and keeps the pipe open. Proxy 4.7.0 and earlier
  then stayed running until your app exited. The next release exits at once; the tests check this.

## Tests

Neither test file uses a model. `test/langchain.test.js` uses a scripted LangChain chat model, and
`test/vercel.test.js` uses the AI SDK's `MockLanguageModelV4`. Both check:

- the tools are listed;
- results reach the model byte for byte as the proxy sent them (one block, two blocks, errors);
- the exact `lens` balance, over the same two steps an agent takes;
- timeouts;
- `close()` leaves no processes.

```bash
npm ci
JDOGO_PROXY="node ../../../dist/cli.js" npm test   # after npm run build at the top; default: npx -y @jdogo/mcp-proxy
```
