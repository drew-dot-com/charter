#!/usr/bin/env tsx
/**
 * Rent a Charter home through the Vercel AI SDK.
 *
 * The AI SDK's MCP client (`createMCPClient` from `@ai-sdk/mcp`) connects
 * to `charter-mcp` over stdio and loads its tools as AI SDK tools. This
 * example calls them in a fixed order, so it needs no model and no API
 * key; the same tool set drops into `generateText({ model, tools })`
 * unchanged:
 *
 *   charter_offers (free) -> charter_rent_home (paid, one hour)
 *     -> charter_lease (free, polled until the SSH address is published)
 *     -> charter_extend (paid, one more hour)
 *
 * A refused `charter_offers` stops the run before any paid call. Only an
 * SSH *public* key is read; charter-mcp validates it and enforces every
 * payment rule (caps, exact USDC on Base, the spend book).
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";

export const CHARTER_MCP = "charter-mcp@0.11.2";
export const CHARTER_TOOLS = [
  "charter_offers",
  "charter_rent_home",
  "charter_lease",
  "charter_extend",
] as const;
export type CharterToolName = (typeof CHARTER_TOOLS)[number];

/** One AI SDK tool, narrowed to the execute call this example makes. */
export interface CharterTool {
  execute(
    args: Record<string, unknown>,
    options: { toolCallId: string; messages: never[] },
  ): Promise<unknown>;
}
export type CharterTools = Partial<Record<CharterToolName, CharterTool>>;

export class UsageError extends Error {}
export class ToolRefusal extends Error {}

const PUBLIC_KEY_RE = /^(?:ssh|ecdsa|sk-ssh|sk-ecdsa)[A-Za-z0-9@._-]* [A-Za-z0-9+/=]{20,}(?: .*)?$/;
const USDC_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;

export interface Args {
  sshPublicKeyFile: string | null;
  offersOnly: boolean;
  pollIntervalSeconds: number;
  pollTimeoutSeconds: number;
  maxUsdcPerHour: string | null;
  maxUsdcPerDay: string | null;
}

function positiveUsdc(value: string, option: string): string {
  if (!USDC_RE.test(value) || Number(value) <= 0) {
    throw new UsageError(`${option} must be a plain USDC amount such as 0.02`);
  }
  return value;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    sshPublicKeyFile: null,
    offersOnly: false,
    pollIntervalSeconds: 60,
    pollTimeoutSeconds: 600,
    maxUsdcPerHour: null,
    maxUsdcPerDay: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    const needValue = () => {
      if (value === undefined) throw new UsageError(`${flag} needs a value`);
      i++;
      return value;
    };
    switch (flag) {
      case "--ssh-public-key-file":
        args.sshPublicKeyFile = needValue();
        break;
      case "--offers-only":
        args.offersOnly = true;
        break;
      case "--poll-interval-seconds":
        args.pollIntervalSeconds = Number(needValue());
        break;
      case "--poll-timeout-seconds":
        args.pollTimeoutSeconds = Number(needValue());
        break;
      case "--max-usdc-per-hour":
        args.maxUsdcPerHour = positiveUsdc(needValue(), flag);
        break;
      case "--max-usdc-per-day":
        args.maxUsdcPerDay = positiveUsdc(needValue(), flag);
        break;
      default:
        throw new UsageError(`unknown option ${flag}`);
    }
  }
  if (!args.offersOnly && args.sshPublicKeyFile === null) {
    throw new UsageError("--ssh-public-key-file is required (or pass --offers-only)");
  }
  if (!Number.isFinite(args.pollIntervalSeconds) || args.pollIntervalSeconds <= 0) {
    throw new UsageError("--poll-interval-seconds must be greater than zero");
  }
  if (!Number.isFinite(args.pollTimeoutSeconds) || args.pollTimeoutSeconds <= 0) {
    throw new UsageError("--poll-timeout-seconds must be greater than zero");
  }
  return args;
}

/** Read one SSH public-key line, refusing private-key paths unread. */
export function readPublicKey(pathText: string): string {
  const path = pathText.startsWith("~/") ? join(homedir(), pathText.slice(2)) : pathText;
  if (!path.toLowerCase().endsWith(".pub")) {
    throw new UsageError(
      "pass an SSH public-key file whose name ends in .pub; private-key files are never read",
    );
  }
  let text: string;
  try {
    if (!statSync(path).isFile()) throw new Error("not a file");
    text = readFileSync(path, "utf8");
  } catch {
    throw new UsageError(`SSH public-key file does not exist: ${path}`);
  }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1 || !PUBLIC_KEY_RE.test(lines[0] as string)) {
    throw new UsageError(
      "the file does not contain one SSH public-key line; pass the .pub file, never a private key",
    );
  }
  return lines[0] as string;
}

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

/** Only runtime basics plus CHARTER_* settings reach the MCP server. */
export function serverEnv(args: Args): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (FORWARDED_ENV.includes(key) || key.startsWith("CHARTER_")) env[key] = value;
  }
  if (args.maxUsdcPerHour !== null) env.CHARTER_MAX_USDC_PER_HOUR = args.maxUsdcPerHour;
  if (args.maxUsdcPerDay !== null) env.CHARTER_MAX_USDC_PER_DAY = args.maxUsdcPerDay;
  return env;
}

export async function connectCharter(args: Args): Promise<MCPClient> {
  return createMCPClient({
    transport: new StdioMCPTransport({
      command: "npx",
      args: ["-y", CHARTER_MCP],
      env: serverEnv(args),
    }),
    maxRetries: 0,
  });
}

interface ToolAnswer {
  data: Record<string, unknown> | null;
  error: string | null;
}

/** charter-mcp answers one JSON document as MCP text content. */
export function parseToolAnswer(output: unknown): ToolAnswer {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (typeof record.text === "string") texts.push(record.text);
      else if ("content" in record) collect(record.content);
      else if ("structuredContent" in record) collect(record.structuredContent);
    }
  };
  collect(output);
  const text = texts.join("\n").trim();
  // charter-mcp marks a refusal isError with an "Error: ..." text part.
  if (
    typeof output === "object" &&
    output !== null &&
    (output as Record<string, unknown>).isError === true
  ) {
    return { data: null, error: text.replace(/^Error:\s*/, "") || "the tool refused" };
  }
  if (text.startsWith("Error:")) return { data: null, error: text.slice(6).trim() };
  try {
    const data = JSON.parse(text) as unknown;
    if (typeof data === "object" && data !== null && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      return {
        data: record,
        error: typeof record.error === "string" && record.error ? record.error : null,
      };
    }
  } catch {
    // fall through to the unreadable answer below
  }
  return { data: null, error: text || "the tool returned no readable output" };
}

let callCount = 0;

async function call(
  tools: CharterTools,
  name: CharterToolName,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools[name];
  if (!tool) throw new ToolRefusal(`the Charter MCP server does not provide ${name}`);
  callCount++;
  const answer = parseToolAnswer(
    await tool.execute(args, { toolCallId: `charter-call-${callCount}`, messages: [] }),
  );
  if (answer.error !== null || answer.data === null) {
    throw new ToolRefusal(`${name} refused: ${answer.error ?? "no readable output"}`);
  }
  return answer.data;
}

function usableSsh(lease: Record<string, unknown>): Record<string, unknown> | null {
  const ssh = lease.ssh;
  if (typeof ssh !== "object" || ssh === null) return null;
  const how = (ssh as Record<string, unknown>).how;
  if (typeof how !== "string") return null;
  if (!how.startsWith("Plain SSH:") && !how.startsWith("The host is an onion address")) {
    return null;
  }
  return ssh as Record<string, unknown>;
}

export interface RunOptions {
  pollIntervalSeconds?: number;
  pollTimeoutSeconds?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic clock in milliseconds; injectable for tests. */
  now?: () => number;
}

/**
 * The fixed agent flow. `charter_offers` runs first and free; a refusal
 * there (or anywhere) ends the run with no later paid call.
 */
export async function runExample(
  tools: CharterTools,
  publicKey: string,
  options: RunOptions = {},
): Promise<Record<string, unknown>> {
  const pollIntervalSeconds = options.pollIntervalSeconds ?? 60;
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 600;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => performance.now());

  const offers = await call(tools, "charter_offers", {});
  const rented = await call(tools, "charter_rent_home", { sshKeys: [publicKey] });
  const leaseId = rented.leaseId;
  if (typeof leaseId !== "string" || !leaseId) {
    throw new ToolRefusal("charter_rent_home returned no leaseId");
  }

  // The limit covers the lease reads themselves, not only the sleeps
  // between them: a slow read that returns ready past the deadline must
  // not trigger the paid extension.
  const deadline = now() + pollTimeoutSeconds * 1000;
  const timeout = () =>
    new ToolRefusal(
      `the lease did not publish a usable SSH address before the polling limit; no extension was paid (lease ${leaseId})`,
    );
  for (;;) {
    if (now() >= deadline) throw timeout();
    const answer = await call(tools, "charter_lease", { leaseId });
    const lease = answer.lease;
    if (typeof lease !== "object" || lease === null) {
      throw new ToolRefusal(`charter_lease returned no lease object (lease ${leaseId})`);
    }
    const view = lease as Record<string, unknown>;
    if (view.state === "done" || view.state === "closed") {
      throw new ToolRefusal(
        `the lease ended before extension: ${String(view.closedReason ?? view.state)} (lease ${leaseId})`,
      );
    }
    const ssh = usableSsh(view);
    if (ssh === null && view.ssh != null) {
      throw new ToolRefusal(
        `the lease returned an SSH address that is not a usable login; no extension was paid (lease ${leaseId})`,
      );
    }
    if (ssh !== null) {
      if (now() >= deadline) throw timeout();
      const extension = await call(tools, "charter_extend", { leaseId, hours: 1 });
      if (extension.leaseId !== leaseId || extension.hoursPaid !== 1) {
        throw new ToolRefusal(`charter_extend did not confirm one paid hour (lease ${leaseId})`);
      }
      return {
        offers,
        leaseId,
        rent: rented,
        ssh,
        paidThrough: extension.paidThrough ?? view.paidThrough,
        extension,
      };
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw timeout();
    await sleep(Math.min(pollIntervalSeconds * 1000, remaining));
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let client: MCPClient | null = null;
  try {
    const args = parseArgs(argv);
    const publicKey = args.offersOnly ? null : readPublicKey(args.sshPublicKeyFile as string);
    client = await connectCharter(args);
    const tools = (await client.tools()) as unknown as CharterTools;
    if (args.offersOnly) {
      const offers = await call(tools, "charter_offers", {});
      console.log(JSON.stringify(offers, null, 2));
      return 0;
    }
    const payload = await runExample(tools, publicKey as string, {
      pollIntervalSeconds: args.pollIntervalSeconds,
      pollTimeoutSeconds: args.pollTimeoutSeconds,
    });
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof UsageError ? 2 : 1;
  } finally {
    await client?.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
