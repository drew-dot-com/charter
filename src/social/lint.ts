import type { FactSheet } from './facts.js';
import type { Rules } from './files.js';

export const X_MAX_CHARS = 280;
/** X wraps every link in t.co, which counts as 23 characters. */
const URL_CHARS = 23;

export interface LintCtx {
  facts: FactSheet;
  rules: Rules;
  siteHost: string;
  replyToHandle?: string;
  selfHandle?: string;
  /** The length limit; defaults to X_MAX_CHARS. */
  maxChars?: number;
}

const LINK_CHARS = "A-Za-z0-9\\-._~:/?#@!$&'*+,;=%";
const SCHEME_URL = new RegExp(`https?://[${LINK_CHARS}]*`, 'gi');
const BARE_DOMAIN = new RegExp(`(?<![\\w@.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}(?::\\d+)?(?:/[${LINK_CHARS}]*)?`, 'gi');
/** What may directly follow a link token: whitespace, end of text, or sentence punctuation. */
const AFTER_LINK = /^(?:\s|$|[.,!?:;)']+(?:\s|$))/;
const TRAILING_PUNCT = /[.,!?:;)']+$/;
const PLACEHOLDER = '\u0001';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lowercase host without scheme, path or a leading "www.". */
function hostOf(raw: string): string {
  return raw.toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0]!.replace(/^www\./, '');
}

/** Scheme-less, lowercased, no trailing slash: "basescan.org/tx/0x..". */
function canonical(raw: string): string {
  return raw.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
}

/** Every link in the text (with or without scheme), the text with each replaced by a placeholder, and token-level problems. */
function extractLinks(text: string): { links: string[]; stripped: string; problems: string[] } {
  const links: string[] = [];
  const problems: string[] = [];
  const take = (m: string, offset: number, whole: string): string => {
    const clean = m.replace(TRAILING_PUNCT, '');
    if (!AFTER_LINK.test(whole.slice(offset + m.length))) problems.push(`link followed by text: ${clean}`);
    const rest = clean.replace(/^https?:\/\//i, '');
    if (rest.includes('://') || rest.includes('@') || /[!',;*+=](?:[a-z0-9-]+\.)+[a-z]{2,}/i.test(rest.replace(/^[^/?#]*/, ''))) {
      problems.push(`malformed link: ${clean}`);
    }
    links.push(clean);
    return PLACEHOLDER + m.slice(clean.length);
  };
  const stripped = text.replace(SCHEME_URL, take).replace(BARE_DOMAIN, take);
  return { links, stripped, problems };
}

function linkProblem(link: string, ctx: LintCtx): string | undefined {
  const host = hostOf(link);
  const path = canonical(link).slice(host.length);
  if (host === hostOf(ctx.siteHost)) return undefined;
  if (host === 'basescan.org') {
    const ok = ctx.facts.txLinks.some((t) => canonical(t) === canonical(link));
    return ok ? undefined : `basescan link not in the fact sheet: ${link}`;
  }
  if (host === 'x.com' || host === 'twitter.com') {
    const m = /^\/([^/]+)\/status\/\d+$/.exec(path);
    if (m && ctx.selfHandle && m[1]!.toLowerCase() === ctx.selfHandle.toLowerCase()) return undefined;
    return `x.com link is not one of our own posts: ${link}`;
  }
  return `link to a host that is not allowed: ${host}`;
}

/** Numbers, with a leading minus when it directly precedes the digits and is not itself preceded by a digit (so a range like 5-10 still reads 5 and 10, and a date like 2026-12-06 stays unsigned). Commas are removed only inside proper thousands groups, any other comma separates numbers. */
function numbersIn(text: string): string[] {
  // an exponent tail is part of the number: without it '1e3' splits into '1' and '3', each separately known (#303)
  const re = /(?<!\d)-?\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?(?:[eE][+-]?\d+)?|(?<!\d)-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  return (text.match(re) ?? []).map((n) => n.replace(/,/g, ''));
}

/**
 * A banned word as a whole word in lowercased text, its letters allowed to be split by any run of non-alphanumerics
 * ("t o k e n", "t.o.k.e.n"), with an optional inflection ("tokens", "escaped", "jailbreaking"). Inflections that
 * change the stem count too: a final silent e drops before -ing/-er/-est ("escaping", "escaper"), a final
 * consonant + y becomes i ("parties", "partied"), and a final consonant after a single vowel doubles
 * ("stopping", "stopped", "airdropping"). Agent and adverb suffixes (-er, -ers, -est, -ly) count as well.
 * Shared by lint and the reply pre-filter.
 */
export function bannedWordRe(word: string): RegExp {
  const letters = Array.from(word.toLowerCase().trim()).filter((c) => /\S/.test(c));
  const joined = (ls: string[]): string => ls.map(escapeRe).join('[^a-z0-9]*');
  const alts = [`${joined(letters)}(?:s|es|d|ed|ing|er|ers|est|ly)?`];
  const last = letters[letters.length - 1];
  const prev = letters[letters.length - 2];
  const beforePrev = letters[letters.length - 3];
  const isVowel = (c: string | undefined): boolean => c !== undefined && 'aeiou'.includes(c);
  const isConsonant = (c: string | undefined): boolean => c !== undefined && /[a-z]/.test(c) && !isVowel(c);
  // escape -> escaping/escaper. A word ending in -ee keeps both before -ing (guarantee -> guaranteeing, the
  // plain suffix above) but drops one before -er (guaranteer).
  if (last === 'e' && isConsonant(prev)) alts.push(`${joined(letters.slice(0, -1))}(?:ing|er|ers|est)`);
  if (last === 'e' && prev === 'e') alts.push(`${joined(letters.slice(0, -1))}(?:er|ers)`);
  // value -> valuing/valuer: vowel + e (other than -ee) also drops the e.
  if (last === 'e' && isVowel(prev) && prev !== 'e') alts.push(`${joined(letters.slice(0, -1))}(?:ing|er|ers|est)`);
  // die -> dying, lie -> lying: final -ie becomes y before -ing.
  if (last === 'e' && prev === 'i') alts.push(`${joined([...letters.slice(0, -2), 'y'])}ing`);
  // party -> parties/partied/partier; a vowel + y keeps the y (the plain suffix above).
  if (last === 'y' && isConsonant(prev)) alts.push(`${joined([...letters.slice(0, -1), 'i'])}(?:es|ed|er|ers|est|ly)`);
  // stop -> stopping/stopped/stopper; airdrop -> airdropping. Only after one vowel, and never w/x/y.
  if (isConsonant(last) && !'wxy'.includes(last!) && isVowel(prev) && isConsonant(beforePrev)) {
    alts.push(`${joined(letters)}${escapeRe(last!)}(?:ed|ing|er|ers|est)`);
  }
  return new RegExp(`(?<![a-z0-9])(?:${alts.join('|')})(?![a-z0-9])`);
}

/** Deterministic gate: returns the reasons a text may not be published. Empty means pass. */
export function lint(text: string, ctx: LintCtx): string[] {
  const out: string[] = [];
  if (text.trim() === '') return ['empty text'];

  if (/[^\x20-\x7E\n]/.test(text)) out.push('non-ASCII character');
  if (/[\u2012\u2013\u2014\u2015]|--/.test(text)) out.push('contains a dash');
  if (/[<>`{}|\\^]/.test(text)) out.push('forbidden character');
  if (/\$\p{L}/u.test(text)) out.push('contains a $ticker');
  if (/#[\p{L}\p{N}_]/u.test(text)) out.push('contains a hashtag');

  const { links, stripped, problems } = extractLinks(text);
  out.push(...problems);
  if (links.length > 1) out.push(`more than one link (${links.length})`);
  for (const l of links) {
    const p = linkProblem(l, ctx);
    if (p) out.push(p);
  }

  const length = Array.from(stripped.split(PLACEHOLDER).join('x'.repeat(URL_CHARS))).length;
  const maxChars = ctx.maxChars ?? X_MAX_CHARS;
  if (length > maxChars) out.push(`over ${maxChars} characters (${length})`);

  const allowed = new Set(ctx.facts.mentionable.map((h) => h.toLowerCase()));
  if (ctx.replyToHandle) allowed.add(ctx.replyToHandle.toLowerCase());
  for (const m of text.matchAll(/@(\w+)/g)) {
    if (!allowed.has(m[1]!.toLowerCase())) out.push(`@${m[1]} is not allowed to be mentioned`);
  }

  const folded = text.toLowerCase();
  for (const word of ctx.rules.banned) {
    const w = word.toLowerCase().trim();
    if (w && bannedWordRe(w).test(folded)) out.push(`banned word: ${w}`);
  }

  const known = new Set(ctx.facts.facts.flatMap((f) => numbersIn(f.text)));
  // A handle's digits are part of its name, not a claim: any handle not allowed is already refused above.
  for (const n of new Set(numbersIn(stripped.replace(/@\w+/g, '@')))) {
    if (!known.has(n)) out.push(`number not in the facts: ${n}`);
  }

  return out;
}
