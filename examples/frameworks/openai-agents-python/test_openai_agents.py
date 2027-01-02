"""The JDogo MCP proxy under the OpenAI Agents SDK (MCPServerStdio and Runner), with no model: a scripted Model makes
the tool calls, and tracing is off, so nothing leaves the machine.

Checks: tools listed; what the model gets is what the proxy sent (one block, two blocks, errors), and with
use_structured_content=True the model gets the server's structuredContent instead, which the proxy leaves as it is;
the exact lens balance through Runner.run; the 5 s default session timeout (the model is told only that the tool failed); clean exit.
"""
import asyncio
import json
import shutil
import sys
import tempfile
import time
import uuid
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "shared"))
from fw import (BALANCE_QUERY, DEMO_SERVER, PATHS, answer_json, direct, expected_balance,  # noqa: E402
                handle_in, lens_cmd, orders_cmd, pids_with)

from agents import Agent, RunConfig, Runner, Usage, set_tracing_disabled  # noqa: E402
from agents.items import ModelResponse  # noqa: E402
from agents.mcp import MCPServerStdio, MCPUtil  # noqa: E402
from agents.models.interface import Model  # noqa: E402
from agents.run_context import RunContextWrapper  # noqa: E402
from agents.tool_context import ToolContext  # noqa: E402
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText  # noqa: E402

set_tracing_disabled(True)


def server(cmd, **kw) -> MCPServerStdio:
    return MCPServerStdio({"command": cmd[0], "args": cmd[1:]}, **{"client_session_timeout_seconds": 60, **kw})


def texts(output) -> list[str]:
    """The text a tool result gives the model: one text item, a list of them, or a string."""
    if isinstance(output, str):
        return [output]
    if isinstance(output, dict):
        return [output["text"]]
    return [o["text"] if isinstance(o, dict) else o.text for o in output]


async def invoke(srv, name: str, args: dict):
    """Calls a tool the way a run does: MCPUtil's function tool, with the JSON arguments a model sends."""
    tools = {t.name: t for t in await MCPUtil.get_function_tools(srv, False, RunContextWrapper(None), Agent(name="t"))}
    ctx = ToolContext(context=None, tool_name=name, tool_call_id="c1", tool_arguments=json.dumps(args))
    return await tools[name].on_invoke_tool(ctx, json.dumps(args))


class Scripted(Model):
    """Plays fixed steps: each a function of the tool outputs so far, returning tool calls [(name, args)] or text."""

    def __init__(self, steps):
        self.steps, self.turn = steps, 0

    async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs,
                           tracing, **kw):
        outputs = [i["output"] for i in input if isinstance(i, dict) and i.get("type") == "function_call_output"]
        out = self.steps[self.turn](outputs)
        self.turn += 1
        if isinstance(out, str):
            items = [ResponseOutputMessage(id="m", type="message", role="assistant", status="completed",
                                           content=[ResponseOutputText(type="output_text", text=out, annotations=[])])]
        else:
            items = [ResponseFunctionToolCall(type="function_call", id=f"f{self.turn}_{i}", call_id=f"c{self.turn}_{i}",
                                              name=n, arguments=json.dumps(a), status="completed")
                     for i, (n, a) in enumerate(out)]
        return ModelResponse(output=items, usage=Usage(), response_id=None)

    def stream_response(self, *a, **kw):
        raise NotImplementedError


def run(coro):
    return asyncio.run(coro)


def test_tools_listed():
    async def go():
        async with server(orders_cmd()) as o, server(lens_cmd()) as l:
            return await o.list_tools(), await l.list_tools()
    orders, lens = run(go())
    assert sorted(t.name for t in orders) == ["fail", "note", "orders", "orders_typed", "slow", "two_blocks"]
    assert [t.name for t in lens] == ["lens_open"]
    assert "invoices.csv" in lens[0].description
    assert {"paths", "handle", "query"} <= set(lens[0].input_schema["properties"])


def test_results_reach_the_model_unchanged():
    want = direct(orders_cmd(), [("orders", {}), ("two_blocks", {}), ("orders_typed", {})])

    async def go():
        async with server(orders_cmd()) as s:
            out = [await invoke(s, n, {}) for n in ("orders", "two_blocks", "note", "fail")]
        async with server(orders_cmd(), use_structured_content=True) as s:
            out.append(await invoke(s, "orders_typed", {}))
        return out
    orders, two, note, fail, typed = run(go())
    assert texts(orders) == [want[0]["content"][0]["text"]]
    assert texts(orders)[0].startswith("Data is a CSV table of all 200 rows"), "rewritten as JDogo"
    assert texts(two) == [b["text"] for b in want[1]["content"]], "both blocks, in order"
    assert texts(note) == ["Orders are final after 30 days."]
    assert "The orders database is offline." in "\n".join(texts(fail))
    # use_structured_content=True: the model gets structuredContent, which the proxy does not rewrite
    assert want[2]["content"][0]["text"].startswith("Data is a CSV table"), "the text block is rewritten"
    assert json.loads(texts(typed)[0]) == want[2]["structuredContent"], "the model gets the JSON, not the JDogo"


def test_runner_gets_the_exact_balance():
    model = Scripted([
        lambda o: [("lens_open", {"paths": PATHS})],
        lambda o: [("lens_open", {"handle": handle_in("\n".join(texts(o[-1]))), "query": BALANCE_QUERY})],
        lambda o: "done",
    ])
    seen = {}

    async def go():
        async with server(lens_cmd()) as lens:
            agent = Agent(name="books", instructions="Answer from the tools.", mcp_servers=[lens], model=model)
            result = await Runner.run(agent, "How much is still owed?", run_config=RunConfig(tracing_disabled=True))
            seen["outputs"] = [i.output for i in result.new_items if i.type == "tool_call_output_item"]
            return result.final_output
    assert run(go()) == "done"
    got = answer_json(texts(seen["outputs"][-1])[0])
    assert Decimal(str(got["value"])) == expected_balance()
    assert got["verified"] == "passed"


def test_the_default_session_timeout_is_5_seconds():
    async def go():
        async with MCPServerStdio({"command": orders_cmd()[0], "args": orders_cmd()[1:]}) as s:  # the defaults
            short = await invoke(s, "slow", {"ms": 6500})
            await asyncio.sleep(2)  # let the late reply arrive before closing
        async with server(orders_cmd(), client_session_timeout_seconds=20) as s:
            ok = await invoke(s, "slow", {"ms": 6500})
        return short, ok
    short, ok = run(go())
    # past the timeout the model is told only that the tool failed, not that it timed out
    assert texts(short) == ["An error occurred while running the tool."], texts(short)
    assert texts(ok) == ["done after 6500 ms"]


@pytest.mark.skipif(not Path("/proc").is_dir(), reason="reads /proc")
def test_closing_the_server_stops_proxy_and_server():
    tmp = Path(tempfile.mkdtemp(prefix=f"jdogo-exit-oa-{uuid.uuid4().hex[:8]}-"))
    copy = tmp / "demo_server.js"
    shutil.copy(DEMO_SERVER, copy)

    async def go():
        async with server(orders_cmd(copy)) as s:
            await invoke(s, "note", {})
            return pids_with(str(copy))
    assert len(run(go())) >= 2
    deadline = time.time() + 20
    while pids_with(str(copy)) and time.time() < deadline:
        time.sleep(0.1)
    assert pids_with(str(copy)) == []
    shutil.rmtree(tmp)
