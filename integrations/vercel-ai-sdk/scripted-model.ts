/**
 * The model behind the example: a small, deterministic implementation of the AI SDK's `LanguageModelV4`
 * interface, `CharterScriptedModel`. It reads the tool results in the prompt it is given, like any model,
 * and answers with the next tool call of the rent:
 *
 *  1. `charter_offers` (free): the machines on sale; a refusal, or no home with a free slot within the
 *     server's hourly cap, ends the run before any paid call;
 *  2. `charter_rent_home` (paid, one interval) with the SSH public keys of the request;
 *  3. `charter_lease` (free), again until the door publishes the home's SSH address, at most `maxPolls` times;
 *  4. `charter_extend` (paid, one interval);
 *  5. a last text with the outcome.
 *
 * It makes no API call, so the example needs no model key. The same scripted model is used for the real paid
 * run; it is not a test-only substitute. Swap it for a provider model in `rent-home.ts` to let a real model
 * drive the same tools.
 */
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Prompt } from '@ai-sdk/provider';

export const PROVIDER = 'charter-scripted';
export const MODEL_ID = 'rent-home-v1';

export const SYSTEM_PROMPT = [
  'You rent a Linux home on Charter through the charter-mcp tools, and pay for it from the server\'s wallet.',
  'Procedure: call charter_offers first. If it fails, or no machine runs charter-home with a free slot at or under maxUsdcPerHour, say so and stop: do not pay.',
  'Otherwise call charter_rent_home once with the SSH public key line of the request (public keys only).',
  'Read the lease with charter_lease until it shows ssh; the first reads often have none while the host opens the home.',
  'Then call charter_extend with hours 1, and report the lease id, the ssh line (ssh -p <port> tenant@<host>), the paid-through time and the transaction hashes.',
  'Never call charter_extend more than once, never pay for more than one hour, and never retry a refused paid call.',
].join('\n');

export interface ToolOutcome {
  name: string;
  ok: boolean;
  /** The tool's text as the model sees it. */
  text: string;
  /** The same text parsed as JSON when it is JSON. */
  value: any;
}

export interface Move {
  tool?: { name: string; args: Record<string, unknown> };
  /** A final answer: the run is over. */
  text?: string;
  /** Whether the final answer is a refusal to go on. */
  stopped?: boolean;
  /** Milliseconds to wait before the next tool call (a repeated lease read). */
  waitMs?: number;
}

export interface Plan {
  /** SSH public key lines, read from the request. */
  sshKeys: string[];
  /** The most reads of the lease before the run gives up waiting for the SSH address. */
  maxPolls: number;
  /** The pause between two reads of the lease; the door caches a status for 5 s. */
  pollMs: number;
}

/** One SSH public key line: the key types charter-mcp accepts, with or without a comment. */
export const SSH_KEY_LINE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/;

/** The text of a tool result's output, in the forms the AI SDK hands it to a model (text, json, content parts) or keeps in `toolResults` (the MCP envelope, an error flag). */
export function outputText(o: unknown): string {
  if (typeof o === 'string') return o;
  if (o == null) return '';
  if (Array.isArray(o)) return o.map(outputText).filter(Boolean).join('\n');
  if (typeof o !== 'object') return String(o);
  const v = o as { type?: unknown; value?: unknown; text?: unknown; content?: unknown };
  if (Array.isArray(v.content)) return outputText(v.content);
  if (typeof v.text === 'string') return v.text;
  if (v.type === 'content') return outputText(v.value);
  if (typeof v.value === 'string') return v.value;
  if (v.value !== undefined) return JSON.stringify(v.value);
  return JSON.stringify(o);
}

function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every tool result of the prompt so far, in order, with the server's answer parsed. */
export function outcomes(prompt: LanguageModelV4Prompt): ToolOutcome[] {
  const out: ToolOutcome[] = [];
  for (const m of prompt) {
    const parts = typeof m.content === 'string' ? [] : (m.content as any[]);
    for (const p of parts) {
      if (p?.type !== 'tool-result') continue;
      const text = outputText(p.output);
      const error = (p as { isError?: unknown }).isError === true || /^error/.test(String((p.output as { type?: unknown })?.type)) || /^Error:/.test(text);
      out.push({ name: String(p.toolName), ok: !error, text, value: parse(text) });
    }
  }
  return out;
}

const stop = (text: string): Move => ({ text, stopped: true });
const call = (name: string, args: Record<string, unknown>, waitMs = 0): Move => ({ tool: { name, args }, waitMs });

function pickOffer(offers: any): { offerId: string; usdcPerInterval: string } | undefined {
  const list: any[] = Array.isArray(offers?.offers) ? offers.offers : [];
  const cap = Number(offers?.maxUsdcPerHour);
  return list.find(
    (o) =>
      Array.isArray(o?.images) && o.images.includes('charter-home') && o.home != null && o.home.free !== 0 &&
      /^\d+(\.\d+)?$/.test(String(o.usdcPerInterval)) && Number(o.usdcPerInterval) > 0 && Number(o.usdcPerInterval) <= cap,
  );
}

/** The next move, from the tool results so far. Pure: the same prompt gives the same move. */
export function decide(results: ToolOutcome[], plan: Plan): Move {
  const last = results[results.length - 1];
  if (plan.sshKeys.length === 0) return stop('No SSH public key line in the request, so there is nothing to open the home with; nothing was paid.');
  if (!last) return call('charter_offers', {});

  if (last.name === 'charter_offers') {
    if (!last.ok) return stop(`Stopped before any paid call: charter_offers was refused (${last.text.slice(0, 300)}).`);
    const fit = pickOffer(last.value);
    if (!fit) return stop('Stopped before any paid call: no machine on sale runs charter-home with a free slot at or under maxUsdcPerHour (charter_offers). Try again later.');
    return call('charter_rent_home', { sshKeys: plan.sshKeys });
  }

  if (last.name === 'charter_rent_home') {
    const leaseId = String(last.value?.leaseId ?? '');
    if (!last.ok || !/^[0-9a-f]{32}$/.test(leaseId)) return stop(`Stopped: the rent was refused (${last.text.slice(0, 300)}).`);
    return call('charter_lease', { leaseId });
  }

  if (last.name === 'charter_lease') {
    const lease = last.value?.lease;
    const leaseId = String(lease?.leaseId ?? '');
    if (!last.ok || !lease) return stop(`Stopped: the lease could not be read (${last.text.slice(0, 300)}).`);
    if (lease.state === 'closed' || lease.state === 'done') return stop(`Stopped: the lease ${leaseId} is over (${lease.closedReason ?? lease.state}); nothing to extend.`);
    if (!lease.ssh?.host) {
      const reads = results.filter((r) => r.name === 'charter_lease' && r.value?.lease?.leaseId === leaseId).length;
      return reads >= plan.maxPolls
        ? stop(`Stopped: the SSH address of lease ${leaseId} was not published in ${reads} reads. The home is open and paid through ${lease.paidThrough}; read it later with charter_lease, then extend.`)
        : call('charter_lease', { leaseId }, plan.pollMs);
    }
    return results.some((r) => r.name === 'charter_extend')
      ? stop(`Stopped: lease ${leaseId} was read again after its extend; the run pays no more.`)
      : call('charter_extend', { leaseId, hours: 1 });
  }

  if (last.name === 'charter_extend') {
    const lease = [...results].reverse().find((r) => r.name === 'charter_lease' && r.value?.lease?.ssh?.host)?.value.lease;
    const leaseId = String(lease?.leaseId ?? last.value?.leaseId ?? '');
    if (!last.ok || last.value?.hoursPaid < 1) return stop(`Stopped: the extend was refused (${last.text.slice(0, 300)}). The home ${leaseId} stays open and paid through ${lease?.paidThrough ?? 'its first interval'}.`);
    const rent = results.find((r) => r.name === 'charter_rent_home')?.value;
    return {
      text:
        `Rented lease ${leaseId}: ssh -p ${lease.ssh.port} tenant@${lease.ssh.host}. ` +
        `Open: ${rent?.paidUsdc ?? '?'} USDC through ${lease.paidThrough}${rent?.tx ? ` (tx ${rent.tx})` : ''}. ` +
        `Extended ${Number(last.value.hoursPaid)} hour(s): ${last.value.paidUsdc ?? '?'} USDC through ${last.value.paidThrough}` +
        ` (${(last.value.txs ?? []).join(', ') || 'no transaction hash in the answer'}).`,
    };
  }

  return stop(`Stopped: ${last.name} is not a tool of this run.`);
}

export class CharterScriptedModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  readonly provider = PROVIDER;
  readonly modelId = MODEL_ID;
  readonly supportedUrls = {};
  /** The move of the last step, for the caller's report. */
  last?: Move;

  constructor(private readonly plan: Plan) {}

  async doGenerate({ prompt }: LanguageModelV4CallOptions) {
    const move = (this.last = decide(outcomes(prompt), this.plan));
    if (move.waitMs) await new Promise((r) => setTimeout(r, move.waitMs));
    return {
      content: move.tool
        ? [{ type: 'tool-call' as const, toolCallId: `call_${move.tool.name}_${prompt.length}`, toolName: move.tool.name, input: JSON.stringify(move.tool.args) }]
        : [{ type: 'text' as const, text: move.text ?? '' }],
      finishReason: { unified: move.tool ? ('tool-calls' as const) : ('stop' as const), raw: undefined },
      usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } },
      warnings: [],
    };
  }

  async doStream(): Promise<never> {
    throw new Error(`${PROVIDER}/${MODEL_ID} answers in one step: call it with generateText, not streamText`);
  }
}
