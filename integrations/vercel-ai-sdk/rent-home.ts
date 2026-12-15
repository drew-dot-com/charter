/**
 * A Vercel AI SDK agent that rents a Linux home on Charter, reads its SSH address, and pays one more hour.
 *
 *   npx tsx rent-home.ts ~/.ssh/charter_home.pub
 *
 * The tools are charter-mcp's, over stdio: `charter_offers`, `charter_rent_home`, `charter_lease` and
 * `charter_extend`. `generateText` runs the tool loop and `CharterScriptedModel` chooses each call (see
 * scripted-model.ts); charter-mcp signs and caps the payments. A run that reaches the end pays two
 * intervals: the open and the extend. A refused `charter_offers` ends it before any paid call.
 *
 * Settings: CHARTER_MCP (a local charter-mcp entry file instead of the published package), CHARTER_POLL_MS
 * (between two reads of the lease, default 5000), CHARTER_MAX_POLLS (reads before giving up on the SSH
 * address, default 60), CHARTER_SSH_KEY_FILE (the key file when no argument is given); every CHARTER_*
 * setting of charter-mcp's own (CHARTER_DOOR_URL, CHARTER_MAX_USDC_PER_HOUR, ...) is passed on to it.
 *
 * Exit code: 0 the home is rented and extended; 1 the run stopped and pays nothing more (before any paid call, at a
 * refused rent or extend, or once no SSH address came in CHARTER_MAX_POLLS reads); 2 the run ended with the home
 * open and no final answer.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateText, stepCountIs } from 'ai';
import { CHARTER_MCP_PACKAGE, connectCharter } from './charter-mcp.js';
import { CharterScriptedModel, PROVIDER, MODEL_ID, SSH_KEY_LINE, SYSTEM_PROMPT, outputText } from './scripted-model.js';

export const USAGE = `usage: npx tsx rent-home.ts [keys.pub] [--json]

  keys.pub        a file of SSH public key lines (default: CHARTER_SSH_KEY_FILE, then ~/.ssh/id_ed25519.pub)
  --json          print the report only, as one JSON document

The run rents a Charter home through charter-mcp (${CHARTER_MCP_PACKAGE}), reads its SSH address, and
extends it one hour: two paid intervals. charter-mcp pays from the wallet at ~/.charter/mcp.key, within
its caps (CHARTER_MAX_USDC_PER_HOUR, CHARTER_MAX_USDC_PER_DAY).`;

export interface Report {
  /** `extended`: open, SSH address read, one hour paid. `stopped`: the run refused to go on. `incomplete`: the run ended with the home open but no extend. */
  outcome: 'extended' | 'stopped' | 'incomplete';
  /** Why the run stopped or is incomplete. */
  reason?: string;
  model: string;
  charterMcp: string;
  /** The tools called, in order. */
  calls: string[];
  steps: number;
  finishReason: string;
  stoppedBy?: string;
  leaseId?: string;
  offerId?: string;
  state?: string;
  /** `ssh -p <port> tenant@<host>` once the door publishes the address. */
  ssh?: string;
  open?: { paidUsdc?: string; paidThrough?: string; tx?: string };
  extend?: { hoursPaid?: number; paidUsdc?: string; paidThrough?: string; txs?: string[]; stopped?: string };
  text: string;
}

/** The SSH public key lines of a file. A private key file is refused: only public keys ever leave this machine. */
export function readPublicKeyFile(file: string): string[] {
  if (!existsSync(file)) throw new Error(`no key file at ${file}. Pass the path of an SSH public key (.pub), or set CHARTER_SSH_KEY_FILE.`);
  const text = readFileSync(file, 'utf8');
  if (/PRIVATE KEY/.test(text)) throw new Error(`${file} holds a private key. Pass the public key (.pub) instead; the private key never leaves this machine.`);
  const keys = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => SSH_KEY_LINE.test(l));
  if (keys.length === 0) throw new Error(`${file} holds no SSH public key line (ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa).`);
  return keys;
}

/** The run's report, from the tool results `generateText` collected. */
export function reportOf(results: Array<{ toolName: string; output: unknown; isError?: boolean }>, o: { charterMcp: string; steps: number; finishReason: string; stoppedBy?: string | undefined; stopped?: boolean; reason?: string; text: string }): Report {
  const parsed = results.map((r) => {
    const text = outputText(r.output);
    let value: any;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    return { name: r.toolName, ok: r.isError !== true && !/^Error:/.test(text), text, value };
  });
  const rent = parsed.find((r) => r.name === 'charter_rent_home');
  const lease = [...parsed].reverse().find((r) => r.name === 'charter_lease' && r.value?.lease);
  const extend = parsed.find((r) => r.name === 'charter_extend');
  const extended = extend !== undefined && extend.ok && Number(extend.value?.hoursPaid) >= 1;
  const failed = parsed.filter((r) => !r.ok).at(-1);
  const out: Report = {
    outcome: extended ? 'extended' : o.stopped ? 'stopped' : 'incomplete',
    ...(o.reason ? { reason: o.reason } : failed ? { reason: failed.text.slice(0, 300) } : {}),
    model: `${PROVIDER}/${MODEL_ID}`,
    charterMcp: o.charterMcp,
    calls: parsed.map((r) => r.name),
    steps: o.steps,
    finishReason: o.finishReason,
    ...(o.stoppedBy ? { stoppedBy: o.stoppedBy } : {}),
    ...(rent?.value?.leaseId ? { leaseId: String(rent.value.leaseId) } : {}),
    ...(rent?.value?.offerId ? { offerId: String(rent.value.offerId) } : {}),
    ...(lease ? { state: String(lease.value.lease.state) } : {}),
    ...(lease?.value?.lease?.ssh?.host ? { ssh: `ssh -p ${lease.value.lease.ssh.port} tenant@${lease.value.lease.ssh.host}` } : {}),
    ...(rent?.ok ? { open: { ...(rent.value?.paidUsdc !== undefined ? { paidUsdc: String(rent.value.paidUsdc) } : {}), ...(rent.value?.paidThrough ? { paidThrough: String(rent.value.paidThrough) } : {}), ...(rent.value?.tx ? { tx: String(rent.value.tx) } : {}) } } : {}),
    ...(extend ? { extend: { ...(extend.value?.hoursPaid !== undefined ? { hoursPaid: Number(extend.value.hoursPaid) } : {}), ...(extend.value?.paidUsdc !== undefined ? { paidUsdc: String(extend.value.paidUsdc) } : {}), ...(extend.value?.paidThrough ? { paidThrough: String(extend.value.paidThrough) } : {}), ...(Array.isArray(extend.value?.txs) ? { txs: extend.value.txs.map(String) } : {}), ...(extend.value?.stopped ? { stopped: String(extend.value.stopped) } : {}) } } : {}),
    text: o.text,
  };
  return out;
}

/** Runs the agent. `keys` are SSH public key lines; `env` is this process's settings. */
export async function rentHome(keys: string[], o: { env?: NodeJS.ProcessEnv; log?: (line: string) => void; command?: { command: string; args: string[] } } = {}): Promise<Report> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const num = (k: string, d: number): number => {
    const v = env[k]?.trim();
    return v && /^\d+$/.test(v) ? Number(v) : d;
  };
  const pollMs = num('CHARTER_POLL_MS', 5_000);
  const maxPolls = num('CHARTER_MAX_POLLS', 60);
  const charter = await connectCharter({ log, env, command: o.command });
  try {
    const model = new CharterScriptedModel({ sshKeys: keys, maxPolls, pollMs });
    // offers, rent, at most maxPolls reads of the lease, the extend, the final answer.
    const result = await generateText({
      model,
      tools: charter.tools,
      system: SYSTEM_PROMPT,
      prompt: [`Rent me a Linux home on Charter and keep it one extra hour. Log me in with this SSH public key:`, ...keys, '', 'Call charter_offers first, and stop before any paid call if it is refused or shows no home for me.'].join('\n'),
      stopWhen: stepCountIs(maxPolls + 4),
    });
    return reportOf(result.toolResults as unknown as Array<{ toolName: string; output: unknown; isError?: boolean }>, {
      charterMcp: charter.version,
      steps: result.steps.length,
      finishReason: String(result.finishReason),
      stoppedBy: result.stoppedBy,
      stopped: model.last?.stopped === true,
      reason: model.last?.stopped ? model.last.text : undefined,
      text: result.text,
    });
  } finally {
    await charter.close();
  }
}

const main = async (): Promise<number> => {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const json = argv.includes('--json');
  const file = argv.find((a) => !a.startsWith('-')) || process.env.CHARTER_SSH_KEY_FILE?.trim() || join(homedir(), '.ssh', 'id_ed25519.pub');
  const keys = readPublicKeyFile(file);
  const report = await rentHome(keys);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (report.leaseId) console.log(`lease ${report.leaseId}${report.ssh ? `: ${report.ssh}` : ''} (${report.state ?? 'no read yet'})`);
    if (report.open) console.log(`open: ${report.open.paidUsdc ?? '?'} USDC through ${report.open.paidThrough ?? '?'}${report.open.tx ? `, tx ${report.open.tx}` : ''}`);
    if (report.extend) console.log(`extend: ${report.extend.hoursPaid ?? 0} hour(s) through ${report.extend.paidThrough ?? '?'}${report.extend.txs?.length ? `, tx ${report.extend.txs.join(', ')}` : ''}${report.extend.stopped ? ` (stopped: ${report.extend.stopped})` : ''}`);
    console.log(report.text);
    console.log(JSON.stringify(report));
  }
  return report.outcome === 'extended' ? 0 : report.outcome === 'stopped' ? 1 : 2;
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`${(e as Error)?.message ?? String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
