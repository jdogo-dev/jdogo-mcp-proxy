"""LlamaIndex tools over an MCP session that stays open, giving the model each result's text blocks.

McpToolSpec's tools return the MCP CallToolResult, which the model then reads as its Python repr
("meta=None content=[TextContent(type='text', text='...')] structured_content=... is_error=..."): the wrapper and
escapes around the text, a structuredContent copy of the whole result when the server sends one, and errors that look
like answers. text_tools() gives the model the text blocks as they came, and raises for an error result.
"""
from llama_index.core.tools import FunctionTool
from llama_index.tools.mcp import McpToolSpec
from mcp import ClientSession


class MCPToolError(Exception):
    """An MCP error result (isError): its text."""


def result_text(result) -> str:
    text = "\n".join(c.text for c in result.content if c.type == "text")
    if result.is_error:
        raise MCPToolError(text)
    return text


async def text_tools(session: ClientSession) -> list[FunctionTool]:
    """FunctionTools for every tool of an open MCP session (so handles last between calls), returning text."""
    tools = await McpToolSpec(session).to_tool_list_async()

    def wrap(tool: FunctionTool) -> FunctionTool:
        async def call(**kwargs):
            return result_text(await tool.async_fn(**kwargs))
        return FunctionTool.from_defaults(async_fn=call, tool_metadata=tool.metadata)
    return [wrap(t) for t in tools]
