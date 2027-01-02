"""A LangGraph agent whose MCP tools go through the JDogo MCP proxy.

Two servers, each behind the proxy:
  orders  the demo server (../shared/demo_server.js) wrapped by the proxy: its JSON results reach the model as JDogo
  lens    the proxy's own lens server over ../shared/data: the model opens invoices.csv and payments.csv as one
          handle and asks exact questions (lens_open with the handle and a query)

Run:
  pip install -r requirements.txt langchain-anthropic   # or your model provider's package
  JDOGO_MODEL=anthropic:claude-haiku-5-5 python agent.py "How much is still owed on the invoices?"

The sessions stay open for the whole run (client.session(...) + load_mcp_tools). With get_tools(), each tool call
starts a new server process, so a lens handle would be gone by the next call; see the README.
"""
import asyncio
import os
import shlex
import sys
from pathlib import Path

from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_mcp_adapters.tools import load_mcp_tools

HERE = Path(__file__).resolve().parent
SHARED = HERE.parent / "shared"
# The proxy command: the published package by default; the tests set JDOGO_PROXY to this repository's build.
PROXY = shlex.split(os.environ.get("JDOGO_PROXY", "npx -y @jdogo/mcp-proxy"))


def connections() -> dict:
    return {
        "orders": {
            "transport": "stdio",
            "command": PROXY[0],
            "args": [*PROXY[1:], "--", "node", str(SHARED / "demo_server.js")],
        },
        "lens": {
            "transport": "stdio",
            "command": PROXY[0],
            "args": [*PROXY[1:], "lens", "--root", str(SHARED / "data")],
        },
    }


async def main(question: str) -> None:
    from langchain.chat_models import init_chat_model
    from langchain.agents import create_agent

    model = init_chat_model(os.environ.get("JDOGO_MODEL", "anthropic:claude-haiku-5-5"))
    client = MultiServerMCPClient(connections())
    async with client.session("orders") as orders, client.session("lens") as lens:
        tools = await load_mcp_tools(orders) + await load_mcp_tools(lens)
        agent = create_agent(model, tools)
        result = await agent.ainvoke({"messages": [("user", question)]})
        print(result["messages"][-1].content)


if __name__ == "__main__":
    asyncio.run(main(" ".join(sys.argv[1:]) or "How much is still owed on the invoices, and which invoices are unpaid?"))
