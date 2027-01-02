# LangChain and LangGraph (Python)

`agent.py` gives an agent (`langchain.agents.create_agent`, which runs on LangGraph) two MCP servers, each through
the proxy:

- **orders:** the demo server wrapped by the proxy, so its JSON tables reach the model as JDogo.
- **lens:** the proxy's `lens` server over `../shared/data`. The model opens `invoices.csv` and `payments.csv` as one
  handle and asks exact questions, such as the outstanding balance.

```bash
pip install -r requirements.txt langchain-anthropic   # or your model provider's package
JDOGO_MODEL=anthropic:claude-haiku-5-5 python agent.py "How much is still owed on the invoices?"
```

## Keep the session open

`MultiServerMCPClient.get_tools()` starts a new server process for every tool call. Through the proxy, that means:

- the tables are parsed again on every call;
- a `lens` or adaptive handle from one call is gone by the next ("not found or expired").

Open a session for the run instead:

```python
client = MultiServerMCPClient(connections)
async with client.session("lens") as lens:
    tools = await load_mcp_tools(lens)
```

If you must use `get_tools()`, add `--context-dir <folder> --session-id <id>` to the proxy, so handles are kept on
disk between processes. This works for a handle of one file and, since 4.8, for joined tables (`paths`): the
folder keeps a small record of the tables and their files, no rows, and the next process opens them again (and
refuses if a file has changed since).

## Long calls

The Python MCP client has no read timeout by default, so a long `lens` join waits until it finishes. If you set one
(`"session_kwargs": {"read_timeout_seconds": timedelta(seconds=120)}` in the connection), allow for the largest
tables: a join over 5 million invoices took up to 100 s on a busy machine. After a timeout, the client fails on
close (`anyio.BrokenResourceError`) if the late reply has not arrived yet. This happens with or without the proxy.

## Tests

`test_langgraph.py` runs without a model: a scripted chat model makes the tool calls. It checks:

- both servers' tools reach LangChain, with prefixed names too;
- results reach the model byte for byte as the proxy sent them (one block, two blocks, errors);
- an agent gets the exact balance from a `lens` join, the same as from the proxy directly;
- a call longer than the read timeout fails with a clear error;
- closing the session leaves no processes;
- with `get_tools()`, handles need `--context-dir`.

```bash
pip install -r requirements-test.txt
JDOGO_PROXY="node ../../../dist/cli.js" python -m pytest -q   # after npm run build; default: npx -y @jdogo/mcp-proxy
```
