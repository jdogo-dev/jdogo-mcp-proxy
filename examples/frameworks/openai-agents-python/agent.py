"""An OpenAI Agents SDK agent whose MCP tools go through the JDogo MCP proxy.

Two servers, each behind the proxy: the demo orders server (its JSON tables reach the model as JDogo), and the proxy's
lens server over ../shared/data (invoices.csv and payments.csv opened as one handle, exact answers).

  pip install -r requirements.txt
  OPENAI_API_KEY=... python agent.py "How much is still owed on the invoices?"

client_session_timeout_seconds is 5 s by default: a lens join over big tables takes longer, so raise it.
"""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from fw import lens_cmd, orders_cmd  # noqa: E402

from agents import Agent, Runner  # noqa: E402
from agents.mcp import MCPServerStdio  # noqa: E402


def server(name: str, cmd: list[str]) -> MCPServerStdio:
    return MCPServerStdio({"command": cmd[0], "args": cmd[1:]}, name=name, cache_tools_list=True,
                          client_session_timeout_seconds=180)


async def main(question: str) -> None:
    async with server("orders", orders_cmd()) as orders, server("lens", lens_cmd()) as lens:
        agent = Agent(name="books", instructions="Answer from the tools.", mcp_servers=[orders, lens])
        result = await Runner.run(agent, question)
        print(result.final_output)


if __name__ == "__main__":
    asyncio.run(main(" ".join(sys.argv[1:]) or "How much is still owed on the invoices, and which are unpaid?"))
