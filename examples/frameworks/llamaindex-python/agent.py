"""A LlamaIndex FunctionAgent whose MCP tools go through the JDogo MCP proxy.

Two servers, each behind the proxy: the demo orders server (its JSON tables reach the model as JDogo), and the proxy's
lens server over ../shared/data (invoices.csv and payments.csv opened as one handle, exact answers).

  pip install -r requirements.txt llama-index-llms-anthropic     # or your model provider's package
  python agent.py "How much is still owed on the invoices?"

BasicMCPClient starts a new server process for every tool call, so a lens handle would be gone by the next call; this
example keeps one MCP session open per server and uses text_tools() (mcp_text.py).
"""
import asyncio
import sys
from contextlib import AsyncExitStack
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from fw import lens_cmd, orders_cmd  # noqa: E402

from mcp import ClientSession, StdioServerParameters  # noqa: E402
from mcp.client.stdio import stdio_client  # noqa: E402
from mcp_text import text_tools  # noqa: E402


async def open_session(stack: AsyncExitStack, cmd: list[str]) -> ClientSession:
    read, write = await stack.enter_async_context(stdio_client(StdioServerParameters(command=cmd[0], args=cmd[1:])))
    session = await stack.enter_async_context(ClientSession(read, write, read_timeout_seconds=180.0))
    await session.initialize()
    return session


async def main(question: str) -> None:
    from llama_index.core.agent.workflow import FunctionAgent
    from llama_index.llms.anthropic import Anthropic

    async with AsyncExitStack() as stack:
        tools = []
        for cmd in (orders_cmd(), lens_cmd()):
            tools += await text_tools(await open_session(stack, cmd))
        agent = FunctionAgent(tools=tools, llm=Anthropic(model="claude-haiku-5-5"))
        print(await agent.run(question))


if __name__ == "__main__":
    asyncio.run(main(" ".join(sys.argv[1:]) or "How much is still owed on the invoices, and which are unpaid?"))
