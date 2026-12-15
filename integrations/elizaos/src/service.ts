/**
 * The Charter service: one charter-mcp server per agent, started with the agent's caps, and the
 * tool calls the actions make to it.
 */
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { type IAgentRuntime, Service } from '@elizaos/core';
import { CharterMcpClient, type ToolAnswer } from './charter.js';
import { CapError, charterEnv, PASSTHROUGH, readCaps, readCommand, SETTING, type Caps, type SettingValue, type Settings } from './settings.js';

/** The charter-mcp tools this plugin calls. The first three are free; the last two pay. */
export type Tool = 'charter_offers' | 'charter_wallet' | 'charter_lease' | 'charter_rent_home' | 'charter_extend';
export const TOOLS: readonly Tool[] = ['charter_offers', 'charter_wallet', 'charter_lease', 'charter_rent_home', 'charter_extend'];

const READ = [SETTING.PER_ACTION, SETTING.PER_DAY, SETTING.COMMAND, ...PASSTHROUGH] as const;

export class CharterService extends Service {
  static serviceType = 'charter';
  static override async start(runtime: IAgentRuntime): Promise<CharterService> {
    return new CharterService(runtime);
  }
  override readonly capabilityDescription =
    'Reads the machines Charter has on sale for free, and rents or extends a Linux home with USDC on Base through charter-mcp, never past the caps in the agent\'s settings (CHARTER_MAX_USDC_PER_ACTION, CHARTER_MAX_USDC_PER_DAY).';

  #client: Promise<CharterMcpClient> | undefined;

  /** Every setting this plugin reads, right now: `getSetting` reads the character's settings and falls back to the environment. */
  settings(): Settings {
    const out: Settings = {};
    for (const name of READ) out[name] = this.runtime.getSetting(name) as SettingValue;
    return out;
  }

  /** The two caps right now. Throws `CapError` when a setting is not a plain USDC amount. */
  caps(): Caps {
    return readCaps(this.settings());
  }

  /**
   * One tool call to charter-mcp. The server is started on the first call and kept; it is started
   * again when it has gone or when the settings that shape it have changed. A paid call is never
   * retried, here or in the client.
   */
  async call(tool: Tool, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const client = await this.connect();
    return client.call(tool, args);
  }

  async stop(): Promise<void> {
    const p = this.#client;
    this.#client = undefined;
    if (p) await p.then((c) => c.close()).catch(() => undefined);
  }

  private async connect(): Promise<CharterMcpClient> {
    const settings = this.settings();
    const caps = readCaps(settings);
    const env = charterEnv(getDefaultEnvironment(), settings, caps);
    const current = this.#client;
    if (current) {
      const c = await current.catch(() => undefined);
      if (c?.alive && sameEnv(c.env, env)) return c;
      await c?.close().catch(() => undefined);
      this.#client = undefined;
    }
    const started = CharterMcpClient.connect({ command: readCommand(settings), env, log: (line) => this.log(line) });
    this.#client = started;
    started.catch(() => {
      if (this.#client === started) this.#client = undefined;
    });
    return started;
  }

  private log(line: string): void {
    const logger = (this.runtime as { logger?: { info(obj: unknown, msg: string): void } }).logger;
    if (logger) logger.info({ src: 'plugin:charter' }, line);
    else process.stderr.write(`${line}\n`);
  }
}

function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

/** The service the runtime started, or a refusal that says why there is none. */
export function charterService(runtime: IAgentRuntime): CharterService {
  const s = runtime.getService(CharterService.serviceType);
  if (!(s instanceof CharterService)) {
    throw new CapError('the Charter service is not running for this agent (the charter plugin did not start); nothing was sent or paid.');
  }
  return s;
}
