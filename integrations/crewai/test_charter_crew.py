"""The crew runs for real against a Charter door in memory: no network, no payment, no model.

charter-mcp is the server in this repository (mcp/src/main.ts over stdio, started by CrewAI's
MCP client). The door is a local http server that rents a fetch job and answers with a canned
output part. The model is a scripted BaseLLM that asks for charter_fetch_pages once and then
gives a fixed summary, so what the crew learned is read from the messages it was sent. The
wallet key is a throwaway in a temporary directory (CONTRIBUTING.md: never a real key).

Run it with a Python that has crewai and this repository's node dependencies installed:

    python -m unittest integrations/crewai/test_charter_crew.py
"""

from __future__ import annotations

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

os.environ.setdefault("OTEL_SDK_DISABLED", "true")  # no telemetry from the crew
os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")

from crewai import BaseLLM  # noqa: E402
from pydantic import Field  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import charter_crew  # noqa: E402

PAY_TO = "0x" + "11" * 20
PAGE_TEXT = "Example Domain. This domain is for use in illustrative examples in documents."
LEASE_ID = re.compile(r"^[0-9a-f]{32}$")


class ScriptedLLM(BaseLLM):
    """A model with no network: it answers with `script`, one item per call, the last one repeated."""

    model: str = "scripted"
    script: list[Any] = Field(default_factory=list)
    calls: list[dict[str, Any]] = Field(default_factory=list)

    def call(self, messages, tools=None, callbacks=None, available_functions=None, from_task=None, from_agent=None, **_: Any):
        self.calls.append({"messages": messages, "tools": tools})
        answer = self.script[min(len(self.calls), len(self.script)) - 1]
        # A callable answer is given the names the model is offered, as a model would see them.
        return answer([t["function"]["name"] for t in tools or []]) if callable(answer) else answer

    def supports_function_calling(self) -> bool:
        return True


def scripted(*answers: Any) -> ScriptedLLM:
    """A ScriptedLLM that answers with `answers` in order (the last one repeated)."""
    return ScriptedLLM(model="scripted", script=list(answers))


def tool_call(name: str, args: dict[str, Any]) -> list[dict[str, Any]]:
    return [{"id": f"call_{secrets.token_hex(4)}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]


def fetch_pages(urls: list[str]) -> Any:
    """A model answer that calls the Charter fetch tool, under the name CrewAI offers it."""
    return lambda offered: tool_call(next(n for n in offered if n.endswith("_charter_fetch_pages")), {"urls": urls, "waitSeconds": 20})


def charter_names(offered: list[str]) -> set[str]:
    """The Charter tool names behind the names CrewAI offered the model."""
    return {name for name in (charter_crew.charter_tool_name(n) for n in offered) if name}


class Door:
    """A Charter door in memory: it rents the fetch job and hands back one canned output part."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.leases: dict[str, dict[str, Any]] = {}
        door = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: Any) -> None:
                pass

            def do_GET(self) -> None:
                door.handle("GET", self.path, "", self.reply)

            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
                door.handle("POST", self.path, body, self.reply)

            def reply(self, status: int, payload: dict[str, Any]) -> None:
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
            return reply(200, [{"offerId": "offer-1", "tickPrice": "1000", "intervalSeconds": 3600, "images": ["charter-job-fetch", "charter-job-python", "charter-home"], "home": {"free": 1}, "record": {"funding": "ok"}}])
        if method == "POST" and path == "/v1/rent":
            job = json.loads(body)
            lease_id = secrets.token_hex(16)
            self.leases[lease_id] = {"leaseId": lease_id, "state": "done", "paidIntervals": 1, "paidThrough": int(time.time() * 1000) + 3_600_000, "outputParts": 1, "job": job}
            return reply(200, {"leaseId": lease_id, "paidThrough": self.leases[lease_id]["paidThrough"]})
        lease = LEASE_ID.match(path.removeprefix("/v1/leases/")) if path.startswith("/v1/leases/") else None
        if method == "GET" and lease and lease.group(0) == path.removeprefix("/v1/leases/"):
            known = self.leases.get(lease.group(0))
            return reply(200, {"lease": known, "offer": {"tickPrice": "1000"}, "stopped": False}) if known else reply(404, {"error": "unknown lease"})
        part = re.fullmatch(r"/v1/leases/([0-9a-f]{32})/output/(\d+)", path)
        if method == "GET" and part and part.group(1) in self.leases:
            job = self.leases[part.group(1)]["job"]
            pages = [{"url": u, "text": PAGE_TEXT if "example.com" in u else "", **({} if "example.com" in u else {"error": "net::ERR_NAME_NOT_RESOLVED"})} for u in job["urls"]]
            return reply(200, {"data": base64.b64encode(json.dumps({"pages": pages}).encode()).decode()})
        return reply(404, {"error": "no such route"})

    def rents(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/v1/rent"]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class CrewTest(unittest.TestCase):
    def setUp(self) -> None:
        self.here = os.getcwd()
        os.chdir(ROOT)  # `--import tsx` resolves from the working directory
        self.dir = Path(tempfile.mkdtemp(prefix="charter-crewai-"))
        self.key_file = self.dir / "test.key"
        self.key_file.write_text("0x" + secrets.token_hex(32))
        self.key_file.chmod(0o600)
        self.door = Door()

    def tearDown(self) -> None:
        self.door.close()
        shutil.rmtree(self.dir, ignore_errors=True)
        os.chdir(self.here)

    def server(self) -> Any:
        env = {
            "CHARTER_DOOR_URL": self.door.url,
            "CHARTER_MCP_KEY_FILE": str(self.key_file),
            "CHARTER_MCP_SPEND_FILE": str(self.dir / "spend.json"),
            "CHARTER_MCP_NO_NEW_KEY": "1",
        }
        return charter_crew.charter_server(command="node --import tsx mcp/src/main.ts", env=env)

    def test_the_agent_fetches_through_charter_once_and_summarizes_the_pages(self) -> None:
        urls = ["https://example.com/", "https://does-not-exist.example/"]
        llm = scripted(fetch_pages(urls), "SUMMARY: example.com is for illustrative examples; the other page did not resolve. leaseId in the answer.")
        with charter_crew.charter_budget(max_paid_calls=1) as budget:
            result = charter_crew.summarize_crew(urls, server=self.server(), llm=llm, max_iter=4).kickoff()

        self.assertEqual(result.raw, llm.script[1])
        self.assertEqual(budget.refused, [])
        # One rent, with both URLs in it: one call pays for every page.
        rents = self.door.rents()
        self.assertEqual(len(rents), 1, self.door.requests)
        self.assertEqual(json.loads(rents[0]["body"])["urls"], urls)
        self.assertTrue(any(r["path"].endswith("/output/0") for r in self.door.requests), "the finished job's output part was read")
        # The model was given the tool's answer and the fetched text, then the scripted summary.
        self.assertEqual(len(llm.calls), 2)
        sent = json.dumps([m for m in llm.calls[1]["messages"]], default=str)
        self.assertIn(PAGE_TEXT, sent)
        self.assertIn("ERR_NAME_NOT_RESOLVED", sent)
        self.assertIn(next(iter(self.door.leases)), sent)
        # The agent saw exactly the four Charter tools, under CrewAI's server-prefixed names.
        offered = [t["function"]["name"] for t in llm.calls[0]["tools"]]
        self.assertTrue(all(n.startswith("node_import_tsx_mcp_src_main_ts_") for n in offered), offered)
        self.assertEqual(charter_names(offered), set(charter_crew.TOOLS))

    def test_the_budget_refuses_a_second_paid_call_before_charter_mcp_is_asked_so_nothing_more_is_paid(self) -> None:
        urls = ["https://example.com/"]
        llm = scripted(fetch_pages(urls), fetch_pages(urls), "SUMMARY")
        with charter_crew.charter_budget(max_paid_calls=1) as budget:
            charter_crew.summarize_crew(urls, server=self.server(), llm=llm, max_iter=5).kickoff()

        self.assertEqual(len(self.door.rents()), 1, "the first fetch was paid; the second never reached charter-mcp")
        self.assertEqual(budget.refused, ["charter_fetch_pages"])
        self.assertEqual(budget.paid_calls, 1, "a refused call is not counted as paid")
        sent = json.dumps([m for m in llm.calls[2]["messages"]], default=str)
        self.assertIn("Tool execution blocked by hook. Tool: node_import_tsx_mcp_src_main_ts_charter_fetch_pages", sent)

    def test_with_max_paid_calls_zero_nothing_is_rented(self) -> None:
        urls = ["https://example.com/"]
        llm = scripted(fetch_pages(urls), "SUMMARY: nothing was fetched.")
        with charter_crew.charter_budget(max_paid_calls=0) as budget:
            charter_crew.summarize_crew(urls, server=self.server(), llm=llm, max_iter=3).kickoff()
        self.assertEqual(self.door.rents(), [])
        self.assertEqual(len(llm.calls), 2)
        self.assertEqual((budget.paid_calls, budget.refused), (0, ["charter_fetch_pages"]))

    def test_the_budget_counts_only_the_calls_it_let_through(self) -> None:
        call = lambda name: type("Call", (), {"tool_name": name})()  # the hook reads only the name
        budget = charter_crew.CharterBudget(max_paid_calls=1)
        free = "node_import_tsx_mcp_src_main_ts_charter_offers"  # free tools: never counted, never refused
        paid = "node_import_tsx_mcp_src_main_ts_charter_fetch_pages"
        self.assertIsNone(budget(call(free)))
        self.assertIsNone(budget(call(paid)))
        self.assertFalse(budget(call(paid)))
        self.assertIsNone(budget(call(free)))
        self.assertEqual(budget.paid_calls, 1)
        self.assertEqual(budget.refused, [charter_crew.PAID_TOOLS[0]])
        zero = charter_crew.CharterBudget(max_paid_calls=0)
        self.assertFalse(zero(call(paid)))
        self.assertEqual((zero.paid_calls, zero.refused), (0, ["charter_fetch_pages"]))

    def test_more_than_five_urls_are_refused_before_any_server_starts(self) -> None:
        with self.assertRaises(ValueError):
            charter_crew.summarize_crew([f"https://example.com/{n}" for n in range(6)])
        self.assertEqual(self.door.requests, [])

    def test_the_spend_cap_refuses_the_rent_inside_charter_mcp_and_nothing_is_paid(self) -> None:
        urls = ["https://example.com/"]
        llm = scripted(fetch_pages(urls), "SUMMARY: nothing was fetched.")
        server = self.server()
        server.env["CHARTER_MAX_USDC_PER_HOUR"] = "0.000001"  # one interval costs 0.001 USDC here
        with charter_crew.charter_budget(max_paid_calls=1):
            charter_crew.summarize_crew(urls, server=server, llm=llm, max_iter=3).kickoff()
        self.assertEqual(self.door.rents(), [])
        sent = json.dumps([m for m in llm.calls[1]["messages"]], default=str)
        self.assertIn("Error: one interval costs 0.001 USDC, over this server's cap of 0.000001 (CHARTER_MAX_USDC_PER_HOUR). Nothing was paid.", sent)


if __name__ == "__main__":
    unittest.main()
