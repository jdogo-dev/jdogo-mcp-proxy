# LlamaIndex (Python)

`agent.py` gives a `FunctionAgent` two MCP servers, each through the proxy: the demo orders server, whose JSON tables
reach the model as JDogo, and the proxy's `lens` server over `../shared/data`.

```bash
pip install -r requirements.txt llama-index-llms-anthropic   # or your model provider's package
python agent.py "How much is still owed on the invoices?"
```

## Two things to change from the defaults

1. **Keep a session open.** `BasicMCPClient` starts a new server process for every tool call, so a `lens` handle is
   gone by the next call ("not found or expired"), and tables are parsed again each time. `McpToolSpec` also takes an
   open `mcp.ClientSession`, which the example opens with `stdio_client` and passes in. If you keep `BasicMCPClient`, add
   `--context-dir <folder> --session-id <id>` to the proxy, so handles, joined ones too since 4.8, last between calls.
2. **Give the model the text.** `McpToolSpec`'s tools return the MCP `CallToolResult`, which the model reads as its
   Python repr:

   ```text
   meta=None content=[TextContent(type='text', text='...')] structured_content=... is_error=...
   ```

   That repr brings three problems:
   - The text is wrapped and escaped.
   - An error result looks like an answer.
   - When the server also sends `structuredContent`, the whole result is repeated as a Python dict. On the demo's
     200 orders that is 9,205 tokens instead of the 2,486 of the proxy's JDogo text.

   `text_tools()` in [`mcp_text.py`](mcp_text.py) wraps the tools to return the text blocks as they came, and to
   raise on an error result.

The example sets a read timeout of 180 s. `BasicMCPClient`'s default is 30 s, and a `lens` join over millions of rows
can take longer.

## Tests

`test_llamaindex.py` calls the tools as an agent does, without a model. It checks:

- the tools are listed;
- the default repr, and `text_tools()` giving the proxy's text byte for byte;
- the exact `lens` balance over an open session;
- `BasicMCPClient` losing the handle between calls;
- read timeouts;
- closing leaves no processes.

```bash
pip install -r requirements-test.txt
JDOGO_PROXY="node ../../../dist/cli.js" python -m pytest -q   # after npm run build; default: npx -y @jdogo/mcp-proxy
```
