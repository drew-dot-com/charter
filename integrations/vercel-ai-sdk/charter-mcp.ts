/**
 * How this example starts `charter-mcp`, and which of the operator's settings reach it.
 *
 * charter-mcp keeps the wallet key, the payment rules and the spend caps; this example never sees the key.
 * The server is started over stdio, as any MCP client would, and only the settings it needs are passed on:
 * what `npx` and Node need (PATH, HOME, the proxy and CA settings) and every CHARTER_* setting, so an
 * operator's `CHARTER_DOOR_URL`, `CHARTER_MAX_USDC_PER_HOUR` or `CHARTER_MAX_USDC_PER_DAY` applies here too.
 */
import type { ChildProcess } from 'node:child_process';
import { createMCPClient, type MCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';

/** The published server this example runs when `CHARTER_MCP` does not name a local one. */
export const CHARTER_MCP_PACKAGE = 'charter-mcp@0.11.1';

/** The tools the rent needs; a server without one of them is not the server this example was written for. */
export const TOOLS = ['charter_offers', 'charter_rent_home', 'charter_lease', 'charter_extend'] as const;

/**
 * `CHARTER_MCP` names a charter-mcp entry file: a built `mcp/dist/main.js`, or `mcp/src/main.ts` (run under
 * tsx). Without it the published package runs through `npx`.
 */
export function charterMcpCommand(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  const local = env.CHARTER_MCP?.trim();
  if (!local) return { command: 'npx', args: ['-y', CHARTER_MCP_PACKAGE] };
  return local.endsWith('.ts')
    ? { command: process.execPath, args: ['--import', 'tsx', local] }
    : { command: process.execPath, args: [local] };
}

const PASSTHROUGH = /^(PATH|HOME|LOGNAME|USER|SHELL|TERM|LANG|LC_ALL|TMPDIR|(https?|no|all)_proxy|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|npm_config_[a-z_]+|NPM_CONFIG_[A-Z_]+)$/;

/** What `npx`, Node and TLS need from this process, plus every CHARTER_* setting; nothing else (no other keys). */
export function charterEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (k.startsWith('CHARTER_') || PASSTHROUGH.test(k))) out[k] = v;
  }
  return out;
}

export interface Charter {
  client: MCPClient;
  tools: Awaited<ReturnType<MCPClient['tools']>>;
  /** The server's version, from its initialize answer. */
  version: string;
  /** Stops the server process. */
  close: () => Promise<void>;
}

/**
 * Starts charter-mcp over stdio and returns its tools for `generateText`. The server's stderr (its
 * `paid call ... -> 200 tx ...` lines among them) goes to `log`, one line at a time.
 */
export async function connectCharter(o: { log: (line: string) => void; env?: NodeJS.ProcessEnv; command?: { command: string; args: string[] } }): Promise<Charter> {
  const { command, args } = o.command ?? charterMcpCommand(o.env);
  const transport = new StdioMCPTransport({ command, args, env: charterEnv(o.env), stderr: 'pipe' });
  const client = await createMCPClient({ transport });
  // The transport pipes the server's stderr but never reads it. Drain it, so the server never blocks on a full
  // pipe, and hand each line to `log`: its `paid call ... -> 200 tx ...` lines are the record of what was paid.
  const child = (transport as unknown as { process?: ChildProcess }).process;
  let pending = '';
  child?.stderr?.setEncoding('utf8');
  child?.stderr?.on('data', (chunk: string) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) o.log(line);
  });
  child?.stderr?.on('end', () => {
    if (pending.trim()) o.log(pending);
  });
  const tools = await client.tools();
  const missing = TOOLS.filter((t) => !(t in tools));
  if (missing.length > 0) {
    await client.close();
    throw new Error(`${command} ${args.join(' ')} offers no ${missing.join(', ')}`);
  }
  return { client, tools, version: client.initializeResult.serverInfo.version, close: () => client.close() };
}
