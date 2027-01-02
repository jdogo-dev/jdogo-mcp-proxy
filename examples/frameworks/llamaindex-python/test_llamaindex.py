"""The JDogo MCP proxy under LlamaIndex's MCP tools (llama-index-tools-mcp), called as an agent calls them, with no
model.

Checks: tools listed; McpToolSpec's default results are the CallToolResult's Python repr, and text_tools() gives the
model the proxy's text byte for byte (one block, two blocks, errors raised); the exact lens balance over an open
session; BasicMCPClient's new process per call (the handle is gone by the next call); read timeouts; clean exit.
"""
import asyncio
import shutil
import sys
import tempfile
import time
import uuid
from contextlib import AsyncExitStack
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from fw import (BALANCE_QUERY, DEMO_SERVER, PATHS, answer_json, direct, expected_balance,  # noqa: E402
                handle_in, lens_cmd, orders_cmd, pids_with)

from llama_index.tools.mcp import BasicMCPClient, McpToolSpec  # noqa: E402
from mcp import ClientSession, StdioServerParameters  # noqa: E402
from mcp.client.stdio import stdio_client  # noqa: E402
from mcp_text import MCPToolError, text_tools  # noqa: E402


def run(coro):
    return asyncio.run(coro)


async def session(stack, cmd, timeout=60):
    read, write = await stack.enter_async_context(stdio_client(StdioServerParameters(command=cmd[0], args=cmd[1:])))
    s = await stack.enter_async_context(ClientSession(read, write, read_timeout_seconds=float(timeout)))
    await s.initialize()
    return s


def by_name(tools):
    return {t.metadata.name: t for t in tools}


def test_tools_listed():
    async def go():
        async with AsyncExitStack() as st:
            return (by_name(await text_tools(await session(st, orders_cmd()))),
                    by_name(await text_tools(await session(st, lens_cmd()))))
    orders, lens = run(go())
    assert sorted(orders) == ["fail", "note", "orders", "orders_typed", "slow", "two_blocks"]
    assert sorted(lens) == ["lens_open"]
    assert orders["orders"].metadata.description == "All orders as JSON."
    assert {"paths", "handle", "query"} <= set(lens["lens_open"].metadata.fn_schema.model_json_schema()["properties"])


def test_default_results_are_a_repr_and_text_tools_are_the_text():
    want = direct(orders_cmd(), [("orders", {}), ("two_blocks", {}), ("orders_typed", {})])

    async def go():
        c = orders_cmd()
        default = by_name(await McpToolSpec(BasicMCPClient(c[0], args=c[1:])).to_tool_list_async())
        d = {n: (await default[n].acall()).content for n in ("note", "fail", "orders_typed")}
        async with AsyncExitStack() as st:
            t = by_name(await text_tools(await session(st, orders_cmd())))
            out = {n: (await t[n].acall()) for n in ("orders", "two_blocks", "note", "orders_typed")}
            try:
                await t["fail"].async_fn()
                err = None
            except MCPToolError as e:
                err = str(e)
        return d, out, err
    d, out, err = run(go())
    # the default: the result's Python repr, errors as if answers, structuredContent repeated
    assert d["note"].startswith("meta=None content=[TextContent(type='text', text='Orders are final after 30 days.'")
    assert "is_error=True" in d["fail"]
    assert "structured_content={'orders': [{'id': 1," in d["orders_typed"]
    # text_tools(): the proxy's text byte for byte
    assert out["orders"].content == want[0]["content"][0]["text"]
    assert out["orders"].content.startswith("Data is a CSV table of all 200 rows"), "rewritten as JDogo"
    assert out["two_blocks"].content == "\n".join(b["text"] for b in want[1]["content"]), "both blocks, in order"
    assert out["note"].content == "Orders are final after 30 days."
    assert out["orders_typed"].content == want[2]["content"][0]["text"], "the JDogo text, not the structuredContent"
    assert err == "The orders database is offline."


def test_an_open_session_gets_the_exact_balance():
    async def go():
        async with AsyncExitStack() as st:
            lens = by_name(await text_tools(await session(st, lens_cmd())))["lens_open"]
            opened = await lens.acall(paths=PATHS)
            return (await lens.acall(handle=handle_in(opened.content), query=BALANCE_QUERY)).content
    got = answer_json(run(go()))
    assert Decimal(str(got["value"])) == expected_balance()
    assert got["verified"] == "passed"


def test_basic_client_loses_the_handle_between_calls():
    async def go():
        c = lens_cmd()
        lens = by_name(await McpToolSpec(BasicMCPClient(c[0], args=c[1:])).to_tool_list_async())["lens_open"]
        opened = (await lens.acall(path="invoices.csv")).content
        return (await lens.acall(handle=handle_in(opened), query="count")).content
    assert "not found or expired" in run(go())


def test_read_timeout():
    async def go():
        async with AsyncExitStack() as st:
            slow = by_name(await text_tools(await session(st, orders_cmd(), timeout=1)))["slow"]
            try:
                await slow.async_fn(ms=2500)
                raised = None
            except Exception as e:  # noqa: BLE001 - the MCP error as it is
                raised = e
            await asyncio.sleep(3)  # let the late reply arrive before closing (the MCP client fails on close otherwise)
        async with AsyncExitStack() as st:
            ok = await by_name(await text_tools(await session(st, orders_cmd(), timeout=10)))["slow"].async_fn(ms=2500)
        return raised, ok
    raised, ok = run(go())
    assert raised is not None and "timed out" in str(raised).lower(), repr(raised)
    assert ok == "done after 2500 ms"


@pytest.mark.skipif(not Path("/proc").is_dir(), reason="reads /proc")
def test_closing_the_session_stops_proxy_and_server():
    tmp = Path(tempfile.mkdtemp(prefix=f"jdogo-exit-li-{uuid.uuid4().hex[:8]}-"))
    copy = tmp / "demo_server.js"
    shutil.copy(DEMO_SERVER, copy)

    async def go():
        async with AsyncExitStack() as st:
            await by_name(await text_tools(await session(st, orders_cmd(copy))))["note"].acall()
            return pids_with(str(copy))
    assert len(run(go())) >= 2
    deadline = time.time() + 20
    while pids_with(str(copy)) and time.time() < deadline:
        time.sleep(0.1)
    assert pids_with(str(copy)) == []
    shutil.rmtree(tmp)
