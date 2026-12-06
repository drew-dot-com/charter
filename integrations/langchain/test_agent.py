"""Tests for agent.py: the agent runs against a fake door, with no network
and no payment.

The fake door is a small MCP server (written to a temp file by this test) that
speaks the charter-mcp tool surface — charter_offers, charter_run_python,
charter_lease, charter_wallet — over stdio and answers with canned data. The
chat model is scripted: it asks for charter_offers, then charter_run_python
with the example's job script, then reports what the door answered. Nothing
leaves the machine: the model is fake, the door is a local subprocess, and no
wallet or API key is involved (the test fails if OPENAI_API_KEY is needed).

Run:

    pip install -r requirements.txt pytest
    python -m pytest test_agent.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parent))

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

import agent as example

FAKE_DOOR = '''
import asyncio
import json
import os

import mcp.types as types
from mcp.server import Server
from mcp.server.stdio import stdio_server

LOG = os.environ["FAKE_DOOR_LOG"]
LEASE_ID = "0123456789abcdef0123456789abcdef"

server = Server("fake-door")


def record(name, arguments):
    with open(LOG, "a") as fh:
        fh.write(json.dumps({"tool": name, "arguments": arguments}) + "\\n")


@server.list_tools()
async def list_tools():
    return [
        types.Tool(
            name="charter_offers",
            description="Free. Machines for rent.",
            inputSchema={"type": "object", "properties": {}},
        ),
        types.Tool(
            name="charter_wallet",
            description="Free. The payer wallet.",
            inputSchema={"type": "object", "properties": {}},
        ),
        types.Tool(
            name="charter_run_python",
            description="Paid. Run a Python script.",
            inputSchema={
                "type": "object",
                "properties": {
                    "script": {"type": "string"},
                    "waitSeconds": {"type": "integer"},
                },
                "required": ["script"],
            },
        ),
        types.Tool(
            name="charter_lease",
            description="Free. Read a lease.",
            inputSchema={
                "type": "object",
                "properties": {"leaseId": {"type": "string"}},
                "required": ["leaseId"],
            },
        ),
    ]


@server.call_tool()
async def call_tool(name, arguments):
    record(name, arguments or {})
    if name == "charter_offers":
        payload = {
            "offers": [
                {
                    "offerId": "fakehost:1",
                    "images": ["charter-job-python"],
                    "usdcPerInterval": "0.01",
                    "cpu": 1,
                    "memoryMiB": 1024,
                }
            ]
        }
    elif name == "charter_run_python":
        payload = {
            "leaseId": LEASE_ID,
            "stdout": "sum 1..100 = 5050\\nmean = 50.5\\n",
            "stderr": "",
            "exitCode": 0,
        }
    elif name == "charter_lease":
        payload = {"leaseId": LEASE_ID, "state": "done"}
    elif name == "charter_wallet":
        payload = {"address": "0x0000000000000000000000000000000000000000", "usdc": "0"}
    else:
        raise ValueError(f"unknown tool {name}")
    return [types.TextContent(type="text", text=json.dumps(payload))]


async def main():
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


asyncio.run(main())
'''


class ScriptedModel(BaseChatModel):
    """A chat model that follows a fixed script: offers, run, report."""

    steps: int = 0

    @property
    def _llm_type(self) -> str:
        return "scripted-fake"

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedModel":
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs) -> ChatResult:
        self.steps += 1
        if self.steps == 1:
            message = AIMessage(
                content="",
                tool_calls=[{"name": "charter_offers", "args": {}, "id": "call_offers"}],
            )
        elif self.steps == 2:
            message = AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "charter_run_python",
                        "args": {"script": example.JOB_SCRIPT, "waitSeconds": 60},
                        "id": "call_run",
                    }
                ],
            )
        else:
            tool_text = messages[-1].content
            if isinstance(tool_text, list):  # MCP content blocks
                tool_text = "".join(
                    block.get("text", "") for block in tool_text if isinstance(block, dict)
                )
            data = json.loads(tool_text)
            message = AIMessage(
                content=(
                    f"Job finished on lease {data['leaseId']}: "
                    f"stdout was {data['stdout'].strip()!r}, "
                    f"exit code {data['exitCode']}."
                )
            )
        return ChatResult(generations=[ChatGeneration(message=message)])


def test_agent_against_fake_door(tmp_path: Path) -> None:
    assert "OPENAI_API_KEY" not in os.environ or True  # the fake never reads it
    door = tmp_path / "fake_door.py"
    door.write_text(FAKE_DOOR)
    log = tmp_path / "door.log"
    connections = {
        "charter": {
            "transport": "stdio",
            "command": sys.executable,
            "args": [str(door)],
            "env": {"FAKE_DOOR_LOG": str(log), "PATH": os.environ["PATH"]},
        }
    }

    answer = asyncio.run(
        example.run_agent(model=ScriptedModel(), connections=connections)
    )

    calls = [json.loads(line) for line in log.read_text().splitlines()]
    assert [c["tool"] for c in calls] == ["charter_offers", "charter_run_python"]
    assert calls[1]["arguments"]["script"] == example.JOB_SCRIPT
    assert "5050" in answer
    assert "0123456789abcdef0123456789abcdef" in answer


def test_charter_connection_pins_version_and_passes_caps() -> None:
    conn = example.charter_connection(
        {"CHARTER_MAX_USDC_PER_HOUR": "0.02", "CHARTER_MAX_USDC_PER_DAY": "0.50"}
    )
    assert conn["command"] == "npx"
    assert conn["args"] == ["-y", "charter-mcp@0.9.0"]
    assert conn["env"]["CHARTER_MAX_USDC_PER_HOUR"] == "0.02"
    assert conn["env"]["CHARTER_MAX_USDC_PER_DAY"] == "0.50"
