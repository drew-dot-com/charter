import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A tenant who agreed to be named. `handle` has no leading '@'. */
export interface Optin { name: string; handle?: string }
/** Keys are lowercased: wallet addresses for renters, grant ids, host ids. */
export interface Optins { renters: Record<string, Optin>; grants: Record<string, Optin>; hosts: Record<string, Optin> }
export interface Rules { banned: string[] }
/** leads.json: what the leads loop searches X for, and its daily limits. */
export interface LeadsConfig { queries: string[]; maxPerDay: number; maxReadsPerDay: number; everyHours: number }
/** `leads` is absent when there is no leads.json: the leads loop is off. */
export interface ConfigFiles { factsMd: string; rules: Rules; optins: Optins; blocklist: Set<string>; leads?: LeadsConfig }

export const LEADS_DEFAULTS = { maxPerDay: 5, maxReadsPerDay: 40, everyHours: 6 };
const LEADS_MAX_QUERIES = 8;
const LEADS_MAX_QUERY_CHARS = 200;

/** leads.json checked field by field: a bad file throws, so a typo never searches for the wrong thing. */
function leadsOf(raw: unknown): LeadsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('leads.json must be an object');
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.queries) || o.queries.some((q) => typeof q !== 'string')) throw new Error('leads.json: queries must be an array of strings');
  const queries = [...new Set((o.queries as string[]).map((q) => q.trim()).filter(Boolean))];
  if (queries.length > LEADS_MAX_QUERIES) throw new Error(`leads.json: at most ${LEADS_MAX_QUERIES} queries`);
  if (queries.some((q) => q.length > LEADS_MAX_QUERY_CHARS)) throw new Error(`leads.json: a query is longer than ${LEADS_MAX_QUERY_CHARS} characters`);
  const num = (k: keyof typeof LEADS_DEFAULTS, max: number): number => {
    const v = o[k];
    if (v === undefined) return LEADS_DEFAULTS[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw new Error(`leads.json: ${k} must be a whole number from 1 to ${max}`);
    return v;
  };
  return { queries, maxPerDay: num('maxPerDay', 20), maxReadsPerDay: num('maxReadsPerDay', 200), everyHours: num('everyHours', 24) };
}

export const DEFAULT_BANNED = ['token', 'airdrop', 'presale', 'guarantee', 'escape', 'jailbreak', 'unfenced', 'toon'];

/** The file parsed as JSON: a parse failure throws naming the file, never a raw SyntaxError. */
function parseFile(name: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`${name} does not parse: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The file's text, or undefined when it does not exist. Any other read error propagates. */
function read(dir: string, name: string): string | undefined {
  try {
    return readFileSync(join(dir, name), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

const bare = (h: string): string => h.trim().replace(/^@+/, '');

function optinMap(raw: unknown): Record<string, Optin> {
  const out: Record<string, Optin> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const { name, handle } = v as { name?: unknown; handle?: unknown };
    if (typeof name !== 'string' || !name.trim()) continue;
    const o: Optin = { name: name.trim() };
    if (typeof handle === 'string' && bare(handle)) o.handle = bare(handle);
    out[k.trim().toLowerCase()] = o;
  }
  return out;
}

/**
 * Loads the files Drew edits: facts.md, rules.json, optins.json, blocklist.json. An absent file takes its default
 * (nobody opted in, nobody blocked); a file that exists but does not parse throws, so a typo never opens the gates.
 * The effective banned list is the union of DEFAULT_BANNED and
 * the words in rules.json (lowercased, deduped): the file can add words, never remove one, and `toon` is always present.
 * blocklist.json must be an array of strings; any other shape throws. rules.json must be an object whose
 * banned, when present, is an array of strings; any other shape throws, so added banned words are never
 * silently dropped. leads.json is optional: absent, the leads loop is off; present but malformed, it throws.
 */
export function loadConfigFiles(dir: string): ConfigFiles {
  const factsMd = read(dir, 'facts.md') ?? '';

  const rulesText = read(dir, 'rules.json');
  const rulesRaw = rulesText === undefined ? undefined : parseFile('rules.json', rulesText);
  let fromFile: string[] | undefined;
  if (rulesRaw !== undefined) {
    if (!rulesRaw || typeof rulesRaw !== 'object' || Array.isArray(rulesRaw)) throw new Error('rules.json must be an object');
    const bannedRaw = (rulesRaw as { banned?: unknown }).banned;
    if (bannedRaw !== undefined) {
      if (!Array.isArray(bannedRaw) || bannedRaw.some((w) => typeof w !== 'string')) throw new Error('rules.json: banned must be an array of strings');
      fromFile = bannedRaw as string[];
    }
  }
  const banned = [...new Set([...DEFAULT_BANNED, ...(fromFile ?? []), 'toon'].map((w) => w.trim().toLowerCase()).filter(Boolean))];

  const optText = read(dir, 'optins.json');
  const optParsed = optText === undefined ? {} : parseFile('optins.json', optText);
  if (!optParsed || typeof optParsed !== 'object' || Array.isArray(optParsed)) throw new Error('optins.json must be an object');
  const optRaw = optParsed as Record<string, unknown>;
  const optins: Optins = { renters: optinMap(optRaw.renters), grants: optinMap(optRaw.grants), hosts: optinMap(optRaw.hosts) };

  const blockText = read(dir, 'blocklist.json');
  const blockRaw = blockText === undefined ? [] : parseFile('blocklist.json', blockText);
  if (!Array.isArray(blockRaw) || blockRaw.some((h) => typeof h !== 'string')) throw new Error('blocklist.json must be an array of handle strings');
  const blocklist = new Set((blockRaw as string[]).map((h) => bare(h).toLowerCase()).filter(Boolean));

  const leadsText = read(dir, 'leads.json');
  const leads = leadsText === undefined ? undefined : leadsOf(parseFile('leads.json', leadsText));

  return leads ? { factsMd, rules: { banned }, optins, blocklist, leads } : { factsMd, rules: { banned }, optins, blocklist };
}
