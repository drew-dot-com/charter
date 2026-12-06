#!/usr/bin/env node
// A working OpenAI Agents SDK agent that rents from Charter (issue #82).
//
//   node integrations/openai-agents/rent.mjs
//
// The agent runs charter-mcp as an MCP server and makes three calls, in this order:
//   1. charter_rent_home  (paid: one interval, signed by the charter-mcp wallet key)
//   2. charter_lease      (free: reads the lease's SSH address)
//   3. charter_extend     (paid: one more hour)
// Everything it may spend is bounded by charter-mcp's caps (CHARTER_MAX_USDC_PER_HOUR,
// CHARTER_MAX_USDC_PER_DAY) and, on top of those, by the input guardrail below, which refuses
// any extend above CHARTER_MAX_EXTEND_HOURS before the tool (and any payment) runs.
//
// Needs: OPENAI_API_KEY for the model, USDC on Base in the charter-mcp wallet (see README.md),
// and an SSH public key (CHARTER_SSH_PUBKEY, or the first match in ~/.ssh/*.pub). Never a private key.

import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agent, MCPServerStdio, run } from '@openai/agents';

/** The five charter tools this agent may use; every other tool on the server is hidden from the model. */
export const TOOLS = ['charter_offers', 'charter_wallet', 'charter_rent_home', 'charter_lease', 'charter_extend'];

export const DEFAULT_PROMPT = 'Rent me one Charter home with my SSH public key, show me the ssh line to get in, then extend it by one hour.';

/** How the example starts charter-mcp. Override with CHARTER_MCP="node --import tsx mcp/src/main.ts" to run the server in this repo. */
export const DEFAULT_MCP_COMMAND = 'npx -y charter-mcp';

/** The text of a tool answer as the SDK hands it back (a string, or the MCP content parts). */
export function outputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map((p) => p?.text ?? '').join('\n');
  return typeof output?.text === 'string' ? output.text : JSON.stringify(output);
}

/** The public part of the user's SSH key: CHARTER_SSH_PUBKEY, or the first usable line in ~/.ssh/*.pub. */
export function findSshPublicKey(env = process.env) {
  if (env.CHARTER_SSH_PUBKEY?.trim()) return env.CHARTER_SSH_PUBKEY.trim();
  const dir = join(homedir(), '.ssh');
  let files = [];
  try {
    files = readdirSync(dir).sort();
  } catch {
    // no ~/.ssh: the error below says what to set
  }
  for (const f of files) {
    if (!f.endsWith('.pub')) continue;
    const line = readFileSync(join(dir, f), 'utf8').trim();
    if (/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+/.test(line)) return line;
  }
  throw new Error('No SSH public key found. Set CHARTER_SSH_PUBKEY to the contents of your ~/.ssh/id_ed25519.pub (the public key only).');
}

/** What charter-mcp needs from this process: a PATH for npx, a HOME for ~/.charter, and every CHARTER_* setting. */
export function childEnv(env = process.env, extra = {}) {
  const keep = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|CHARTER_.*|npm_.*|NODE_.*)$/;
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => keep.test(k))), ...extra };
}

/** Refuses an extend above `maxHours` before charter-mcp (and its wallet) is ever asked. */
export function extendGuardrail(maxHours) {
  return {
    type: 'tool_input',
    name: 'cap the extend',
    run: async ({ toolCall }) => {
      if (toolCall.name !== 'charter_extend') return { behavior: { type: 'allow' } };
      let asked;
      try {
        asked = JSON.parse(toolCall.arguments || '{}').hours;
      } catch {
        asked = toolCall.arguments;
      }
      const hours = Number(asked);
      if (Number.isInteger(hours) && hours >= 1 && hours <= maxHours) return { behavior: { type: 'allow' } };
      return {
        behavior: {
          type: 'rejectContent',
          message: maxHours < 1
            ? `Refused: this agent never extends a lease (CHARTER_MAX_EXTEND_HOURS=${maxHours}). Nothing was paid.`
            : `Refused: this agent extends a lease by 1 to ${maxHours} hour(s) at a time, not ${asked}. Nothing was paid. Call charter_extend again with a smaller number of hours.`,
        },
      };
    },
  };
}

/** The MCP server the agent talks to. `extra` is merged over the inherited environment (the test points it at a fake door). */
export function charterMcp({ command = DEFAULT_MCP_COMMAND, env = {}, cwd, maxExtendHours = Number(process.env.CHARTER_MAX_EXTEND_HOURS ?? 1) } = {}) {
  return new MCPServerStdio({
    name: 'charter',
    fullCommand: command,
    env: childEnv(process.env, env),
    cwd,
    stderr: 'inherit',
    cacheToolsList: true,
    toolFilter: { allowedToolNames: TOOLS },
    toolInputGuardrails: [extendGuardrail(maxExtendHours)],
  });
}

/** The agent. `model` defaults to the SDK's default (OPENAI_DEFAULT_MODEL, else gpt-5.6-luna). */
export function buildAgent({ model, mcp = charterMcp(), sshKey = findSshPublicKey(), maxExtendHours = Number(process.env.CHARTER_MAX_EXTEND_HOURS ?? 1) } = {}) {
  return new Agent({
    name: 'Charter renter',
    model,
    instructions: [
      'You rent one Linux home on Charter for the user through the charter MCP server, in exactly three tool calls:',
      '1. charter_rent_home with the user\'s SSH public key below (paid: one interval, from this server\'s wallet).',
      '2. charter_lease with the lease id from step 1 (free) to read the lease\'s SSH address; quote its "how" line so the user can ssh in.',
      `3. charter_extend with that lease id and hours 1 (paid: one more hour). Never ask for more than ${maxExtendHours} hour(s) at a time.`,
      'Never rent a second home. Finish by reporting the lease id, the ssh line, and from each paid answer the USDC spent and the transaction hash.',
      '',
      `The user's SSH public key: ${sshKey}`,
    ].join('\n'),
    mcpServers: [mcp],
  });
}

/** Runs the agent once with its MCP server connected, and closes the server afterwards. */
export async function runAgent(agent, prompt, options) {
  const server = agent.mcpServers[0];
  await server.connect();
  try {
    return await run(agent, prompt, options);
  } finally {
    await server.close();
  }
}

/** Runs the agent once, prints its answer and every tool answer, and stops the MCP server. */
export async function main(prompt = process.argv.slice(2).join(' ') || DEFAULT_PROMPT, deps = {}) {
  const agent = buildAgent(deps);
  const result = await runAgent(agent, prompt, { maxTurns: 8 });
  for (const item of result.newItems) {
    if (item.type === 'tool_call_output_item') console.log(`\n[${item.name}] ${outputText(item.output)}`);
  }
  console.log(`\n${result.finalOutput ?? '(the agent stopped without a final answer)'}`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
