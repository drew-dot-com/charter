"""A LangGraph agent that rents Charter compute through charter-mcp.

The agent uses LangChain's MCP adapters (`langchain-mcp-adapters`) to load the
tools of `charter-mcp` — Charter's MCP server — so it needs no custom payment
code: charter-mcp holds the wallet, enforces the spend caps and pays the door
in USDC on Base over x402.

What the agent does, in order:

1. `charter_offers` (free) — list the machines for rent and their prices.
2. `charter_run_python` (paid) — run one small Python job on a rented machine.
3. Reads the result; if the job is still running when the wait ends, it polls
   `charter_lease` (free) until the output is there.

Run it:

    pip install -r requirements.txt
    export OPENAI_API_KEY=...          # any LangChain chat model works; see below
    python agent.py

The first run starts charter-mcp, which creates its wallet key on first use.
Call `charter_wallet` (or `npx -y charter-mcp@0.9.0 wallet`) to see the address
to fund. Nothing is spent before the paid call, and charter-mcp refuses any
call over its caps (CHARTER_MAX_USDC_PER_HOUR / CHARTER_MAX_USDC_PER_DAY).
"""

from __future__ import annotations

import asyncio
import os
import sys
from typing import Any

from langchain_mcp_adapters.client import MultiServerMCPClient
from langgraph.prebuilt import create_react_agent

# Pin the charter-mcp release this example is written and tested against.
CHARTER_MCP_PACKAGE = "charter-mcp@0.9.0"

# The only Charter tools this example lets the model touch. charter-mcp also
# exposes paid tools that rent homes and fetch pages; they stay out of reach.
ALLOWED_TOOLS = ("charter_offers", "charter_run_python", "charter_lease", "charter_wallet")

# The Python job the agent runs on the rented machine. The job image has
# NumPy and no network; the script must stay under 8 KiB.
JOB_SCRIPT = """\
import numpy as np

a = np.arange(1, 101)
print("sum 1..100 =", int(a.sum()))
print("mean =", float(a.mean()))
"""

TASK = (
    "You rent compute on Charter through the charter-mcp tools.\n"
    "1. Call charter_offers and note the cheapest machine that runs the "
    "charter-job-python image and its price per interval.\n"
    "2. Call charter_run_python with exactly this script:\n\n"
    f"```python\n{JOB_SCRIPT}```\n\n"
    "3. If charter_run_python returns a leaseId without the job output, call "
    "charter_lease with that leaseId until the job is done.\n"
    "4. Report: the offer you picked and its price, the job's stdout, stderr "
    "and exit code, and the lease id if one was returned. Do not call any "
    "other paid tool."
)


def charter_connection(env: dict[str, str] | None = None) -> dict[str, Any]:
    """The stdio connection dict for charter-mcp, in LangChain MCP terms."""
    merged = dict(os.environ)
    if env:
        merged.update(env)
    # charter-mcp reads its spend caps and wallet settings from the
    # environment; pass through only what it understands plus the basics it
    # needs to run under npx.
    keep = (
        "PATH",
        "HOME",
        "CHARTER_MAX_USDC_PER_HOUR",
        "CHARTER_MAX_USDC_PER_DAY",
        "CHARTER_DOOR_URL",
        "CHARTER_MCP_KEY_FILE",
        "CHARTER_BASE_RPC",
    )
    return {
        "transport": "stdio",
        "command": "npx",
        "args": ["-y", CHARTER_MCP_PACKAGE],
        "env": {k: merged[k] for k in keep if k in merged},
    }


def default_model() -> Any:
    """The chat model for a real run. Swap in any LangChain chat model."""
    from langchain_openai import ChatOpenAI

    return ChatOpenAI(
        model=os.environ.get("CHARTER_EXAMPLE_MODEL", "gpt-4o-mini"),
        temperature=0,
    )


async def build_agent(model: Any, connections: dict[str, Any]) -> Any:
    """Load the Charter tools through the MCP adapters and build the graph."""
    client = MultiServerMCPClient(connections)
    tools = [t for t in await client.get_tools() if t.name in ALLOWED_TOOLS]
    missing = set(ALLOWED_TOOLS) - {t.name for t in tools}
    if missing:
        raise RuntimeError(f"charter-mcp did not offer these tools: {sorted(missing)}")
    return create_react_agent(model, tools)


async def run_agent(
    model: Any | None = None,
    connections: dict[str, Any] | None = None,
    task: str = TASK,
) -> str:
    """Run the agent on `task` and return its final message text."""
    agent = await build_agent(
        model if model is not None else default_model(),
        connections if connections is not None else {"charter": charter_connection()},
    )
    result = await agent.ainvoke(
        {"messages": [{"role": "user", "content": task}]},
        config={"recursion_limit": 12},
    )
    return result["messages"][-1].content


def main() -> None:
    if not os.environ.get("OPENAI_API_KEY"):
        print(
            "Set OPENAI_API_KEY first (or edit default_model() to another "
            "LangChain chat model).",
            file=sys.stderr,
        )
        raise SystemExit(2)
    print(asyncio.run(run_agent()))


if __name__ == "__main__":
    main()
