# OpenAI Agents SDK (Python)

`agent.py` gives an `Agent` two MCP servers (`MCPServerStdio`), each through the proxy: the demo orders server, whose
JSON tables reach the model as JDogo, and the proxy's `lens` server over `../shared/data`.

```bash
pip install -r requirements.txt
OPENAI_API_KEY=... python agent.py "How much is still owed on the invoices?"
```

## Things to know

- **The session timeout is 5 s by default** (`client_session_timeout_seconds`). A `lens` join over big tables takes
  longer: up to 100 s at 5 million invoices on a busy machine. Past the timeout, the model is told only "An error
  occurred while running the tool." The example sets 180 s.
- **`use_structured_content=True`** makes the model read a result's `structuredContent` instead of its text. The proxy
  leaves `structuredContent` as the server sent it, so with this option the model gets the full JSON and the proxy
  saves nothing. Keep the default (`False`).
- `MCPServerStdio` keeps the server running until the `async with` ends, so a `lens` handle lasts for the run.

## Tests

`test_openai_agents.py` runs without a model: a scripted `Model` makes the tool calls, and tracing is off, so
nothing leaves the machine. It checks:

- the tools are listed;
- the model gets the proxy's text byte for byte (one block, two blocks, errors), and gets `structuredContent`
  instead with `use_structured_content=True`;
- `Runner.run` gets the exact `lens` balance;
- the 5 s default timeout;
- closing leaves no processes.

```bash
pip install -r requirements-test.txt
JDOGO_PROXY="node ../../../dist/cli.js" python -m pytest -q   # after npm run build; default: npx -y @jdogo/mcp-proxy
```
