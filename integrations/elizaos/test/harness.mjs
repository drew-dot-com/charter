/**
 * What the tests share: a runtime just real enough for the service, the real charter-mcp built
 * from this repository's `mcp/`, and a throwaway key for it (made by charter-mcp itself, in a
 * temporary directory, never committed).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CharterService } from '../dist/index.js';

export const here = dirname(fileURLToPath(import.meta.url));
export const pluginDir = join(here, '..');
export const repoRoot = join(pluginDir, '..', '..');

/**
 * `node mcp/dist/main.js`: the real charter-mcp, from the source next door. Built on demand with
 * the repository's TypeScript (`npm run build` in `mcp/` does the same), which needs the root
 * `node_modules`; without it the tests that need charter-mcp are skipped, saying so.
 */
export function charterMcpCommand() {
  const main = join(repoRoot, 'mcp', 'dist', 'main.js');
  const tsc = join(repoRoot, 'node_modules', '.bin', 'tsc');
  if (!existsSync(main)) {
    if (!existsSync(tsc)) return undefined;
    execFileSync(tsc, ['-p', 'mcp/tsconfig.json'], { cwd: repoRoot, stdio: 'ignore' });
  }
  return existsSync(main) ? ['node', main] : undefined;
}

/** A directory charter-mcp may keep its throwaway key and spend ledger in. */
export function scratchDir() {
  return mkdtempSync(join(tmpdir(), 'charter-elizaos-test-'));
}

/**
 * The runtime the actions see: `getSetting` answers from `settings` (a character's settings would),
 * `getService` answers with the services started so far. `startService` starts the Charter service
 * the way the runtime does at initialization: `CharterService.start(runtime)`.
 */
export function fakeRuntime(settings) {
  const services = new Map();
  const runtime = {
    settings,
    services,
    getSetting: (name) => (settings[name] === undefined ? null : settings[name]),
    getService: (type) => services.get(type),
    async startService() {
      const s = await CharterService.start(runtime);
      services.set(CharterService.serviceType, s);
      return s;
    },
  };
  return runtime;
}

/** The settings that point the plugin's charter-mcp at `door`, under the two caps. */
export function settingsFor(door, caps = {}, command) {
  const dir = scratchDir();
  return {
    dir,
    CHARTER_MCP_COMMAND: command.join(' '),
    CHARTER_DOOR_URL: door.url,
    CHARTER_MCP_KEY_FILE: join(dir, 'mcp.key'),
    CHARTER_MCP_SPEND_FILE: join(dir, 'spend.json'),
    ...(caps.perAction === undefined ? {} : { CHARTER_MAX_USDC_PER_ACTION: caps.perAction }),
    ...(caps.perDay === undefined ? {} : { CHARTER_MAX_USDC_PER_DAY: caps.perDay }),
  };
}

/** Runs one action the way the runtime does once the planner picked it: with its validated parameters. */
export async function run(action, runtime, parameters = {}) {
  return action.handler(runtime, {}, undefined, { parameters });
}

/** A throwaway ed25519 public key made for these tests (its private half was deleted). Public keys only, ever. */
export const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBx+vvsWEbwFGKa4MCDoWb0kSCdKfiygy9BLiBIYty8W charter-elizaos-test';
