import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseArgs,
  runExample,
  ToolRefusal,
  UsageError,
  type CharterTool,
  type CharterToolName,
  type CharterTools,
} from "../src/rent-home.js";

const LEASE_ID = "0123456789abcdef0123456789abcdef";
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

function textTool(answer: unknown, calls: string[], name: string): CharterTool {
  return {
    async execute() {
      calls.push(name);
      return { content: [{ type: "text", text: JSON.stringify(answer) }] };
    },
  };
}

/** A fake door: canned MCP tool answers, no network, no payment. */
function fakeTools(overrides: Partial<Record<CharterToolName, unknown>> = {}) {
  const calls: string[] = [];
  const answers: Record<CharterToolName, unknown> = {
    charter_offers: {
      offers: [{ offerId: "host:main", usdcPerInterval: "0.012", home: { free: 3 } }],
      spentTodayUsdc: "0",
    },
    charter_rent_home: {
      leaseId: LEASE_ID,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T12:00:00Z",
      tx: "0xabc",
    },
    charter_lease: {
      lease: {
        state: "running",
        paidThrough: "2026-12-15T12:00:00Z",
        ssh: { how: "Plain SSH: ssh -p 2222 tenant@host.example" },
      },
    },
    charter_extend: {
      leaseId: LEASE_ID,
      hoursPaid: 1,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T13:00:00Z",
      txs: ["0xdef"],
    },
    ...overrides,
  };
  const tools: CharterTools = {};
  for (const name of Object.keys(answers) as CharterToolName[]) {
    tools[name] = textTool(answers[name], calls, name);
  }
  return { tools, calls };
}

const noSleep = async () => undefined;

test("offers, rent, lease, extend run in order and pay two hours", async () => {
  const { tools, calls } = fakeTools();
  const payload = await runExample(tools, PUBLIC_KEY, { sleep: noSleep });
  assert.deepEqual(calls, [
    "charter_offers",
    "charter_rent_home",
    "charter_lease",
    "charter_extend",
  ]);
  assert.equal(payload.leaseId, LEASE_ID);
  assert.equal(payload.paidThrough, "2026-12-15T13:00:00Z");
});

test("a refused charter_offers stops the run before any paid call", async () => {
  const { tools, calls } = fakeTools({
    charter_offers: { error: "the door is not answering" },
  });
  await assert.rejects(
    runExample(tools, PUBLIC_KEY, { sleep: noSleep }),
    (e: unknown) => e instanceof ToolRefusal && /charter_offers refused/.test(e.message),
  );
  assert.deepEqual(calls, ["charter_offers"], "no paid tool was called");
});

test("a refused rent stops before lease and extend", async () => {
  const { tools, calls } = fakeTools({
    charter_rent_home: { error: "the wallet holds too little USDC" },
  });
  await assert.rejects(runExample(tools, PUBLIC_KEY, { sleep: noSleep }), ToolRefusal);
  assert.deepEqual(calls, ["charter_offers", "charter_rent_home"]);
});

test("lease polls until the SSH address is published", async () => {
  const { tools, calls } = fakeTools();
  let polls = 0;
  tools.charter_lease = {
    async execute() {
      calls.push("charter_lease");
      polls++;
      const lease =
        polls < 3
          ? { state: "running", ssh: null }
          : {
              state: "running",
              ssh: { how: "Plain SSH: ssh -p 2222 tenant@host.example" },
            };
      return { content: [{ type: "text", text: JSON.stringify({ lease }) }] };
    },
  };
  const payload = await runExample(tools, PUBLIC_KEY, {
    pollIntervalSeconds: 1,
    pollTimeoutSeconds: 10,
    sleep: noSleep,
  });
  assert.equal(payload.leaseId, LEASE_ID);
  assert.equal(calls.filter((c) => c === "charter_lease").length, 3);
  assert.equal(calls.at(-1), "charter_extend");
});

test("no SSH address before the limit pays no extension", async () => {
  const { tools, calls } = fakeTools({
    charter_lease: { lease: { state: "running", ssh: null } },
  });
  let clock = 0;
  await assert.rejects(
    runExample(tools, PUBLIC_KEY, {
      pollIntervalSeconds: 5,
      pollTimeoutSeconds: 10,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
    /no extension was paid/,
  );
  assert.ok(!calls.includes("charter_extend"));
});

test("a slow lease read past the limit pays no extension", async () => {
  const { tools, calls } = fakeTools();
  let clock = 0;
  let polls = 0;
  tools.charter_lease = {
    async execute() {
      calls.push("charter_lease");
      polls++;
      clock += 650;
      const lease =
        polls < 2
          ? { state: "running", ssh: null }
          : {
              state: "running",
              ssh: { how: "Plain SSH: ssh -p 2222 tenant@host.example" },
            };
      return { content: [{ type: "text", text: JSON.stringify({ lease }) }] };
    },
  };
  await assert.rejects(
    runExample(tools, PUBLIC_KEY, {
      pollIntervalSeconds: 0.25,
      pollTimeoutSeconds: 1,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
    /no extension was paid/,
  );
  assert.ok(!calls.includes("charter_extend"));
});

test("no new lease read starts at the polling deadline", async () => {
  const { tools, calls } = fakeTools({
    charter_lease: { lease: { state: "running", ssh: null } },
  });
  let clock = 0;
  await assert.rejects(
    runExample(tools, PUBLIC_KEY, {
      pollIntervalSeconds: 2,
      pollTimeoutSeconds: 1,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
    /no extension was paid/,
  );
  assert.equal(calls.filter((call) => call === "charter_lease").length, 1);
  assert.ok(!calls.includes("charter_extend"));
});

test("fast lease reads inside the limit still extend once", async () => {
  const { tools, calls } = fakeTools();
  let clock = 0;
  let polls = 0;
  tools.charter_lease = {
    async execute() {
      calls.push("charter_lease");
      polls++;
      clock += 100;
      const lease =
        polls < 2
          ? { state: "running", ssh: null }
          : {
              state: "running",
              ssh: { how: "Plain SSH: ssh -p 2222 tenant@host.example" },
            };
      return { content: [{ type: "text", text: JSON.stringify({ lease }) }] };
    },
  };
  const payload = await runExample(tools, PUBLIC_KEY, {
    pollIntervalSeconds: 0.25,
    pollTimeoutSeconds: 1,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(payload.leaseId, LEASE_ID);
  assert.equal(calls.filter((c) => c === "charter_extend").length, 1);
});

test("usage errors are refused before any tool exists", () => {
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(
    () => parseArgs(["--ssh-public-key-file", "k.pub", "--max-usdc-per-hour", "0"]),
    UsageError,
  );
  const args = parseArgs(["--offers-only"]);
  assert.equal(args.offersOnly, true);
});
