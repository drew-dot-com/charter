/**
 * One Charter run by an elizaOS agent, for the record: a real @elizaos/core AgentRuntime with this
 * plugin, reading the offers (free), renting a home (paid, one interval), waiting for its SSH
 * address, then extending it by one hour (paid). No model picks the actions here: they run in that
 * order, so the two payments and their Base transactions can be written down. In an agent that
 * chats, the model picks the same three actions from their descriptions.
 *
 *   node --import tsx src/run.ts --keys ~/.ssh/charter_home.pub [--image charter-home|charter-hermes]
 *
 * Spends real USDC from the charter-mcp wallet, inside the two caps (CHARTER_MAX_USDC_PER_ACTION,
 * CHARTER_MAX_USDC_PER_DAY, as the plugin reads them).
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { AgentRuntime, type IAgentRuntime } from '@elizaos/core';
import charterPlugin, { EXTEND_HOME, READ_OFFERS, RENT_HOME, SETTING } from './index.js';

interface Args {
  keys: string;
  image?: 'charter-home' | 'charter-hermes';
  waitSeconds?: number;
  skipExtend: boolean;
}

function usage(): never {
  console.error('usage: node --import tsx src/run.ts --keys <file.pub> [--image charter-home|charter-hermes] [--wait 10..240] [--no-extend]');
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = { skipExtend: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) usage();
      return v;
    };
    if (a === '--keys') out.keys = value();
    else if (a === '--image') {
      const v = value();
      if (v !== 'charter-home' && v !== 'charter-hermes') usage();
      out.image = v;
    } else if (a === '--wait') out.waitSeconds = Number(value());
    else if (a === '--no-extend') out.skipExtend = true;
    else usage();
  }
  if (!out.keys) usage();
  if (out.waitSeconds !== undefined && (!Number.isInteger(out.waitSeconds) || out.waitSeconds < 10 || out.waitSeconds > 240)) usage();
  return out as Args;
}

/** The public key lines of a `.pub` file. A path that does not end in `.pub` is refused unread; so is a private key. */
export function publicKeyLines(path: string): string[] {
  if (!/\.pub$/.test(path)) throw new Error(`${path} does not end in .pub: pass the PUBLIC key file only. Nothing was sent or paid.`);
  const text = readFileSync(path, 'utf8');
  if (/PRIVATE KEY/.test(text)) throw new Error(`${path} holds a private key. Pass the PUBLIC key file (the .pub) only. Nothing was sent or paid.`);
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const keys = publicKeyLines(args.keys);
  const settings: Record<string, string> = {};
  for (const name of [SETTING.PER_ACTION, SETTING.PER_DAY, SETTING.COMMAND, SETTING.DOOR_URL, SETTING.KEY_FILE, SETTING.SPEND_FILE, SETTING.BASE_RPC]) {
    const v = process.env[name];
    if (v !== undefined && v.trim() !== '') settings[name] = v.trim();
  }
  // The database elizaOS keeps the agent in: in memory, unless the install has @elizaos/plugin-sql.
  const plugins: typeof charterPlugin[] = [];
  try {
    const sql = await import('@elizaos/plugin-sql');
    plugins.push((sql.default ?? sql) as typeof charterPlugin);
  } catch {
    // No database plugin installed: the actions need none.
  }
  plugins.push(charterPlugin);

  const runtime = new AgentRuntime({
    character: { name: 'CharterAgent', bio: ['Rents Charter homes.'], settings: { ...settings, PGLITE_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'charter-elizaos-run-')), 'db') } },
    plugins,
    logLevel: 'warn',
  });
  await runtime.initialize();
  try {
    const action = (name: string): ((runtime: IAgentRuntime, message: unknown, state?: unknown, options?: unknown) => Promise<{ success: boolean; text?: string; error?: string; data?: unknown }>) => {
      const a = runtime.actions.find((x) => x.name === name);
      if (!a) throw new Error(`the runtime did not register ${name}`);
      return a.handler as never;
    };
    const call = async (name: string, parameters: Record<string, unknown>) => action(name)(runtime, {}, undefined, { parameters });

    const offers = await call(READ_OFFERS, {});
    console.log(offers.text ?? offers.error ?? '');
    if (!offers.success) return 1;

    const rent = await call(RENT_HOME, { sshPublicKeys: keys, ...(args.image ? { image: args.image } : {}), ...(args.waitSeconds ? { waitSeconds: args.waitSeconds } : {}) });
    console.log(rent.text ?? rent.error ?? '');
    const rented = (rent.data ?? {}) as { leaseId?: string; tx?: string; paidUsdc?: string; paidThrough?: string };
    const summary: Record<string, unknown> = {
      runtime: `@elizaos/core ${coreVersion()}`,
      rent: { success: rent.success, ...(rent.error ? { error: rent.error } : {}), leaseId: rented.leaseId ?? null, tx: rented.tx ?? null, paidUsdc: rented.paidUsdc ?? null, paidThrough: rented.paidThrough ?? null },
    };
    if (!rent.success) {
      console.log(JSON.stringify(summary, null, 2));
      return 1;
    }
    if (!args.skipExtend) {
      const extend = await call(EXTEND_HOME, { leaseId: rented.leaseId });
      console.log(extend.text ?? extend.error ?? '');
      const extended = (extend.data ?? {}) as { hoursPaid?: number; txs?: string[]; paidUsdc?: string; paidThrough?: string };
      summary.extend = { success: extend.success, ...(extend.error ? { error: extend.error } : {}), hoursPaid: extended.hoursPaid ?? 0, txs: extended.txs ?? [], paidUsdc: extended.paidUsdc ?? null, paidThrough: extended.paidThrough ?? null };
      if (!extend.success) {
        console.log(JSON.stringify(summary, null, 2));
        return 1;
      }
    }
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    await runtime.stop();
  }
}

/** The @elizaos/core the runtime came from, for the record: its package.json, found from its entry point. */
function coreVersion(): string {
  try {
    const main = createRequire(import.meta.url).resolve('@elizaos/core');
    const dir = main.slice(0, main.lastIndexOf('/node_modules/@elizaos/core/') + '/node_modules/@elizaos/core/'.length);
    return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

process.exitCode = 1;
main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
