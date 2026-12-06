"""CrewAI: an agent that fetches pages on a rented Charter machine and summarizes them.

Charter's tools come from `charter-mcp`, the MCP server every Charter client uses. This module
starts it over stdio, hands four of its tools to one CrewAI agent, and caps what the crew may
pay: `CHARTER_MAX_USDC_PER_HOUR` and `CHARTER_MAX_USDC_PER_DAY` are charter-mcp's own caps,
and a CrewAI `before_tool_call` hook (class:`CharterBudget`) refuses a second paid call in the
same run before anything reaches charter-mcp.

    python charter_crew.py https://example.com https://www.iana.org/help/example-domains

Nothing here reads the wallet key or signs anything: charter-mcp holds the key, and pays only
when a paid tool is called. See README.md.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import sys
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Any

from crewai import Agent, Crew, LLM, Process, Task
from crewai.hooks import ToolCallHookContext, before_tool_call, unregister_before_tool_call_hook
from crewai.mcp import MCPServerStdio, create_static_tool_filter

FREE_TOOLS = ("charter_wallet", "charter_offers", "charter_lease")
PAID_TOOLS = ("charter_fetch_pages",)
TOOLS = FREE_TOOLS + PAID_TOOLS
MAX_URLS = 5  # charter-mcp's own limit per charter_fetch_pages call


def charter_tool_name(crewai_name: str) -> str | None:
    """The Charter tool behind a tool name as CrewAI shows it to the model.

    CrewAI prefixes every MCP tool with its server's name (the command, made safe for a function
    name): `npx -y charter-mcp` serves `charter_fetch_pages` as `npx_y_charter_mcp_charter_fetch_pages`.
    """
    for tool in TOOLS:
        if crewai_name == tool or crewai_name.endswith("_" + tool):
            return tool
    return None


PROMPT = """Fetch these pages in one call to the Charter fetch tool (charter_fetch_pages; CrewAI prefixes its name with the server's, and one call pays for all of them while a second call pays again), then summarize each page in at most three sentences for a reader who has not seen it:

{urls}

If an answer says the job is still running, call charter_lease with that leaseId (it is free) instead of fetching again. If a page errored, say so instead of guessing. End with the leaseId."""


def charter_server(
    command: str | None = None,
    env: dict[str, str] | None = None,
    tools: Sequence[str] = TOOLS,
) -> MCPServerStdio:
    """The `charter-mcp` server as a CrewAI MCP config, exposing `tools` and nothing else.

    `command` defaults to `$CHARTER_MCP`, then `npx -y charter-mcp` (downloaded on first use).
    `env` defaults to every `CHARTER_*` variable of this process: CrewAI's stdio transport does
    not inherit the shell's environment, so the caps and the door must be passed by hand.
    """
    parts = shlex.split(command or os.environ.get("CHARTER_MCP") or "npx -y charter-mcp")
    return MCPServerStdio(
        command=parts[0],
        args=parts[1:],
        env=dict(env if env is not None else {k: v for k, v in os.environ.items() if k.startswith("CHARTER_")}),
        tool_filter=create_static_tool_filter(allowed_tool_names=list(tools)),
    )


class CharterBudget:
    """A CrewAI `before_tool_call` hook: at most `max_paid_calls` paid Charter calls per run.

    Each paid call rents a machine for at least one interval, so the cap counts calls. Over the
    cap the hook returns False; CrewAI then answers the model with "Tool execution blocked by
    hook. Tool: <the tool's name as CrewAI shows it>" and charter-mcp is never asked, so nothing
    is paid. The agent is also told, in its goal, to fetch every page in one call.
    """

    def __init__(self, max_paid_calls: int = 1) -> None:
        if max_paid_calls < 0:
            raise ValueError("max_paid_calls must be zero or more")
        self.max_paid_calls = max_paid_calls
        self.paid_calls = 0
        self.refused: list[str] = []

    def __call__(self, context: ToolCallHookContext) -> bool | None:
        tool = charter_tool_name(context.tool_name)
        if tool not in PAID_TOOLS:
            return None
        self.paid_calls += 1
        if self.paid_calls > self.max_paid_calls:
            self.refused.append(tool)
            return False
        return None


@contextmanager
def charter_budget(max_paid_calls: int = 1) -> Iterator[CharterBudget]:
    """Install the budget hook for the crew runs made inside the block, then remove it."""
    budget = CharterBudget(max_paid_calls)
    hook = before_tool_call()(budget)  # every tool call: the budget tells Charter's by name
    try:
        yield budget
    finally:
        unregister_before_tool_call_hook(hook)


def fetch_agent(server: MCPServerStdio, llm: LLM | None = None, max_iter: int = 5) -> Agent:
    """One agent with Charter's tools: it fetches the pages, reads the answer, and summarizes."""
    return Agent(
        role="Charter page fetcher and summarizer",
        goal=(
            "Fetch each requested page with charter_fetch_pages and summarize what came back. "
            "You pay per rented machine, so all pages go in one call and a second paid call is never made."
        ),
        backstory=(
            "You work for someone who pays for every machine Charter rents them. You read the tool's "
            "whole answer before speaking, quote a page only from what it returned, and say plainly "
            "when a page failed or a lease is still running."
        ),
        mcps=[server],
        llm=llm,
        max_iter=max_iter,
        verbose=False,
    )


def summarize_crew(
    urls: Sequence[str],
    server: MCPServerStdio | None = None,
    llm: LLM | None = None,
    max_iter: int = 5,
) -> Crew:
    """A crew of one agent and one task: fetch `urls` (one to five) through Charter and summarize them."""
    if not 1 <= len(urls) <= MAX_URLS:
        raise ValueError(f"charter_fetch_pages takes one to {MAX_URLS} urls; got {len(urls)}")
    agent = fetch_agent(server if server is not None else charter_server(), llm=llm, max_iter=max_iter)
    task = Task(
        description=PROMPT.format(urls="\n".join(f"- {u}" for u in urls)),
        expected_output="A short summary per page, each under its URL, then the leaseId.",
        agent=agent,
    )
    return Crew(agents=[agent], tasks=[task], process=Process.sequential, verbose=False)


def run(urls: Sequence[str], model: str | None = None, max_paid_calls: int = 1, max_iter: int = 5) -> dict[str, Any]:
    """Run the crew and return its summary with the budget's account of paid and refused calls."""
    llm = LLM(model=model) if model else None
    with charter_budget(max_paid_calls) as budget:
        result = summarize_crew(urls, llm=llm, max_iter=max_iter).kickoff()
    return {"summary": result.raw, "paid_calls": budget.paid_calls - len(budget.refused), "refused": budget.refused}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch pages on a rented Charter machine with CrewAI and summarize them.")
    parser.add_argument("urls", nargs="+", help=f"one to {MAX_URLS} http or https URLs")
    parser.add_argument("--model", default=os.environ.get("MODEL"), help="a CrewAI/LiteLLM model string, e.g. openai/gpt-4o-mini or ollama/llama3.1 (default: CrewAI's own)")
    parser.add_argument("--max-paid-calls", type=int, default=1, help="the most charter_fetch_pages calls this run may make (default 1; 0 pays nothing)")
    parser.add_argument("--max-iter", type=int, default=5, help="the most model turns this run may take (default 5)")
    args = parser.parse_args(argv)
    caps = {k: os.environ[k] for k in ("CHARTER_MAX_USDC_PER_HOUR", "CHARTER_MAX_USDC_PER_DAY") if k in os.environ}
    if caps:
        print("caps:", json.dumps(caps), file=sys.stderr)
    report = run(args.urls, model=args.model, max_paid_calls=args.max_paid_calls, max_iter=args.max_iter)
    print(report["summary"])
    print(f"\npaid calls: {report['paid_calls']}; refused by the budget: {len(report['refused'])}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
