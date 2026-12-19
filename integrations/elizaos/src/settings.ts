/**
 * The settings the agent's owner writes, and the two caps made from them.
 *
 * Every name is read with `runtime.getSetting(name)`, which reads the character's settings and
 * secrets and falls back to the environment. Nothing here reads a key: the wallet is charter-mcp's
 * (`CHARTER_MCP_KEY_FILE` names the file) and this plugin never opens it.
 */

/** The setting names. The first two are this plugin's own; the rest are passed to charter-mcp unchanged. */
export const SETTING = {
  /** The most one paid action may cost, in USDC. 0 turns the paid actions off. Default 0.02. */
  PER_ACTION: 'CHARTER_MAX_USDC_PER_ACTION',
/** The most every paid action together may cost in one UTC day, in USDC. Default 0.5. */
  PER_DAY: 'CHARTER_MAX_USDC_PER_DAY',
  /** The command that runs charter-mcp over stdio. Default: `npx -y charter-mcp@<the version mcp/ publishes>`. */
  COMMAND: 'CHARTER_MCP_COMMAND',
  KEY_FILE: 'CHARTER_MCP_KEY_FILE',
  SPEND_FILE: 'CHARTER_MCP_SPEND_FILE',
  NO_NEW_KEY: 'CHARTER_MCP_NO_NEW_KEY',
  DOOR_URL: 'CHARTER_DOOR_URL',
  BASE_RPC: 'CHARTER_BASE_RPC',
} as const;

/** charter-mcp's own defaults (mcp/src/server.ts), stated the way microToUsdc states them. */
export const DEFAULT_PER_ACTION_USDC = '0.02';
export const DEFAULT_PER_DAY_USDC = '0.5';
/** charter-mcp's own names for the same two caps: one interval of a home is one paid action here. */
export const MCP_PER_HOUR = 'CHARTER_MAX_USDC_PER_HOUR';
export const MCP_PER_DAY = 'CHARTER_MAX_USDC_PER_DAY';
/** The settings charter-mcp reads that this plugin passes through when they are set. */
export const PASSTHROUGH = [SETTING.KEY_FILE, SETTING.SPEND_FILE, SETTING.NO_NEW_KEY, SETTING.DOOR_URL, SETTING.BASE_RPC] as const;

/** `charter-mcp` release the plugin runs when `CHARTER_MCP_COMMAND` is not set: what `mcp/package.json` publishes. */
export const CHARTER_MCP_VERSION = '0.11.1';
export const DEFAULT_COMMAND = `npx -y charter-mcp@${CHARTER_MCP_VERSION}`;

export type SettingValue = string | boolean | number | null | undefined;
export type Settings = Record<string, SettingValue>;

/** A refusal made before any request that could pay. */
export class CapError extends Error {}

/** A USDC amount as whole micro-USDC. Only a plain decimal with at most 6 places: no sign, exponent, comma or words. */
export function usdcToMicro(s: string): bigint {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`not a USDC amount: ${JSON.stringify(s)} (use a plain decimal such as 0.02)`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}

export function microToUsdc(micro: bigint | number | string): string {
  const n = BigInt(micro);
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${n / 1_000_000n}${frac ? `.${frac}` : ''}`;
}

/** A USDC amount the server states (a plain decimal, `0` allowed), or undefined when it is not one. */
export function amountMicro(raw: unknown): bigint | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return usdcToMicro(raw);
  } catch {
    return undefined;
  }
}

/** A price as the door states it through charter-mcp: a plain USDC decimal above zero, or undefined. */
export function priceMicro(raw: unknown): bigint | undefined {
  const micro = amountMicro(raw);
  return micro !== undefined && micro > 0n ? micro : undefined;
}

export interface Caps {
  /** Micro-USDC. */
  perAction: bigint;
  perDay: bigint;
  perActionUsdc: string;
  perDayUsdc: string;
}

/**
 * Both caps from the agent's settings. A value that is not a plain decimal fails closed: the paid
 * actions refuse, they never fall back to the default. `0` is allowed and means "pay nothing".
 */
export function readCaps(settings: Settings): Caps {
  const read = (name: string, fallback: string): { micro: bigint; usdc: string } => {
    const raw = settings[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      const micro = usdcToMicro(fallback);
      return { micro, usdc: microToUsdc(micro) };
    }
    try {
      const micro = usdcToMicro(String(raw));
      return { micro, usdc: microToUsdc(micro) };
    } catch {
      throw new CapError(
        `${name} must be a plain USDC amount such as 0.02, or 0 to turn the paid actions off; it is ${JSON.stringify(String(raw).slice(0, 40))}. Nothing was paid.`,
      );
    }
  };
  const a = read(SETTING.PER_ACTION, DEFAULT_PER_ACTION_USDC);
  const d = read(SETTING.PER_DAY, DEFAULT_PER_DAY_USDC);
  return { perAction: a.micro, perDay: d.micro, perActionUsdc: a.usdc, perDayUsdc: d.usdc };
}

/** The command that runs charter-mcp: the setting, split on whitespace, or the pinned default. */
export function readCommand(settings: Settings): string[] {
  const raw = settings[SETTING.COMMAND];
  const s = raw === undefined || raw === null ? '' : String(raw).trim();
  if (s === '') return DEFAULT_COMMAND.split(/\s+/);
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new CapError(`${SETTING.COMMAND} is empty; set it to a command such as \`${DEFAULT_COMMAND}\`.`);
  return parts;
}

/**
 * The environment charter-mcp runs with: the client library's default safe environment, the two caps
 * under charter-mcp's own names, and the settings it reads when the owner set them. Nothing else from
 * the agent's environment reaches the child, so no unrelated secret does either.
 */
export function charterEnv(base: Record<string, string>, settings: Settings, caps: Caps): Record<string, string> {
  const env: Record<string, string> = { ...base, [MCP_PER_HOUR]: caps.perActionUsdc, [MCP_PER_DAY]: caps.perDayUsdc };
  for (const name of PASSTHROUGH) {
    const v = settings[name];
    if (v !== undefined && v !== null && String(v).trim() !== '') env[name] = String(v).trim();
  }
  return env;
}
