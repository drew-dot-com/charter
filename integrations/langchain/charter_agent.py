#!/usr/bin/env python3
"""A LangChain agent that rents a machine from Charter and runs Python on it.

Charter sells short leases on small machines. Its MCP server, charter-mcp, exposes them as
tools, and langchain-mcp-adapters turns those tools into LangChain tools under their own names:

    free:  charter_wallet, charter_offers, charter_lease, charter_receipt
    paid:  charter_run_python (one interval of a machine), charter_fetch_pages, charter_rent_home, charter_extend

The agent reads the offers (free), runs a script with charter_run_python (one paid call) and
quotes the lease id and the script's output back. Every tool call goes through SpendCap, a
LangChain agent middleware that counts the paid calls of the run and answers any call past
--max-paid-calls itself: the tool is never run, charter-mcp is never asked, nothing is paid.
charter-mcp keeps two more caps on its own wallet, CHARTER_MAX_USDC_PER_HOUR and
CHARTER_MAX_USDC_PER_DAY (see README.md).

Pinned versions, in integrations/langchain/requirements.txt:
    langchain==1.5.2  langgraph==1.2.25  langchain-mcp-adapters==0.3.2  mcp==1.30.0
    langchain-openai==1.8.7 (the default chat model; any model with tool calling works, see --model)

    CHARTER_DOOR_URL=https://the-door CHARTER_MCP_KEY_FILE=./charter.key \\
        python integrations/langchain/charter_agent.py "print the primes below 1000"

The key file holds 0x and 64 hex digits. Nothing here prints it.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import shlex
import sys
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, ToolCallRequest
from langchain.chat_models import init_chat_model
from langchain_core.messages import AnyMessage, ToolMessage
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_mcp_adapters.tools import load_mcp_tools

# Tools charter-mcp answers without paying; every other tool counts as a paid call.
FREE_TOOLS = frozenset({"charter_wallet", "charter_offers", "charter_lease", "charter_receipt"})
# The tools this agent is given.
USED_TOOLS = ("charter_wallet", "charter_offers", "charter_lease", "charter_run_python")

DEFAULT_MCP = "npx -y charter-mcp"
DEFAULT_MODEL = "openai:gpt-4.1-mini"

SYSTEM_PROMPT = """You rent machines from Charter through its MCP tools, under their own names.
- charter_offers is free and lists the machines and their prices: call it before paying.
- charter_run_python costs one interval of a machine (the price is in charter_offers). Pass the whole
  script as `script`. Its answer is JSON: lease.leaseId names the lease, rented.paidUsdc is what it cost,
  and output.stdout, output.stderr and output.exitCode are what the script printed.
- Quote the script's stdout and the lease id in your answer. Never say a script ran unless its output
  came back, and never make up output.
- If a paid tool answers with a refusal, tell the user why and stop; do not try again."""


class SpendCap(AgentMiddleware):  # type: ignore[type-arg]
    """Caps the paid calls of one run.

    A call of a tool that is not in FREE_TOOLS counts as paid. Once the cap is used up, the call is
    answered here with a ToolMessage and the tool is never run, so charter-mcp is not asked and
    nothing is paid. `paid_calls` counts the calls let through; `refused` lists the names refused."""

    def __init__(self, max_paid_calls: int) -> None:
        super().__init__()
        self.max_paid_calls = max_paid_calls
        self.paid_calls = 0
        self.refused: list[str] = []

    def _admit(self, name: str) -> str | None:
        """Nothing when the call may go on; the refusal text when it may not."""
        if name in FREE_TOOLS:
            return None
        if self.paid_calls >= self.max_paid_calls:
            self.refused.append(name)
            return f"{name} was not run: this run's budget of {self.max_paid_calls} paid call(s) is used up. Nothing was paid for this call."
        self.paid_calls += 1
        return None

    def wrap_tool_call(
        self, request: ToolCallRequest, handler: Callable[[ToolCallRequest], ToolMessage]
    ) -> ToolMessage:
        refusal = self._admit(request.tool_call["name"])
        if refusal is not None:
            return ToolMessage(content=refusal, name=request.tool_call["name"], tool_call_id=request.tool_call["id"], status="error")
        return handler(request)

    async def awrap_tool_call(
        self, request: ToolCallRequest, handler: Callable[[ToolCallRequest], Awaitable[ToolMessage]]
    ) -> ToolMessage:
        refusal = self._admit(request.tool_call["name"])
        if refusal is not None:
            return ToolMessage(content=refusal, name=request.tool_call["name"], tool_call_id=request.tool_call["id"], status="error")
        return await handler(request)


def charter_env() -> dict[str, str]:
    """The CHARTER_* settings of this process, to hand to charter-mcp: its stdio transport does not inherit them."""
    return {k: v for k, v in os.environ.items() if k.startswith("CHARTER_")}


def charter_connection(command: str = DEFAULT_MCP, env: dict[str, str] | None = None) -> dict[str, Any]:
    """A stdio connection to charter-mcp, in the form MultiServerMCPClient takes."""
    argv = shlex.split(command)
    return {"transport": "stdio", "command": argv[0], "args": argv[1:], "env": {**charter_env(), **(env or {})}}


def text_of(message: AnyMessage) -> str:
    content = message.content
    if isinstance(content, str):
        return content
    return "".join(part if isinstance(part, str) else str(part.get("text", "")) for part in content)


async def run(
    task: str,
    model: str | BaseChatModel,
    *,
    command: str = DEFAULT_MCP,
    env: dict[str, str] | None = None,
    max_paid_calls: int = 1,
    tools: Sequence[str] = USED_TOOLS,
) -> dict[str, Any]:
    """Run the agent on `task` against one charter-mcp started with `command`; return its answer and what was paid."""
    cap = SpendCap(max_paid_calls)
    if isinstance(model, str):
        model = init_chat_model(model)
    client = MultiServerMCPClient({"charter": charter_connection(command, env)})
    async with client.session("charter") as session:  # one charter-mcp for the whole run
        given = [tool for tool in await load_mcp_tools(session) if tool.name in tools]
        agent = create_agent(model, given, system_prompt=SYSTEM_PROMPT, middleware=[cap])
        result = await agent.ainvoke({"messages": [{"role": "user", "content": task}]}, config={"recursion_limit": 6 * (max_paid_calls + 2)})
    return {"answer": text_of(result["messages"][-1]), "paid_calls": cap.paid_calls, "refused": cap.refused}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="A LangChain agent that rents from Charter and runs Python on the machine.")
    parser.add_argument("task", help="what to do on a rented machine, in plain words")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="langchain init_chat_model spec, provider:model (default: %(default)s)")
    parser.add_argument("--charter-mcp", default=DEFAULT_MCP, help="the command that starts charter-mcp over stdio (default: %(default)s)")
    parser.add_argument("--max-paid-calls", type=int, default=1, help="paid calls this run may make (default: %(default)s)")
    args = parser.parse_args(argv)
    try:
        report = asyncio.run(run(args.task, args.model, command=args.charter_mcp, max_paid_calls=args.max_paid_calls))
    except KeyboardInterrupt:
        return 130
    print(report["answer"])
    print(json.dumps({"paid_calls": report["paid_calls"], "refused": report["refused"]}), file=sys.stderr)
    return 1 if report["refused"] else 0


if __name__ == "__main__":
    sys.exit(main())
