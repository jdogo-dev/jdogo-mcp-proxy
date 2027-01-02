"""The JDogo MCP proxy under LangChain's MCP adapters and a LangGraph agent, with no model: a scripted chat model
makes the tool calls. Run from this folder with JDOGO_PROXY set to the proxy command (CI: "node <repo>/dist/cli.js").

What is checked:
1. tools: the demo server's tools and the lens tools reach LangChain with their descriptions and schemas
2. unchanged: what the model gets is what the proxy sent, byte for byte (one block, two blocks, errors)
3. lens: a LangGraph agent opens two tables and gets the exact balance, the same answer as from the proxy directly
4. long calls: a call longer than the read timeout fails with a clear error; without one, it completes
5. clean exit: closing the session stops the proxy and the server
6. get_tools(): each tool call is a new process, so a handle is gone by the next call unless the proxy keeps it on
   disk (--context-dir with --session-id); in 4.7 that works for one file, not for joined tables (paths)
"""
import asyncio
import csv
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import time
import uuid
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_mcp_adapters.tools import load_mcp_tools
from langchain.agents import create_agent

import agent

SHARED = Path(__file__).resolve().parent.parent / "shared"
DATA = SHARED / "data"
PROXY = shlex.split(os.environ.get("JDOGO_PROXY", "npx -y @jdogo/mcp-proxy"))
BALANCE_QUERY = ("sum(invoices.amount - payments.amount) from invoices left join totals(payments) "
                 "on payments.invoice_id = invoices.id")
PATHS = {"invoices": "invoices.csv", "payments": "payments.csv"}


def run(coro):
    return asyncio.run(coro)


def expected_balance() -> Decimal:
    inv = {r["id"]: Decimal(r["amount"]) for r in csv.DictReader(open(DATA / "invoices.csv"))}
    paid: dict[str, Decimal] = {}
    for r in csv.DictReader(open(DATA / "payments.csv")):
        paid[r["invoice_id"]] = paid.get(r["invoice_id"], Decimal(0)) + Decimal(r["amount"])
    return sum((a - paid.get(k, Decimal(0)) for k, a in inv.items()), Decimal(0))


def direct(args: list[str], calls: list[tuple[str, dict]]) -> list[dict]:
    """Calls tools on the proxy over raw JSON-RPC (no framework) and returns each result."""
    msgs = [{"jsonrpc": "2.0", "id": 0, "method": "initialize",
             "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "direct", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"}]
    p = subprocess.Popen([*PROXY, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    out: dict[int, dict] = {}

    def send(m):
        p.stdin.write(json.dumps(m) + "\n")
        p.stdin.flush()

    def wait(i):
        while i not in out:
            m = json.loads(p.stdout.readline())
            if "id" in m:
                out[m["id"]] = m

    for m in msgs:
        send(m)
    wait(0)
    results = []
    for i, (name, a) in enumerate(calls, 1):
        send({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name, "arguments": a}})
        wait(i)
        results.append(out[i]["result"])
    p.stdin.close()
    p.wait(timeout=20)
    return results


def texts(content: Any) -> list[str]:
    """The text blocks of a ToolMessage's content (a string, or a list of blocks)."""
    if isinstance(content, str):
        return [content]
    return [b["text"] if isinstance(b, dict) else b for b in content]


async def call(tool, args: dict) -> ToolMessage:
    return await tool.ainvoke({"type": "tool_call", "id": "call_1", "name": tool.name, "args": args})


class Scripted(BaseChatModel):
    """A chat model that plays a fixed list of steps. Each step is a function of the messages so far that returns
    tool calls [(name, args)] or a final answer (str)."""
    steps: list
    seen: list = []

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools, **kwargs):
        self.seen.append(sorted(t.name for t in tools))
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs) -> ChatResult:
        turn = sum(isinstance(m, AIMessage) for m in messages)
        out = self.steps[turn](messages)
        if isinstance(out, str):
            msg = AIMessage(content=out)
        else:
            msg = AIMessage(content="", tool_calls=[
                {"name": n, "args": a, "id": f"c{turn}_{i}", "type": "tool_call"} for i, (n, a) in enumerate(out)])
        return ChatResult(generations=[ChatGeneration(message=msg)])


def handle_in(messages) -> str:
    last = [m for m in messages if isinstance(m, ToolMessage)][-1]
    text = "\n".join(texts(last.content))
    start = text.index("ctx_")
    return text[start:start + 20]


def answer_json(text: str) -> dict:
    return json.loads(text[text.index("\n{") + 1:] if "\n{" in text else text)


# 1. tools


def test_tools_listed():
    async def go():
        client = MultiServerMCPClient(agent.connections())
        async with client.session("orders") as orders, client.session("lens") as lens:
            return await load_mcp_tools(orders), await load_mcp_tools(lens)
    orders, lens = run(go())
    assert sorted(t.name for t in orders) == ["fail", "note", "orders", "orders_typed", "slow", "two_blocks"]
    # with up to 40 files, lens names them in lens_open and offers only that tool (follow-ups: handle + query)
    assert [t.name for t in lens] == ["lens_open"]
    by_name = {t.name: t for t in orders + lens}
    assert by_name["orders"].description == "All orders as JSON."
    assert "ms" in by_name["slow"].args
    assert {"paths", "handle", "query"} <= set(by_name["lens_open"].args)
    assert "invoices.csv" in by_name["lens_open"].description  # up to 40 files are named in it


def test_prefixed_names_still_call():
    async def go():
        client = MultiServerMCPClient(agent.connections(), tool_name_prefix=True)
        tools = {t.name: t for t in await client.get_tools(server_name="orders")}
        return sorted(tools), await call(tools["orders_note"], {})
    names, msg = run(go())
    assert names == ["orders_fail", "orders_note", "orders_orders", "orders_orders_typed", "orders_slow", "orders_two_blocks"]
    assert texts(msg.content) == ["Orders are final after 30 days."]


# 2. results unchanged


def test_results_reach_the_model_unchanged():
    wrapped = ["--", "node", str(SHARED / "demo_server.js")]
    want = direct(wrapped, [("orders", {}), ("two_blocks", {}), ("note", {})])

    async def go():
        client = MultiServerMCPClient(agent.connections())
        async with client.session("orders") as s:
            tools = {t.name: t for t in await load_mcp_tools(s)}
            return [await call(tools[n], {}) for n in ("orders", "two_blocks", "note", "fail")]
    orders, two, note, fail = run(go())

    assert texts(orders.content) == [want[0]["content"][0]["text"]]
    assert texts(orders.content)[0].startswith("Data is a CSV table of all 200 rows"), "rewritten as JDogo"
    assert texts(two.content) == [b["text"] for b in want[1]["content"]], "both blocks, in order"
    assert texts(note.content) == ["Orders are final after 30 days."]
    assert fail.status == "error" and "The orders database is offline." in "\n".join(texts(fail.content))


# 3. lens through a LangGraph agent


def test_agent_gets_the_exact_balance():
    steps = [
        lambda m: [("lens_open", {"paths": PATHS})],
        lambda m: [("lens_open", {"handle": handle_in(m), "query": BALANCE_QUERY})],
        lambda m: "done",
    ]

    async def go():
        client = MultiServerMCPClient(agent.connections())
        async with client.session("orders") as orders, client.session("lens") as lens:
            tools = await load_mcp_tools(orders) + await load_mcp_tools(lens)
            graph = create_agent(Scripted(steps=steps), tools)
            return await graph.ainvoke({"messages": [("user", "How much is still owed?")]})
    result = run(go())
    tool_msgs = [m for m in result["messages"] if isinstance(m, ToolMessage)]
    assert [m.name for m in tool_msgs] == ["lens_open", "lens_open"]
    assert all(m.status != "error" for m in tool_msgs)
    got = answer_json(texts(tool_msgs[1].content)[0])
    assert Decimal(str(got["value"])) == expected_balance()
    assert got["verified"] == "passed"

    # the same answer without the framework
    d = direct(["lens", "--root", str(DATA)], [("lens_open", {"paths": PATHS, "query": BALANCE_QUERY})])
    assert answer_json(d[0]["content"][0]["text"])["value"] == got["value"]


# 4. long calls


def test_read_timeout_gives_a_clear_error_and_no_timeout_completes():
    conns = agent.connections()
    conns["orders"]["session_kwargs"] = {"read_timeout_seconds": timedelta(seconds=1)}

    async def go():
        client = MultiServerMCPClient(conns)
        async with client.session("orders") as s:
            slow = {t.name: t for t in await load_mcp_tools(s)}["slow"]
            try:
                await call(slow, {"ms": 2500})
                timed_out = None
            except Exception as e:  # noqa: BLE001 - the adapter raises the MCP error as it is
                timed_out = e
            # The Python MCP client fails on close (anyio.BrokenResourceError) if a timed-out call's late reply is
            # still on its way, with or without the proxy: let it arrive first.
            await asyncio.sleep(5)
        client = MultiServerMCPClient(agent.connections())
        async with client.session("orders") as s:
            slow = {t.name: t for t in await load_mcp_tools(s)}["slow"]
            done = await call(slow, {"ms": 2500})
        return timed_out, done
    timed_out, done = run(go())
    assert timed_out is not None and "Timed out" in str(timed_out), repr(timed_out)
    assert texts(done.content) == ["done after 2500 ms"]


# 5. clean exit


def pids_with(marker: str) -> list[int]:
    found = []
    for d in Path("/proc").iterdir():
        if d.name.isdigit():
            try:
                if marker in (d / "cmdline").read_bytes().decode(errors="replace"):
                    found.append(int(d.name))
            except OSError:
                pass
    return found


@pytest.mark.skipif(not Path("/proc").is_dir(), reason="reads /proc")
def test_closing_the_session_stops_proxy_and_server():
    tmp = Path(tempfile.mkdtemp(prefix=f"jdogo-exit-{uuid.uuid4().hex[:8]}-"))
    server = tmp / "demo_server.js"
    shutil.copy(SHARED / "demo_server.js", server)
    conn = {"transport": "stdio", "command": PROXY[0], "args": [*PROXY[1:], "--", "node", str(server)]}

    async def go():
        client = MultiServerMCPClient({"orders": conn})
        async with client.session("orders") as s:
            await call({t.name: t for t in await load_mcp_tools(s)}["note"], {})
            running = pids_with(str(server))
        return running
    running = run(go())
    assert len(running) >= 2, f"proxy and server while open: {running}"
    deadline = time.time() + 20
    while pids_with(str(server)) and time.time() < deadline:
        time.sleep(0.1)
    assert pids_with(str(server)) == [], "nothing left after close"
    shutil.rmtree(tmp)


# 6. get_tools(): a new process per call


def lens_by_get_tools(extra: list[str], opened_with: dict, query: str) -> ToolMessage:
    """Opens with one tool call and queries the handle with the next: with get_tools(), two processes."""
    conn = {"transport": "stdio", "command": PROXY[0], "args": [*PROXY[1:], "lens", "--root", str(DATA), *extra]}

    async def go():
        tools = {t.name: t for t in await MultiServerMCPClient({"lens": conn}).get_tools()}
        h = handle_in([await call(tools["lens_open"], opened_with)])
        return await call(tools["lens_open"], {"handle": h, "query": query})
    return run(go())


def test_get_tools_loses_the_handle_without_a_context_dir():
    msg = lens_by_get_tools([], {"path": "invoices.csv"}, "count")
    assert msg.status == "error" and "not found or expired" in texts(msg.content)[0]


def test_get_tools_keeps_a_file_handle_with_a_context_dir():
    ctx = tempfile.mkdtemp(prefix="jdogo-ctx-")
    msg = lens_by_get_tools(["--context-dir", ctx, "--session-id", "langgraph-test"], {"path": "invoices.csv"}, "count")
    assert msg.status != "error", texts(msg.content)[0][:300]
    assert answer_json(texts(msg.content)[0])["value"] == 40
    shutil.rmtree(ctx)


@pytest.mark.xfail(strict=True, reason="4.7: handles of joined tables (paths) are not kept in --context-dir; "
                                       "use a session that stays open (client.session)")
def test_get_tools_keeps_a_joined_handle_with_a_context_dir():
    ctx = tempfile.mkdtemp(prefix="jdogo-ctx-")
    try:
        msg = lens_by_get_tools(["--context-dir", ctx, "--session-id", "langgraph-test"], {"paths": PATHS}, BALANCE_QUERY)
        assert msg.status != "error", texts(msg.content)[0][:300]
        assert Decimal(str(answer_json(texts(msg.content)[0])["value"])) == expected_balance()
    finally:
        shutil.rmtree(ctx)
