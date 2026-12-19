import { execFile } from "node:child_process";

/**
 * The plugin talks to Charter through the `charter-mcp` command line, not
 * over HTTP: charter-mcp already holds the wallet key, signs only exact
 * USDC payments on Base to the payee the door names, and keeps its own
 * spend book. The plugin adds the agent's caps on top and refuses before
 * any paid command runs.
 */
export const CHARTER_MCP = "charter-mcp@0.11.2";

export interface CharterRunner {
  /** Run one charter-mcp command; resolves with its parsed JSON document. */
  run(args: string[], env: Record<string, string>): Promise<Record<string, unknown>>;
}

export class CharterRefusal extends Error {}

const FORWARDED_ENV = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_ENV_PROXY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

/** Only runtime basics plus CHARTER_* settings reach the subprocess. */
export function serverEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (FORWARDED_ENV.includes(key) || key.startsWith("CHARTER_")) env[key] = value;
  }
  return { ...env, ...extra };
}

export const cliRunner: CharterRunner = {
  run(args, env) {
    return new Promise((resolve, reject) => {
      execFile(
        "npx",
        ["-y", CHARTER_MCP, ...args],
        { env: serverEnv(env), timeout: 240_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(stdout.trim());
          } catch {
            reject(
              new CharterRefusal(
                `charter-mcp ${args[0]} answered no readable JSON${error ? `: ${error.message}` : ""}`,
              ),
            );
            return;
          }
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            reject(new CharterRefusal(`charter-mcp ${args[0]} answered no JSON object`));
            return;
          }
          const doc = parsed as Record<string, unknown>;
          if (typeof doc.error === "string" && doc.error) {
            reject(new CharterRefusal(doc.error));
            return;
          }
          if (error) {
            reject(new CharterRefusal(`charter-mcp ${args[0]} failed: ${error.message}`));
            return;
          }
          resolve(doc);
        },
      );
    });
  },
};

export interface SpendCaps {
  perActionUsdc: number;
  perDayUsdc: number;
}

/**
 * Read one cap from the agent's settings. Missing, unreadable, or
 * non-positive caps refuse paid actions (fail closed): a cap the operator
 * did not set is not permission to spend.
 */
export function readCap(value: string | boolean | number | null): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return usdcToMicro(n) !== null && n > 0 ? n : null;
}

export interface Offer {
  offerId: string;
  usdcPerInterval: string;
  intervalSeconds: number;
  home: { slots: number; free: number } | null;
  [key: string]: unknown;
}

export interface OffersView {
  offers: Offer[];
  spentTodayUsdc: string;
  [key: string]: unknown;
}

/** The cheapest offer that can take a home, or null when none can. */
export function cheapestHomeOffer(view: OffersView): Offer | null {
  const homes = view.offers.filter(
    (o) => o.home !== null && typeof o.home === "object" && (o.home.free ?? 0) > 0,
  );
  if (homes.length === 0) return null;
  return homes.reduce((best, o) =>
    Number(o.usdcPerInterval) < Number(best.usdcPerInterval) ? o : best,
  );
}

/**
 * Refuse before any payment when the price breaks either cap. The same
 * caps are also handed to charter-mcp (CHARTER_MAX_USDC_PER_HOUR /
 * CHARTER_MAX_USDC_PER_DAY), so the server enforces them again at signing
 * time with the exact price; this check is the plugin's own gate and the
 * one that produces the refusal the agent reports.
 */
/**
 * A USDC amount as integer micro-USDC, or null when it is not a plain
 * non-negative decimal with at most six places (the same shape
 * charter-mcp's own parser accepts). Comparing floats instead would
 * refuse exact fits: 0.024 + 0.012 is 0.036000000000000004, over a
 * 0.036 daily cap.
 */
function usdcToMicro(value: number): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!m) return null;
  return BigInt(m[1] as string) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export function checkCaps(priceUsdc: number, spentTodayUsdc: number, caps: SpendCaps): void {
  const priceMicro = usdcToMicro(priceUsdc);
  if (priceMicro === null || priceMicro <= 0n) {
    throw new CharterRefusal("the offer price could not be read; nothing was paid");
  }
  const perActionMicro = usdcToMicro(caps.perActionUsdc);
  if (perActionMicro === null) {
    throw new CharterRefusal("the per-action cap could not be read; nothing was paid");
  }
  if (priceMicro > perActionMicro) {
    throw new CharterRefusal(
      `one interval costs ${priceUsdc} USDC, over the per-action cap of ${caps.perActionUsdc} USDC; nothing was paid`,
    );
  }
  const spentMicro = usdcToMicro(spentTodayUsdc);
  if (spentMicro === null) {
    throw new CharterRefusal("today's spend could not be read; nothing was paid");
  }
  const perDayMicro = usdcToMicro(caps.perDayUsdc);
  if (perDayMicro === null) {
    throw new CharterRefusal("the daily cap could not be read; nothing was paid");
  }
  if (spentMicro + priceMicro > perDayMicro) {
    throw new CharterRefusal(
      `${spentTodayUsdc} USDC spent today plus ${priceUsdc} USDC is over the daily cap of ${caps.perDayUsdc} USDC; nothing was paid`,
    );
  }
}

export function capEnv(caps: SpendCaps): Record<string, string> {
  return {
    CHARTER_MAX_USDC_PER_HOUR: String(caps.perActionUsdc),
    CHARTER_MAX_USDC_PER_DAY: String(caps.perDayUsdc),
  };
}
