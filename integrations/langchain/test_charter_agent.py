"""The LangChain agent runs for real against a Charter door in memory: no network, no payment, no model.

charter-mcp is the server in this repository (mcp/src/main.ts over stdio, started by langchain-mcp-adapters).
The door is a local http server that rents the Python job and hands back one canned output part. The chat
model is a scripted BaseChatModel that asks for charter_offers and charter_run_python and then answers
from what the tools sent back, so what the agent learned is read from the messages it was given. The
wallet key is a throwaway in a temporary directory (CONTRIBUTING.md: never a real key).

Run it from the repository root with a Python that has integrations/langchain/requirements.txt and this
repository's node dependencies installed:

    python -m unittest integrations/langchain/test_charter_agent.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import charter_agent  # noqa: E402
from langchain_core.language_models.chat_models import BaseChatModel  # noqa: E402
from langchain_core.messages import AIMessage, AnyMessage, BaseMessage, ToolMessage  # noqa: E402
from langchain_core.outputs import ChatGeneration, ChatResult  # noqa: E402
from pydantic import Field  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
PAY_TO = "0x" + "11" * 20
LEASE_ID = re.compile(r"[0-9a-f]{32}")
SCRIPT = "print('primes below 20:', [p for p in range(2, 20) if all(p % k for k in range(2, p))])"
STDOUT = "primes below 20: [2, 3, 5, 7, 11, 13, 17, 19]\n"


class Door:
    """A Charter door in memory: it rents the Python job and hands back one canned output part."""

    def __init__(self, stdout: str = STDOUT) -> None:
        self.requests: list[dict[str, Any]] = []
        self.leases: dict[str, dict[str, Any]] = {}
        self.stdout = stdout
        door = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: Any) -> None:
                pass

            def do_GET(self) -> None:
                door.handle("GET", self.path, "", self.reply)

            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
                door.handle("POST", self.path, body, self.reply)

            def reply(self, status: int, payload: Any) -> None:
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def handle(self, method: str, path: str, body: str, reply: Any) -> None:
        self.requests.append({"method": method, "path": path, "body": body})
        if method == "GET" and path == "/v1/door":
            return reply(200, {"payTo": PAY_TO, "network": "eip155:8453"})
        if method == "GET" and path == "/v1/offers":
            offer = {"offerId": "offer-1", "tickPrice": "1000", "intervalSeconds": 3600, "images": ["charter-job-python", "charter-job-fetch", "charter-home"], "home": {"free": 1}, "record": {"funding": "ok"}}
            return reply(200, [offer])
        if method == "POST" and path == "/v1/rent":
            job = json.loads(body)
            lease_id = secrets.token_hex(16)
            known = {"leaseId": lease_id, "state": "done", "paidIntervals": 1, "paidThrough": int(time.time() * 1000) + 3_600_000, "outputParts": 1, "job": job}
            self.leases[lease_id] = known
            return reply(200, {"leaseId": lease_id, "paidThrough": known["paidThrough"]})
        if method == "GET" and LEASE_ID.fullmatch(path.removeprefix("/v1/leases/")):
            lease_id = path.removeprefix("/v1/leases/")
            known = self.leases.get(lease_id)
            return reply(200, {"lease": known, "offer": {"tickPrice": "1000"}, "stopped": False}) if known else reply(404, {"error": "unknown lease"})
        part = re.fullmatch(r"/v1/leases/([0-9a-f]{32})/output/(\d+)", path)
        if method == "GET" and part and part.group(1) in self.leases:
            output = {"kind": "python", "exitCode": 0, "stdout": self.stdout, "stderr": "", "seconds": 0.4}
            return reply(200, {"data": base64.b64encode(json.dumps(output).encode()).decode()})
        return reply(404, {"error": "no such route"})

    def rents(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/v1/rent"]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def call(name: str, args: dict[str, Any], call_id: str) -> AIMessage:
    return AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": call_id, "type": "tool_call"}])


def tool_message(messages: list[AnyMessage], call_id: str) -> ToolMessage:
    hits = [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == call_id]
    assert hits, f"no tool message for {call_id}"
    return hits[-1]


def text_of(message: AnyMessage) -> str:
    content = message.content
    return content if isinstance(content, str) else "".join(str(part.get("text", "")) for part in content if isinstance(part, dict))


def answer_from_stdout() -> Any:
    """The scripted final answer: the script's stdout and the lease, read from what charter_run_python sent back."""

    def answer(messages: list[AnyMessage], tools: list[Any]) -> str:
        result = json.loads(text_of(tool_message(messages, "c2")))
        return f"{result['output']['stdout'].strip()} (lease {result['lease']['leaseId']}, exit {result['output']['exitCode']}, {result['rented']['paidUsdc']} USDC)"

    return answer


class Scripted(BaseChatModel):
    """A chat model with no network: each turn it plays the next item of its script, the last one over and over.

    An item is an AIMessage, a string (a plain answer) or a callable taking the messages so far and the tools
    offered, and returning an AIMessage or a string. Every turn's messages are kept in `seen`."""

    script: list[Any]
    seen: list[list[AnyMessage]] = Field(default_factory=list)
    offered: list[list[str]] = Field(default_factory=list)

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: list[Any], **kwargs: Any) -> Any:
        self.offered.append([t.name if hasattr(t, "name") else t["function"]["name"] for t in tools])
        return self.bind(tools=tools, **kwargs)

    def _generate(self, messages: list[BaseMessage], stop: list[str] | None = None, run_manager: Any = None, **kwargs: Any) -> ChatResult:
        self.seen.append(list(messages))
        step = self.script.pop(0) if len(self.script) > 1 else self.script[0]
        answer = step(list(messages), kwargs.get("tools", [])) if callable(step) else step
        message = answer if isinstance(answer, AIMessage) else AIMessage(content=str(answer))
        return ChatResult(generations=[ChatGeneration(message=message)])


class LangChainAgentTest(unittest.TestCase):
    def setUp(self) -> None:
        self.here = os.getcwd()
        os.chdir(ROOT)  # `--import tsx` resolves from the working directory
        self.dir = Path(tempfile.mkdtemp(prefix="charter-langchain-"))
        self.key_file = self.dir / "test.key"
        self.key_file.write_text("0x" + secrets.token_hex(32))
        self.key_file.chmod(0o600)
        self.door = Door()

    def tearDown(self) -> None:
        self.door.close()
        shutil.rmtree(self.dir, ignore_errors=True)
        os.chdir(self.here)

    def env(self, **more: str) -> dict[str, str]:
        return {
            "CHARTER_DOOR_URL": self.door.url,
            "CHARTER_MCP_KEY_FILE": str(self.key_file),
            "CHARTER_MCP_SPEND_FILE": str(self.dir / "spend.json"),
            "CHARTER_MCP_NO_NEW_KEY": "1",
            **more,
        }

    def run_agent(self, model: Scripted, *, max_paid_calls: int = 1, env: dict[str, str] | None = None) -> dict[str, Any]:
        return asyncio.run(charter_agent.run("run my script", model, command="node --import tsx mcp/src/main.ts", env=env or self.env(), max_paid_calls=max_paid_calls))

    def test_the_agent_reads_the_offers_runs_python_once_and_quotes_the_lease_and_its_output(self) -> None:
        model = Scripted(script=[call("charter_offers", {}, "c0"), call("charter_run_python", {"script": SCRIPT, "waitSeconds": 20}, "c2"), answer_from_stdout()])
        report = self.run_agent(model)

        self.assertEqual(report["paid_calls"], 1)
        self.assertEqual(report["refused"], [])
        # The agent was given the Charter tools under their own names.
        self.assertEqual(sorted(model.offered[0]), sorted(charter_agent.USED_TOOLS))
        # One rent, for the script: one paid call.
        self.assertEqual([json.loads(r["body"]) for r in self.door.rents()], [{"python": {"script": SCRIPT}, "offerId": "offer-1"}])
        lease_id = next(iter(self.door.leases))
        self.assertEqual(report["answer"], f"{STDOUT.strip()} (lease {lease_id}, exit 0, 0.001 USDC)")
        self.assertRegex(report["answer"], rf"lease {LEASE_ID.pattern}")

    def test_a_second_paid_call_in_the_same_run_is_refused_by_the_cap_before_charter_mcp_is_asked(self) -> None:
        second = call("charter_run_python", {"script": "print('again')"}, "c3")
        model = Scripted(script=[call("charter_run_python", {"script": SCRIPT}, "c2"), second, lambda messages, tools: "the budget stopped the second run"])
        report = self.run_agent(model)

        self.assertEqual(len(self.door.rents()), 1)
        self.assertEqual((report["paid_calls"], report["refused"]), (1, ["charter_run_python"]))
        refused = tool_message(model.seen[-1], "c3")
        self.assertEqual(refused.status, "error")
        self.assertEqual(text_of(refused), "charter_run_python was not run: this run's budget of 1 paid call(s) is used up. Nothing was paid for this call.")

    def test_nothing_is_paid_when_the_cap_is_zero(self) -> None:
        model = Scripted(script=[call("charter_run_python", {"script": SCRIPT}, "c2"), lambda messages, tools: "no budget, no run"])
        report = self.run_agent(model, max_paid_calls=0)

        self.assertEqual(self.door.rents(), [])
        self.assertEqual((report["paid_calls"], report["refused"]), (0, ["charter_run_python"]))

    def test_the_spend_cap_inside_charter_mcp_refuses_the_rent_and_nothing_is_paid(self) -> None:
        model = Scripted(script=[call("charter_run_python", {"script": SCRIPT}, "c2"), lambda messages, tools: text_of(tool_message(messages, "c2"))])
        report = self.run_agent(model, env=self.env(CHARTER_MAX_USDC_PER_HOUR="0.000001"))  # one interval costs 0.001 USDC here

        self.assertEqual(self.door.rents(), [])
        self.assertEqual(report["answer"], "Error: one interval costs 0.001 USDC, over this server's cap of 0.000001 (CHARTER_MAX_USDC_PER_HOUR). Nothing was paid.")

    def test_a_script_over_charter_mcp_s_limit_is_refused_before_any_rent(self) -> None:
        model = Scripted(script=[call("charter_run_python", {"script": "#" + "x" * 8192}, "c2"), lambda messages, tools: text_of(tool_message(messages, "c2"))])
        report = self.run_agent(model)

        # charter-mcp's schema stops it at the protocol, before the server's own 8192-byte check.
        self.assertEqual(self.door.rents(), [])
        self.assertEqual(report["answer"], "MCP error -32602: Input validation error: Invalid arguments for tool charter_run_python: Too big: expected string to have <=8192 characters at script")


if __name__ == "__main__":
    unittest.main()
