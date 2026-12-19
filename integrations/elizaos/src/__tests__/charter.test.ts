import assert from "node:assert/strict";
import { test } from "node:test";
import type { IAgentRuntime, Memory } from "@elizaos/core";
import { createCharterPlugin } from "../index.js";
import type { CharterRunner } from "../charter.js";

const LEASE_ID = "0123456789abcdef0123456789abcdef";

function fakeRuntime(settings: Record<string, unknown>): IAgentRuntime {
  return {
    getSetting: (key: string) => settings[key] ?? null,
  } as unknown as IAgentRuntime;
}

const message = { content: { text: "rent a home" } } as unknown as Memory;

interface Call {
  args: string[];
  env: Record<string, string>;
}

/** A fake door: canned charter-mcp answers, no network, no payment. */
function fakeRunner(overrides: Record<string, Record<string, unknown>> = {}) {
  const calls: Call[] = [];
  const answers: Record<string, Record<string, unknown>> = {
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0",
    },
    "rent-home": {
      leaseId: LEASE_ID,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T12:00:00Z",
      tx: "0xabc",
    },
    extend: {
      leaseId: LEASE_ID,
      hoursPaid: 1,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T13:00:00Z",
      txs: ["0xdef"],
    },
    ...overrides,
  };
  const runner: CharterRunner = {
    async run(args, env) {
      calls.push({ args, env });
      const answer = answers[args[0] as string];
      if (!answer) throw new Error(`unexpected command ${args[0]}`);
      return answer;
    },
  };
  return { runner, calls };
}

const CAPS = {
  CHARTER_MAX_SPEND_PER_ACTION_USDC: 0.02,
  CHARTER_MAX_SPEND_PER_DAY_USDC: 0.5,
  CHARTER_SSH_PUBLIC_KEY_FILE: "/home/agent/.ssh/charter_home.pub",
};

function action(name: string, runner: CharterRunner) {
  const found = createCharterPlugin(runner).actions?.find((a) => a.name === name);
  assert.ok(found, `action ${name} exists`);
  return found;
}

test("read offers is free and reports the cheapest home", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_READ_OFFERS", runner).handler(
    fakeRuntime({}),
    message,
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", /0\.012 USDC/);
  assert.deepEqual(calls.map((c) => c.args), [["offers"]]);
});

test("rent refuses before payment when no cap is set", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ CHARTER_SSH_PUBLIC_KEY_FILE: CAPS.CHARTER_SSH_PUBLIC_KEY_FILE }),
    message,
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0, "no charter-mcp command ran at all");
});

test("rent refuses before payment when the price breaks the per-action cap", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ ...CAPS, CHARTER_MAX_SPEND_PER_ACTION_USDC: 0.01 }),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /per-action cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"], "only the free read ran");
});

test("rent refuses before payment when the daily cap would break", async () => {
  const { runner, calls } = fakeRunner({
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0.495",
    },
  });
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /daily cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"]);
});

test("rent allows the third hour under a daily cap of exactly three hours", async () => {
  const offers = {
    offers: [
      {
        offerId: "host:main",
        usdcPerInterval: "0.012",
        intervalSeconds: 3600,
        home: { slots: 6, free: 3 },
      },
    ],
    spentTodayUsdc: "0.024",
  };
  const caps = {
    ...CAPS,
    CHARTER_MAX_SPEND_PER_ACTION_USDC: "0.012",
    CHARTER_MAX_SPEND_PER_DAY_USDC: "0.036",
  };

  const rent = fakeRunner({ offers });
  const rentResult = await action("CHARTER_RENT_HOME", rent.runner).handler(
    fakeRuntime(caps),
    message,
  );
  assert.equal(rentResult.success, true);
  assert.deepEqual(
    rent.calls.map((c) => c.args[0]),
    ["offers", "rent-home"],
  );

});

test("extend delegates exact caps to charter-mcp even with no slots free", async () => {
  const caps = {
    ...CAPS,
    CHARTER_MAX_SPEND_PER_DAY_USDC: "0.036",
  };
  const extend = fakeRunner({
    offers: {
      offers: [{
        offerId: "host:main",
        usdcPerInterval: "0.012",
        intervalSeconds: 3600,
        home: { slots: 6, free: 0 },
      }],
      spentTodayUsdc: "0.024",
    },
  });
  const extendResult = await action("CHARTER_EXTEND_HOME", extend.runner).handler(
    fakeRuntime(caps),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(extendResult.success, true);
  assert.deepEqual(
    extend.calls.map((c) => c.args[0]),
    ["extend"],
  );
  assert.equal(extend.calls[0]?.env.CHARTER_MAX_USDC_PER_HOUR, "0.02");
  assert.equal(extend.calls[0]?.env.CHARTER_MAX_USDC_PER_DAY, "0.036");
});

test("one micro-USDC under the exact daily total still refuses", async () => {
  const { runner, calls } = fakeRunner({
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0.024",
    },
  });
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({
      ...CAPS,
      CHARTER_MAX_SPEND_PER_ACTION_USDC: "0.012",
      CHARTER_MAX_SPEND_PER_DAY_USDC: "0.035999",
    }),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /daily cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"]);
});

test("rent pays one interval within the caps and hands them to charter-mcp", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", new RegExp(LEASE_ID));
  assert.deepEqual(
    calls.map((c) => c.args),
    [["offers"], ["rent-home", CAPS.CHARTER_SSH_PUBLIC_KEY_FILE]],
  );
  assert.equal(calls[1]?.env.CHARTER_MAX_USDC_PER_HOUR, "0.02");
  assert.equal(calls[1]?.env.CHARTER_MAX_USDC_PER_DAY, "0.5");
});

test("rent refuses a private-key path without running anything", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ ...CAPS, CHARTER_SSH_PUBLIC_KEY_FILE: "/home/agent/.ssh/id_ed25519" }),
    message,
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});

test("extend pays exactly one hour for the lease", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", /0xdef/);
  assert.deepEqual(
    calls.map((c) => c.args),
    [["extend", LEASE_ID, "1"]],
  );
});

test("extend refuses a malformed lease id before any command", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: "not-a-lease" } },
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});
