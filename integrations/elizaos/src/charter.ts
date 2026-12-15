/**
 * One charter-mcp server, run by this plugin over stdio, and the tool calls made to it.
 *
 * charter-mcp (`mcp/` in this repository, published on npm) holds the wallet key, signs the payments,
 * checks that only the door's own payee in exact USDC on Base is paid, and keeps the day's spend
 * ledger. This plugin starts it with the agent's caps in its environment and asks it for things;
 * it never signs, never opens the key file and never talks to the door itself.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const PLUGIN_NAME = 'charter-elizaos-plugin';
export const PLUGIN_VERSION = '0.1.0';

/** A free read (offers, a lease) answers in seconds. A paid one waits for the host to open the lease; charter-mcp allows 90 s. */
export const FREE_CALL_TIMEOUT_MS = 45_000;
export const PAID_CALL_TIMEOUT_MS = 120_000;
const CONNECT_TIMEOUT_MS = 60_000;

export type ToolAnswer = { ok: true; value: unknown } | { ok: false; error: string };

export interface ConnectOptions {
  /** The command and its arguments, as `CHARTER_MCP_COMMAND` splits. */
  command: string[];
  /** The child's whole environment (see `charterEnv`). */
  env: Record<string, string>;
  /** charter-mcp's own log lines (its stderr). */
  log?: (line: string) => void;
  callTimeoutMs?: number;
}

interface RawToolResult {
  content?: unknown;
  isError?: boolean;
}

export class CharterMcpClient {
  private closed = false;
  private constructor(
    private readonly client: Client,
    private readonly transport: StdioClientTransport,
    private readonly callTimeoutMs: number,
    /** The environment the server was started with; the caps it reports must match it. */
    readonly env: Record<string, string>,
  ) {}

  /** Starts charter-mcp and completes the MCP handshake. Rejects when the command cannot run. */
  static async connect(o: ConnectOptions): Promise<CharterMcpClient> {
    const [cmd, ...args] = o.command;
    if (!cmd) throw new Error('no command runs charter-mcp');
    const transport = new StdioClientTransport({ command: cmd, args, env: o.env, stderr: 'pipe' });
    const client = new Client({ name: PLUGIN_NAME, version: PLUGIN_VERSION }, { capabilities: {} });
    const wrap = (e: unknown): Error =>
      new Error(
        `cannot start charter-mcp with \`${o.command.join(' ')}\`: ${e instanceof Error ? e.message : String(e)}. ` +
          'Install it (npm i -g charter-mcp) or set CHARTER_MCP_COMMAND to a command that runs it.',
      );
    let connected: CharterMcpClient;
    try {
      await client.connect(transport);
      connected = new CharterMcpClient(client, transport, o.callTimeoutMs ?? PAID_CALL_TIMEOUT_MS, { ...o.env });
    } catch (e) {
      await transport.close().catch(() => undefined);
      throw wrap(e);
    }
    transport.onerror = (e) => {
      connected.closed = true;
      o.log?.(`charter-mcp error: ${e.message}`);
    };
    transport.onclose = () => {
      connected.closed = true;
    };
    transport.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) if (line.trim() !== '') o.log?.(line);
    });
    return connected;
  }

  /** False once the server has gone; the service starts a new one. */
  get alive(): boolean {
    return !this.closed;
  }

  /**
   * One tool call. Never retried: a second paid call could pay twice. A refusal the server reports
   * (`isError`, which is how charter-mcp answers "Nothing was paid") comes back as `ok: false` with
   * its text; so does a timeout, saying that whether a payment was signed is unknown.
   */
  async call(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    if (this.closed) return { ok: false, error: 'charter-mcp is not running; nothing was sent or paid' };
    try {
      const result = (await this.client.callTool({ name, arguments: args }, undefined, { timeout: this.callTimeoutMs })) as RawToolResult;
      return parseResult(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const timedOut = /timed out|timeout/i.test(msg);
      return {
        ok: false,
        error: timedOut
          ? `charter-mcp did not answer ${name} within ${Math.round(this.callTimeoutMs / 1000)} s. Whether a payment was signed is unknown: read the wallet before paying again.`
          : `charter-mcp failed ${name}: ${msg}`,
      };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.client.close().catch(() => undefined);
    await this.transport.close().catch(() => undefined);
  }
}

/** What charter-mcp answers: one JSON document as text, or `Error: ...` with `isError` when it refused. */
export function parseResult(result: RawToolResult | undefined): ToolAnswer {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((c): c is { type: 'text'; text: string } => !!c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string')
    .map((c) => c.text)
    .join('\n');
  if (result?.isError) return { ok: false, error: text.replace(/^Error:\s*/, '') };
  if (text.trim() === '') return { ok: false, error: 'charter-mcp answered nothing' };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: true, value: text };
  }
}
