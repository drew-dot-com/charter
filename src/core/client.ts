import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { askLine, LONGEST_LINE, modeOf, RULES, type CoreRule } from './rules.js';

/** The proved program, beside src/ and dist/ alike. */
export const CORE_PROGRAM = fileURLToPath(new URL('../../core/bin/charter-core', import.meta.url));
/** What it was asked and what it said, in the service's data folder. */
export const CORE_SHADOW_FILE = 'core-shadow.jsonl';
/** An answer later than this counts as none. */
export const CORE_ANSWER_MS = 250;
/** In charge: the longest one decision waits for an answer, over any number of restarts. */
export const CORE_WAIT_MS = 3000;
/** In charge: the longest wait before a program that stopped is started again. */
export const CORE_CHECK_MS = 10_000;
/** In charge: the first wait before a program that stopped is started again. It doubles, up to CORE_CHECK_MS, until one answers. */
const FIRST_RESTART_MS = 50;
/** A program that stopped is started again at most this often, in shadow. */
export const CORE_RESTART_MS = 30_000;
/** A rule in shadow that the program did not answer at start is tried again this often. */
export const CORE_RECHECK_MS = 60_000;
/** Questions waiting for an answer, or lines waiting for the disk: past this, more are dropped. */
const MAX_WAITING = 256;
/** `<kind> <id> <text>`, where the text is a word and then words or numbers. */
const ANSWER = /^(\d{1,20}) (\d{1,20}) ([a-z_]{1,20}(?: [a-z0-9_]{1,40}){0,20})$/;
/** The program's answer to a line it cannot read, a kind it does not know included. It answers in order, so it is that line's. */
const UNREADABLE = '1 0 no unreadable';

/** Told the answer's text (without kind and id), or undefined and why there is none. */
export type Told = (said: string | undefined, why?: string) => void;

export interface CoreClientCounts {
  asked: number;
  same: number;
  /** The program answered otherwise than the service did. */
  different: number;
  /** No answer: the program was down, late, or wrote something unreadable. */
  unanswered: number;
  /** Lines that did not reach the file (the disk failed or was too slow), and questions too long to ask. */
  lost: number;
}

interface Waiting {
  id: bigint;
  kind: number;
  told: Told;
  timer: NodeJS.Timeout;
}

/**
 * Runs `charter-core` and asks it questions, of any kind, a line each. In shadow (`ask`) nothing here is awaited by the
 * service, throws into it, or changes what it does. In charge (`decide`) the answer is a yes only when it is the
 * service's own: down, late, unreadable or different all mean no.
 */
export class CoreClient {
  readonly counts: CoreClientCounts = { asked: 0, same: 0, different: 0, unanswered: 0, lost: 0 };
  readonly inCharge: boolean;
  private readonly file: string;
  private child: ChildProcess | undefined;
  private startedAt = -Infinity;
  private nextId = 1n;
  private waiting: Waiting[] = [];
  private partial = '';
  private lines = 0;
  private disk: Promise<void> = Promise.resolve();
  private diskFailed = false;
  private restartIn = FIRST_RESTART_MS;
  private restarting: NodeJS.Timeout | undefined;
  private over = false;

  constructor(
    private readonly o: {
      program: string;
      args?: string[] | undefined;
      dataDir: string;
      log: (s: string) => void;
      now?: (() => number) | undefined;
      /** The records' file in `dataDir`; CORE_SHADOW_FILE by default. */
      file?: string | undefined;
      answerMs?: number | undefined;
      restartMs?: number | undefined;
      waitMs?: number | undefined;
      recheckMs?: number | undefined;
      /** Started again by itself, soon, when it stops, rather than at the next question. */
      inCharge?: boolean | undefined;
    },
  ) {
    this.inCharge = o.inCharge === true;
    this.file = join(o.dataDir, o.file ?? CORE_SHADOW_FILE);
    this.start();
  }

  /** The program is up. */
  get running(): boolean {
    return this.child !== undefined;
  }

  /** `stop` was called. */
  get ended(): boolean {
    return this.over;
  }

  /** Shadow: asks, does not wait, records both answers; `then` hears the answer too. Never throws. */
  ask(rule: CoreRule, who: string, fields: readonly bigint[], ours: string, then?: Told): void {
    try {
      this.counts.asked++;
      this.wake();
      this.put(rule.kind, fields, this.recorded(rule, who, fields, ours, then));
    } catch (e) {
      this.broke(e);
    }
  }

  /**
   * In charge: true only when the program's answer equals `ours` within `waitMs` (CORE_WAIT_MS), asking again as the
   * program comes back. Its first answer is final. Never throws.
   *
   * True means "the program said the same as the service", not "allowed": when `ours` is a refusal, true is the program
   * refusing too. A caller treats it as permission only when `ours` itself allows.
   */
  async decide(rule: CoreRule, who: string, fields: readonly bigint[], ours: string): Promise<boolean> {
    try {
      const until = Date.now() + (this.o.waitMs ?? CORE_WAIT_MS);
      let said: string | undefined;
      let why: string | undefined;
      // A question that never reached the program (the queue is full, or it has no input) is counted and
      // written down once, however many retries wait for a place: it is one question, not one a retry.
      const retry = { unsentCounted: false };
      for (;;) {
        this.wake();
        if (this.child) {
          [said, why] = await new Promise<[string | undefined, string | undefined]>((told) =>
            this.put(rule.kind, fields, this.recorded(rule, who, fields, ours, (s, w) => told([s, w]), retry), true));
        }
        if (said !== undefined || why === 'too_long' || Date.now() >= until || this.over) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (said === ours) return true;
      this.say(`charter-core: no yes for ${rule.name} (${who}): ${said === undefined ? `no answer (${why ?? 'down'})` : `ours is ${ours}, it said ${said}`}`);
      this.record({ kind: 'blocked', rule: rule.name, who, fields: fields.map(String), ours, ...(said === undefined ? {} : { core: said }) });
    } catch (e) {
      this.broke(e);
    }
    return false;
  }

  /**
   * Whether the running program has this rule: its known question gets its known answer within `waitMs`. False for a
   * binary older than the rule, so a service whose setting is ahead of its binary can refuse to start. A program that has
   * just started may be slow to its first answer (a cold disk), so here an answer has all of `waitMs`, not `answerMs`,
   * and a program that stopped is started again in shadow too, at once and then less and less soon.
   */
  async supports(rule: CoreRule): Promise<boolean> {
    try {
      const until = Date.now() + (this.o.waitMs ?? CORE_WAIT_MS);
      let again = 0;
      let gap = FIRST_RESTART_MS;
      for (;;) {
        // In charge it is started again by itself (`startSoon`).
        if (!this.child && !this.inCharge && !this.over && Date.now() >= again) {
          this.start();
          again = Date.now() + gap;
          gap *= 2;
        }
        if (this.child) {
          const said = await new Promise<string | undefined>((told) => this.put(rule.kind, rule.check.fields, (s) => told(s), true, Math.max(1, until - Date.now())));
          if (said !== undefined) return said === rule.check.answer;
        }
        if (Date.now() >= until || this.over) return false;
        await new Promise((r) => setTimeout(r, 20));
      }
    } catch (e) {
      this.broke(e);
      return false;
    }
  }

  /** Asks `supports` again every `recheckMs`: `still` each time it has no yes, `back` once when it has, and then no more. */
  recheck(rule: CoreRule, still: () => void, back: () => void): void {
    setTimeout(() => {
      if (this.over) return;
      void this.supports(rule).then((ok) => {
        if (this.over) return;
        if (ok) return back();
        still();
        this.recheck(rule, still, back);
      }).catch((e: unknown) => this.broke(e));
    }, this.o.recheckMs ?? CORE_RECHECK_MS).unref();
  }

  /** In shadow, a program that stopped is started again at a question, at most once every `restartMs`. */
  wake(): void {
    if (!this.inCharge && !this.child && this.now() - this.startedAt >= (this.o.restartMs ?? CORE_RESTART_MS)) this.start();
  }

  /**
   * Sends one question and returns at once; `told` hears its answer, or that there is none. A question waiting with
   * `holds` keeps the process up until it is answered. Its answer has `ms` (`answerMs` unless said). Records nothing.
   */
  put(kind: number, fields: readonly bigint[], told: Told, holds = false, ms = this.o.answerMs ?? CORE_ANSWER_MS): void {
    const line = askLine(kind, this.nextId, fields);
    if (line.length > LONGEST_LINE) {
      this.counts.lost++;
      this.say(`charter-core: a question of kind ${kind} is ${line.length} bytes, over ${LONGEST_LINE}, and was not asked`);
      return told(undefined, 'too_long');
    }
    if (!this.child?.stdin || this.waiting.length >= MAX_WAITING) return told(undefined, this.child ? 'busy' : 'down');
    const id = this.nextId++;
    // When the service itself was busy, the answer may already be in the pipe: read that before calling it late.
    const timer = setTimeout(() => setImmediate(() => {
      if (this.waiting.some((w) => w.id === id)) this.stopped('late');
    }), ms);
    if (!holds) timer.unref();
    this.waiting.push({ id, kind, told, timer });
    this.child.stdin.write(`${line}\n`);
  }

  /** Writes one line to the records' file, never more than MAX_WAITING at a time. Never throws. */
  record(o: Record<string, unknown>): void {
    if (this.lines >= MAX_WAITING) {
      this.counts.lost++;
      return;
    }
    this.lines++;
    const line = `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...o })}\n`;
    this.disk = this.disk
      .then(() => appendFile(this.file, line, { mode: 0o600 }))
      .then(
        () => {
          this.diskFailed = false;
        },
        (e: unknown) => {
          this.counts.lost++;
          // Said once, not for every line, until it works again.
          if (!this.diskFailed) this.broke(e);
          this.diskFailed = true;
        },
      )
      .finally(() => {
        this.lines--;
      });
  }

  /** Every question asked so far is answered or given up, and written down. For tests. */
  async settled(): Promise<void> {
    while (this.waiting.length > 0) await new Promise((r) => setTimeout(r, 2));
    await this.disk;
  }

  /** The records written so far are on disk, or `ms` has passed. */
  async drained(ms: number): Promise<void> {
    await Promise.race([this.disk, new Promise<void>((r) => setTimeout(r, ms).unref())]);
  }

  /** Ends the program; what waits gets no answer, and it is not started again. */
  stop(): void {
    clearTimeout(this.restarting);
    this.over = true;
    this.startedAt = Infinity;
    this.child?.kill('SIGKILL');
    this.stopped('stopped');
  }

  say(m: string): void {
    try {
      this.o.log(m);
    } catch {
      // Not even a log line: the service goes on.
    }
  }

  broke(e: unknown): void {
    this.say(`charter-core: ${e instanceof Error ? e.message : String(e)}`);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Counts and records the answer to one question of `ask` or `decide`, then tells `then`. */
  private recorded(rule: CoreRule, who: string, fields: readonly bigint[], ours: string, then?: Told, retry?: { unsentCounted: boolean }): Told {
    const at = process.hrtime.bigint();
    return (said, why) => {
      if (retry) {
        // `decide` asking again: a retry that still never reached the program is not a new question, and
        // the one that does reach it is counted here, as `ask` counts its own before asking.
        if (said === undefined && (why === 'busy' || why === 'down')) {
          if (retry.unsentCounted) return then?.(said, why);
          retry.unsentCounted = true;
        }
        this.counts.asked++;
      }
      if (said === undefined) {
        // A question too long to ask is counted as lost, not as unanswered.
        if (why !== 'too_long') {
          this.counts.unanswered++;
          this.record({ kind: 'no_answer', rule: rule.name, who, fields: fields.map(String), ours, why });
        }
      } else {
        const same = said === ours;
        this.counts[same ? 'same' : 'different']++;
        if (!same) this.say(`charter-core DIFFERS on ${rule.name} for ${who}: ours is ${ours}, it said ${said}`);
        this.record({ kind: 'answer', rule: rule.name, who, fields: fields.map(String), ours, core: said, same, us: Number((process.hrtime.bigint() - at) / 1000n) });
      }
      then?.(said, why);
    };
  }

  private start(): void {
    this.startedAt = this.now();
    const program = this.o.program;
    try {
      const sha256 = createHash('sha256').update(readFileSync(program)).digest('hex');
      // No environment and no folder of the service's: it needs neither.
      const child = spawn(program, this.o.args ?? [], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, cwd: '/' });
      this.child = child;
      this.partial = '';
      const gone = (why: string) => () => {
        if (this.child === child) this.stopped(why);
      };
      child.on('error', gone('not_started'));
      child.on('exit', gone('exited'));
      child.stdin.on('error', gone('closed'));
      child.stdout.on('error', gone('closed'));
      child.stdout.setEncoding('latin1');
      child.stdout.on('data', (text: string) => {
        if (this.child === child) this.heard(text);
      });
      // The service may exit while it runs: it ends when its input closes.
      child.unref();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      this.record({ kind: 'start', sha256, ...(this.inCharge ? { inCharge: true } : {}) });
    } catch (e) {
      this.child = undefined;
      this.broke(e);
      this.startSoon();
    }
  }

  /** In charge: starts it again by itself, soon, then less and less soon while it keeps stopping. */
  private startSoon(): void {
    if (!this.inCharge || this.over) return;
    clearTimeout(this.restarting);
    this.restarting = setTimeout(() => {
      if (!this.child && !this.over) this.start();
    }, this.restartIn);
    this.restarting.unref();
    this.restartIn = Math.min(this.restartIn * 2, CORE_CHECK_MS);
  }

  /** The program is gone, or no longer trusted to answer in order: what waits gets no answer. */
  private stopped(why: string): void {
    const child = this.child;
    this.child = undefined;
    this.partial = '';
    const waiting = this.waiting;
    this.waiting = [];
    for (const w of waiting) {
      clearTimeout(w.timer);
      w.told(undefined, why);
    }
    if (child) {
      child.kill('SIGKILL');
      if (why !== 'stopped') this.say(`charter-core stopped (${why}); ${this.inCharge ? 'nothing is allowed until it answers again' : 'nothing waits for it'}`);
      this.startSoon();
    }
  }

  private heard(text: string): void {
    this.partial += text;
    for (let end = this.partial.indexOf('\n'); end >= 0 && this.child; end = this.partial.indexOf('\n')) {
      const line = this.partial.slice(0, end);
      this.partial = this.partial.slice(end + 1);
      const w = this.waiting[0];
      const m = ANSWER.exec(line);
      // An answer of another kind, or to another question, is never taken for this one's.
      const said = line === UNREADABLE ? 'no unreadable' : m && w && m[1] === String(w.kind) && m[2] === String(w.id) ? m[3] : undefined;
      if (!w || said === undefined) return this.stopped('unreadable');
      this.waiting.shift();
      clearTimeout(w.timer);
      this.restartIn = FIRST_RESTART_MS;
      w.told(said);
    }
    if (this.partial.length > 1024) this.stopped('unreadable');
  }
}

/**
 * At start: every rule whose setting is `on` must be one the running program has, else the service stops, naming the setting.
 * A binary older than a rule would otherwise answer it `no unreadable` for ever. A rule in `shadow` decides nothing, so it
 * never stops the service: `missing` hears of it (reportMissing), and the service goes on.
 */
export async function requireRules(
  core: Pick<CoreClient, 'supports' | 'running'> & { missing?: (rule: CoreRule, why: string) => void },
  env: NodeJS.ProcessEnv,
  rules: readonly CoreRule[] = RULES,
): Promise<void> {
  const asked = rules.filter((rule) => modeOf(rule, env) !== 'off');
  // Together, so a program that answers nothing holds the start up once, not once for each rule.
  const has = await Promise.all(asked.map((rule) => core.supports(rule)));
  const why = (rule: CoreRule): string => (core.running ? `${rule.setting} needs a newer charter-core` : `${rule.setting}: charter-core did not start`);
  const without = asked.filter((_, i) => !has[i]);
  const stops = without.find((rule) => modeOf(rule, env) === 'on');
  if (stops) throw new Error(why(stops));
  for (const rule of without) core.missing?.(rule, why(rule));
}

/**
 * A rule in shadow that the program does not answer: said and recorded once, and written to the watched file (`alert`) now
 * and at each later try that fails, so its alert stands until the program answers; from then on it is compared.
 */
export function reportMissing(client: CoreClient, rule: CoreRule, why: string, alert: (why: string) => void, say: (m: string) => void): void {
  const what = `kind ${rule.kind} (${rule.name}) is not compared: ${why}`;
  say(`charter-core in shadow: ${what}; the service goes on without it, and tries it again`);
  client.record({ kind: 'not_compared', rule: rule.name, why });
  alert(what);
  client.recheck(rule, () => alert(what), () => say(`charter-core in shadow: kind ${rule.kind} (${rule.name}) answers now, and is compared from here on`));
}
