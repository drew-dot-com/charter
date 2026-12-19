import type {
  Action,
  ActionResult,
  HandlerCallback,
  IAgentRuntime,
  Plugin,
} from "@elizaos/core";
import {
  capEnv,
  CharterRefusal,
  cheapestHomeOffer,
  checkCaps,
  cliRunner,
  readCap,
  type CharterRunner,
  type OffersView,
  type SpendCaps,
} from "./charter.js";

export { CHARTER_MCP } from "./charter.js";
export type { CharterRunner } from "./charter.js";

const LEASE_ID_RE = /^[0-9a-f]{32}$/;

function capsOf(runtime: IAgentRuntime): SpendCaps | null {
  const perActionUsdc = readCap(runtime.getSetting("CHARTER_MAX_SPEND_PER_ACTION_USDC"));
  const perDayUsdc = readCap(runtime.getSetting("CHARTER_MAX_SPEND_PER_DAY_USDC"));
  if (perActionUsdc === null || perDayUsdc === null) return null;
  return { perActionUsdc, perDayUsdc };
}

function keyFileEnv(runtime: IAgentRuntime): Record<string, string> {
  const keyFile = runtime.getSetting("CHARTER_MCP_KEY_FILE");
  return typeof keyFile === "string" && keyFile ? { CHARTER_MCP_KEY_FILE: keyFile } : {};
}

async function refuse(
  callback: HandlerCallback | undefined,
  action: string,
  message: string,
): Promise<ActionResult> {
  const text = `Refused: ${message}`;
  await callback?.({ text, actions: [action] });
  return { success: false, text, error: message };
}

async function done(
  callback: HandlerCallback | undefined,
  action: string,
  text: string,
  data: Record<string, unknown>,
): Promise<ActionResult> {
  await callback?.({ text, actions: [action] });
  return {
    success: true,
    text,
    userFacingText: text,
    verifiedUserFacing: true,
    data: data as ActionResult["data"],
  };
}

export function createCharterPlugin(runner: CharterRunner = cliRunner): Plugin {
  const readOffers: Action = {
    name: "CHARTER_READ_OFFERS",
    similes: ["CHARTER_OFFERS", "LIST_CHARTER_HOMES", "CHECK_CHARTER_PRICES"],
    description:
      "Free. Read the Charter homes on sale now: price per hour in USDC, size, home slots free, and the host's record. Call this before renting so the price is known before any payment.",
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "What Charter homes are on sale and what do they cost?", actions: ["CHARTER_READ_OFFERS"] },
        },
        {
          name: "{{agent}}",
          content: { text: "One home offer at 0.012 USDC per hour, 3 slots free.", actions: [] },
        },
      ],
    ],
    validate: async () => true,
    handler: async (runtime, _message, _state, _options, callback) => {
      try {
        const view = (await runner.run(["offers"], keyFileEnv(runtime))) as unknown as OffersView;
        const cheapest = cheapestHomeOffer(view);
        const text = cheapest
          ? `${view.offers.length} offer(s) on sale; cheapest home ${cheapest.usdcPerInterval} USDC per ${cheapest.intervalSeconds / 3600} hour interval, ${cheapest.home?.free} slot(s) free. Spent today: ${view.spentTodayUsdc} USDC.`
          : `No home offer with a free slot right now. Spent today: ${view.spentTodayUsdc} USDC.`;
        return done(callback, "CHARTER_READ_OFFERS", text, { offers: view.offers, spentTodayUsdc: view.spentTodayUsdc });
      } catch (e) {
        return refuse(callback, "CHARTER_READ_OFFERS", e instanceof Error ? e.message : String(e));
      }
    },
  };

  const rentHome: Action = {
    name: "CHARTER_RENT_HOME",
    similes: ["RENT_CHARTER_HOME", "BOOK_CHARTER_HOME", "OPEN_CHARTER_HOME"],
    description:
      "PAID. Rent a Charter Linux home for one hour, paying in USDC on Base through charter-mcp. Reads the offers first and refuses before any payment when the price breaks the per-action or daily spend cap from the agent's settings, or when no cap is set. The SSH public key file comes from the CHARTER_SSH_PUBLIC_KEY_FILE setting; never a private key.",
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "Rent me a Charter home for an hour.", actions: ["CHARTER_RENT_HOME"] },
        },
        {
          name: "{{agent}}",
          content: { text: "Rented a home for 0.012 USDC. Lease id and transaction are in the result.", actions: [] },
        },
      ],
    ],
    validate: async (runtime) => capsOf(runtime) !== null,
    handler: async (runtime, _message, _state, _options, callback) => {
      const caps = capsOf(runtime);
      if (caps === null) {
        return refuse(
          callback,
          "CHARTER_RENT_HOME",
          "no spend cap is set (CHARTER_MAX_SPEND_PER_ACTION_USDC and CHARTER_MAX_SPEND_PER_DAY_USDC); nothing was paid",
        );
      }
      const keyFile = runtime.getSetting("CHARTER_SSH_PUBLIC_KEY_FILE");
      if (typeof keyFile !== "string" || !keyFile.endsWith(".pub")) {
        return refuse(
          callback,
          "CHARTER_RENT_HOME",
          "CHARTER_SSH_PUBLIC_KEY_FILE must name an SSH public key file ending in .pub; nothing was paid",
        );
      }
      try {
        const env = { ...keyFileEnv(runtime), ...capEnv(caps) };
        const view = (await runner.run(["offers"], env)) as unknown as OffersView;
        const cheapest = cheapestHomeOffer(view);
        if (cheapest === null) {
          return refuse(callback, "CHARTER_RENT_HOME", "no home offer with a free slot right now; nothing was paid");
        }
        checkCaps(Number(cheapest.usdcPerInterval), Number(view.spentTodayUsdc), caps);
        const rented = await runner.run(["rent-home", keyFile], env);
        const text = `Rented a Charter home: lease ${String(rented.leaseId)}, paid ${String(rented.paidUsdc)} USDC, paid through ${String(rented.paidThrough)}${rented.tx ? `, Base tx ${String(rented.tx)}` : ""}. Read the lease for its SSH address.`;
        return done(callback, "CHARTER_RENT_HOME", text, rented);
      } catch (e) {
        return refuse(callback, "CHARTER_RENT_HOME", e instanceof Error ? e.message : String(e));
      }
    },
  };

  const extendHome: Action = {
    name: "CHARTER_EXTEND_HOME",
    similes: ["EXTEND_CHARTER_HOME", "RENEW_CHARTER_HOME", "PAY_CHARTER_HOUR"],
    description:
      "PAID. Extend a running Charter home lease by one hour, paying in USDC on Base through charter-mcp. Refuses before any payment when the price breaks the per-action or daily spend cap from the agent's settings, or when no cap is set. Needs the 32 hex character leaseId the rent returned.",
    parameters: [
      {
        name: "leaseId",
        description: "The 32 hex character leaseId of the running home",
        required: true,
        schema: { type: "string" },
      },
    ],
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "Extend my Charter home by one hour.", actions: ["CHARTER_EXTEND_HOME"] },
        },
        {
          name: "{{agent}}",
          content: { text: "Extended by one hour for 0.012 USDC.", actions: [] },
        },
      ],
    ],
    validate: async (runtime) => capsOf(runtime) !== null,
    handler: async (runtime, _message, _state, options, callback) => {
      const caps = capsOf(runtime);
      if (caps === null) {
        return refuse(
          callback,
          "CHARTER_EXTEND_HOME",
          "no spend cap is set (CHARTER_MAX_SPEND_PER_ACTION_USDC and CHARTER_MAX_SPEND_PER_DAY_USDC); nothing was paid",
        );
      }
      const leaseId = (options?.parameters as Record<string, unknown> | undefined)?.leaseId;
      if (typeof leaseId !== "string" || !LEASE_ID_RE.test(leaseId)) {
        return refuse(callback, "CHARTER_EXTEND_HOME", "give the 32 hex character leaseId; nothing was paid");
      }
      try {
        const env = { ...keyFileEnv(runtime), ...capEnv(caps) };
        // charter-mcp checks both caps against the lease's open-time price
        // and its spend book before signing. Current offers only price new rentals.
        const extended = await runner.run(["extend", leaseId, "1"], env);
        if (extended.hoursPaid !== 1) {
          return refuse(
            callback,
            "CHARTER_EXTEND_HOME",
            `charter-mcp did not confirm one paid hour for lease ${leaseId}`,
          );
        }
        const txs = Array.isArray(extended.txs) ? extended.txs : [];
        const text = `Extended lease ${leaseId} by one hour: paid ${String(extended.paidUsdc)} USDC, paid through ${String(extended.paidThrough)}${txs.length ? `, Base tx ${String(txs[0])}` : ""}.`;
        return done(callback, "CHARTER_EXTEND_HOME", text, extended);
      } catch (e) {
        if (e instanceof CharterRefusal) return refuse(callback, "CHARTER_EXTEND_HOME", e.message);
        return refuse(callback, "CHARTER_EXTEND_HOME", e instanceof Error ? e.message : String(e));
      }
    },
  };

  return {
    name: "plugin-charter",
    description:
      "Rent Charter Linux homes by the hour and pay in USDC on Base through charter-mcp, within per-action and daily spend caps from the agent's settings.",
    actions: [readOffers, rentHome, extendHome],
  };
}

export const charterPlugin: Plugin = createCharterPlugin();
export default charterPlugin;
