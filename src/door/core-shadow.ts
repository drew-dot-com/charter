import { renameSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { CORE_CHECK_MS, CORE_PROGRAM, CORE_WAIT_MS, CoreClient, reportMissing } from '../core/client.js';
import { modeOf, RULES, type CoreMode, type CoreRule } from '../core/rules.js';
import { depositAnswerText, depositFields, type DepositAnswer, type DepositQuestion, type TimeoutAnswer } from './deposit-rule.js';
import { floorAnswerText, floorFields, type FloorAnswer, type FloorQuestion } from './floor-rule.js';
import { payoutAnswerText, payoutFields, type PayoutAnswer, type PayoutQuestion } from './payout-rule.js';
import { riskAsks, type RiskQuestion } from './risk-rule.js';
import { sweepAnswerText, type SweepAnswer } from './sweep.js';
import { rangeAnswerText, rangeFields, type RangeAnswer, type RangeQuestion } from './tick-range-rule.js';
import { answerText, type TickAnswer, type TickQuestion } from './tick-voucher.js';

export { CORE_ANSWER_MS, CORE_CHECK_MS, CORE_PROGRAM, CORE_RESTART_MS, CORE_SHADOW_FILE, CORE_WAIT_MS } from '../core/client.js';
/** In charge: how it stands (`CoreState`), read by deploy/ops/charter-core-check.sh. No such file while it is not in charge. */
export const CORE_STATE_FILE = 'core-state.json';
/**
 * In shadow: the last difference seen (`CoreDiffer`), of any kind: a tick the door's book allowed that kind 2 refuses, or an
 * answer of kind 3, 4, 8, 9, 11 or 13 other than the door's. Read by deploy/ops/charter-core-check.sh, which alerts on it under the key
 * `core-shadow`. No such file while there has been none.
 */
export const CORE_DIFFERS_FILE = 'core-differs.json';

/** As `CORE_DIFFERS_FILE` says it. Times are epoch ms. */
export interface CoreDiffer {
  at: number;
  /** Since the door started. */
  count: number;
  why: string;
  /** Not a difference: a rule in shadow that charter-core does not answer, so nothing is compared. */
  unanswered?: boolean;
}
const HOUR_MS = 3_600_000;
/** Whether a line can carry every one of these numbers: else there is nothing to ask, as in ServiceCore. */
const askable = (fields: readonly bigint[]): boolean => fields.every((n) => n >= 0n && n < 1n << 64n);
/** Kind 1: what the door may sign for one tick. */
const TICK = RULES[0]!;
/** Kind 2: one price per tick across attempts, restarts and channels. */
export const RANGES = RULES[1]!;
/** Kind 3: how much the door deposits into a host's channel. */
export const DEPOSIT = RULES[2]!;
/** Kind 4: deposits lost to timeouts stay inside the day's cap. */
export const TIMEOUT = RULES[3]!;
/** Kind 8: what one referral payout may send. */
export const REFERRAL = RULES[7]!;
/** Kind 9: the daily sweep. */
export const SWEEP = RULES[8]!;
/** Kind 11: what the door has at risk with a host, and with its standing. */
export const CAPITAL = RULES[10]!;
/** Kind 13: the paid time a payer is shown. */
export const FLOOR = RULES[12]!;

/**
 * Kind 2 (CHARTER_CORE_RANGES), asked of the same program as kind 1. In shadow (`ask`) nothing waits for it. In charge
 * (`decide`) a voucher is written down as its tick's, and signed, only on its yes to the door's own `take`.
 */
export interface RangesCore {
  inCharge: boolean;
  ask(host: string, q: RangeQuestion, ours: RangeAnswer): void;
  /** True only when `ours` is a `take` and the program says the same. Never throws. */
  decide(host: string, q: RangeQuestion, ours: RangeAnswer): Promise<boolean>;
  /** A voucher was not signed for want of a check: in charge, the state file says so. */
  held(why: string): void;
  /** Shadow: the book allows what kind 2 refuses (`no many`, `no order`). Written down, and alerted on. Never throws. */
  differs(host: string, q: RangeQuestion, said: RangeAnswer): void;
}

/**
 * Kind 3 (CHARTER_CORE_DEPOSIT), asked of the same program. In shadow (`ask`) nothing waits for it and the door deposits
 * what its own rule gives. In charge (`decide`) a deposit is signed only on its yes to the door's own `give`.
 */
export interface DepositCore {
  inCharge: boolean;
  ask(host: string, q: DepositQuestion, ours: DepositAnswer): void;
  /** True only when `ours` is a `give` and the program says the same. Never throws. */
  decide(host: string, q: DepositQuestion, ours: DepositAnswer): Promise<boolean>;
  /** A deposit was not signed for want of a check: in charge, the state file says so. */
  held(why: string): void;
}

/**
 * Kind 4 (CHARTER_CORE_TIMEOUT), asked of the same program. In shadow (`ask`) nothing waits for it and the door books a
 * deposit timeout as its own rule says. In charge (`decide`) one is booked as the door's own wait only on its yes to `ok`.
 */
export interface TimeoutCore {
  inCharge: boolean;
  ask(host: string, spent: bigint, lost: bigint, cap: bigint, ours: TimeoutAnswer): void;
  /** True only when `ours` is `ok` and the program says the same. Never throws. */
  decide(host: string, spent: bigint, lost: bigint, cap: bigint, ours: TimeoutAnswer): Promise<boolean>;
}

/**
 * Kind 8 (CHARTER_CORE_REFERRAL), asked of the same program. In shadow (`ask`) nothing waits for it and the door pays what
 * its own rule gives. In charge (`decide`) a payout's intent is written, and the payout sent, only on its yes to the door's
 * own `pay`. `to` is the referrer's address: it names the payout in the records, and is not part of the question.
 */
export interface PayoutCore {
  inCharge: boolean;
  ask(to: string, q: PayoutQuestion, ours: PayoutAnswer): void;
  /** True only when `ours` is a `pay` and the program says the same. Never throws. */
  decide(to: string, q: PayoutQuestion, ours: PayoutAnswer): Promise<boolean>;
}

/**
 * Kind 9 (CHARTER_CORE_SWEEP), asked of the same program. In shadow (`ask`) nothing waits for it and the door sweeps what its
 * own rule gives. In charge (`decide`) the sweep is sent only on its yes to the door's own `send`. `to` is the operator's
 * address (CHARTER_SWEEP_TO): it names the sweep in the records, and is not part of the question.
 */
export interface SweepCore {
  inCharge: boolean;
  ask(to: string, balance: bigint, keep: bigint, reserve: bigint, ours: SweepAnswer): void;
  /** True only when `ours` is a `send` and the program says the same. Never throws. */
  decide(to: string, balance: bigint, keep: bigint, reserve: bigint, ours: SweepAnswer): Promise<boolean>;
}

/**
 * Kind 11 (CHARTER_CORE_CAPITAL), asked of the same program about the two totals that a deposit is weighed by. In shadow
 * (`ask`) nothing waits for it. In charge (`decide`) a deposit is signed only when the program gives both totals.
 */
export interface RiskCore {
  inCharge: boolean;
  ask(host: string, q: RiskQuestion): void;
  /** True only when the program gives every total as the door has it. Never throws. */
  decide(host: string, q: RiskQuestion): Promise<boolean>;
  held(why: string): void;
}

/**
 * Kind 13 (CHARTER_CORE_FLOOR), asked of the same program about the paid time a payer is shown. In shadow (`ask`) nothing
 * waits for it. In charge (`decide`) a lease is shown only on its yes to the door's own time.
 */
export interface FloorCore {
  inCharge: boolean;
  ask(leaseId: string, q: FloorQuestion, ours: FloorAnswer): void;
  /** True only when `ours` is a `show` and the program says the same. Never throws. */
  decide(leaseId: string, q: FloorQuestion, ours: FloorAnswer): Promise<boolean>;
}

/** CHARTER_CORE: unset or `off` (nothing runs), `shadow` (asked, and only logged), or `on` (in charge: no voucher without its yes). */
export function coreMode(v: string | undefined): 'off' | 'shadow' | 'on' {
  return modeOf(TICK, { [TICK.setting]: v });
}

/** In charge, as `CORE_STATE_FILE` says it. Times are epoch ms. */
export interface CoreState {
  /** When this was written: at least every CORE_CHECK_MS while the door runs. */
  at: number;
  /** When it last answered both known questions rightly. */
  answeredAt?: number;
  /** Payments not signed since the door started because one could not be checked: no answer, not the door's, or a record the door could not read. */
  blocked: number;
  blockedAt?: number;
  /** The last one, in words. */
  why?: string;
  /** What the last one held back, as the ops check's headline says it: `a payment was not signed` unless said. */
  what?: string;
  /** Its setting is on, but the service could not run it at start and goes on without it (a host only): why. Written once. */
  notUsed?: string;
}

/** The theft of 2026-12-15, which must be refused, and the voucher before it. */
const KNOWN: Array<{ q: TickQuestion; says: string }> = [
  { q: { price: 5000n, amount: 5000n, start: 50_000n, charged: 50_000n, unanswered: 0n }, says: 'sign 55000' },
  { q: { price: 5000n, amount: 5000n, start: 50_000n, charged: 55_000n, unanswered: 0n }, says: 'no charged' },
];

export interface CoreCounts {
  asked: number;
  same: number;
  /** The program answered otherwise than the door did. */
  different: number;
  /** The door signed a voucher other than the one its own rule gave. */
  otherVoucher: number;
  /** No answer: the program was down, late, or wrote something unreadable. */
  unanswered: number;
  /** Lines that did not reach the file: the disk failed or was too slow. */
  lost: number;
}

/** A tick question's fields, in the order of its line. */
const fieldsOf = (q: TickQuestion): bigint[] => [q.price, q.amount, q.start, q.charged, q.unanswered];

/**
 * Asks `charter-core` every question the door has just answered by itself, and records both answers. In shadow (`ask`,
 * `signed`) nothing here is awaited by a payment, throws into one, or changes one. In charge (`decide`) a voucher is
 * signed only on its yes to the door's own number: down, late, unreadable or different all mean no. The program itself
 * is run by a `CoreClient`, asked kind 1.
 */
export class CoreShadow {
  private readonly client: CoreClient;
  private otherVoucher = 0;
  private readonly hourly: NodeJS.Timeout;
  readonly inCharge: boolean;
  private readonly state: CoreState = { at: 0, blocked: 0 };
  private checks: NodeJS.Timeout | undefined;
  /** It answered a known question wrongly, and not rightly since: nothing it says is a yes. */
  private unfit = false;
  /** Some rule is in charge: the program is started again by itself, and the state file is kept. */
  private readonly charge: boolean;
  /** Kind 2, on this program; undefined while CHARTER_CORE_RANGES is off. */
  readonly ranges: RangesCore | undefined;
  /** Kind 3, on this program; undefined while CHARTER_CORE_DEPOSIT is off. */
  readonly deposits: DepositCore | undefined;
  /** Kind 4, on this program; undefined while CHARTER_CORE_TIMEOUT is off. */
  readonly timeouts: TimeoutCore | undefined;
  /** Kind 8, on this program; undefined while CHARTER_CORE_REFERRAL is off. */
  readonly referrals: PayoutCore | undefined;
  /** Kind 9, on this program; undefined while CHARTER_CORE_SWEEP is off. */
  readonly sweeps: SweepCore | undefined;
  /** Kind 11, on this program; undefined while CHARTER_CORE_CAPITAL is off. */
  readonly risks: RiskCore | undefined;
  /** Kind 13, on this program; undefined while CHARTER_CORE_FLOOR is off. */
  readonly floors: FloorCore | undefined;

  constructor(
    private readonly o: {
      file: string;
      program?: string;
      args?: string[];
      answerMs?: number;
      restartMs?: number;
      inCharge?: boolean;
      /** CHARTER_CORE_RANGES. */
      ranges?: CoreMode;
      /** CHARTER_CORE_DEPOSIT. */
      deposit?: CoreMode;
      /** CHARTER_CORE_TIMEOUT. */
      timeout?: CoreMode;
      /** CHARTER_CORE_REFERRAL. */
      referral?: CoreMode;
      /** CHARTER_CORE_SWEEP. */
      sweep?: CoreMode;
      /** CHARTER_CORE_CAPITAL. */
      capital?: CoreMode;
      /** CHARTER_CORE_FLOOR. */
      floor?: CoreMode;
      /** CHARTER_CORE, for the hourly summary. Unsaid: `on` when `inCharge`, else `off` when another setting is given, else `shadow`. */
      tick?: CoreMode;
      /** CORE_DIFFERS_FILE: differences seen in shadow, alerted on. */
      differsFile?: string;
      stateFile?: string;
      waitMs?: number;
      checkMs?: number;
      now?: () => number;
      log?: (m: string) => void;
    },
  ) {
    this.inCharge = o.inCharge === true;
    this.charge = this.inCharge || this.settings().some(([, m]) => m === 'on');
    this.client = new CoreClient({
      program: o.program ?? CORE_PROGRAM,
      args: o.args,
      dataDir: dirname(o.file),
      file: basename(o.file),
      log: (m) => this.say(`charter-door: ${m}`),
      now: o.now,
      answerMs: o.answerMs,
      restartMs: o.restartMs,
      inCharge: this.charge,
    });
    const ranges = o.ranges ?? 'off';
    this.ranges = ranges === 'off' ? undefined : {
      inCharge: ranges === 'on',
      ask: (host, q, ours) => void (askable(rangeFields(q)) && this.client.ask(RANGES, host, rangeFields(q), rangeAnswerText(ours))),
      decide: (host, q, ours) => this.agrees(RANGES, host, rangeFields(q), rangeAnswerText(ours), 'take' in ours, `charter-core gave no yes to the tick's ranges for host ${host}`),
      held: (why) => this.held(why),
      differs: (host, q, said) => this.differs(host, q, said),
    };
    const deposit = o.deposit ?? 'off';
    this.deposits = deposit === 'off' ? undefined : {
      inCharge: deposit === 'on',
      ask: (host, q, ours) => this.shadowAsk(DEPOSIT, host, depositFields(q), depositAnswerText(ours)),
      decide: (host, q, ours) => this.agrees(DEPOSIT, host, depositFields(q), depositAnswerText(ours), 'give' in ours, `charter-core gave no yes to a deposit of ${depositAnswerText(ours)} for host ${host}`),
      held: (why) => this.held(why),
    };
    const timeout = o.timeout ?? 'off';
    this.timeouts = timeout === 'off' ? undefined : {
      inCharge: timeout === 'on',
      ask: (host, spent, lost, cap, ours) => this.shadowAsk(TIMEOUT, host, [spent, lost, cap], ours),
      decide: (host, spent, lost, cap, ours) =>
        this.agrees(TIMEOUT, host, [spent, lost, cap], ours, ours === 'ok', `charter-core gave no yes to booking a deposit timeout of ${lost} for host ${host} as the door's own wait`, "a deposit timeout was not booked as the door's own wait"),
    };
    const referral = o.referral ?? 'off';
    this.referrals = referral === 'off' ? undefined : {
      inCharge: referral === 'on',
      ask: (to, q, ours) => this.shadowAsk(REFERRAL, to, payoutFields(q), payoutAnswerText(ours), `referral to ${to}`),
      decide: (to, q, ours) =>
        this.agrees(REFERRAL, to, payoutFields(q), payoutAnswerText(ours), 'pay' in ours, `charter-core gave no yes to ${payoutAnswerText(ours)} to ${to}`, 'a referral payout was not sent'),
    };
    const sweep = o.sweep ?? 'off';
    this.sweeps = sweep === 'off' ? undefined : {
      inCharge: sweep === 'on',
      ask: (to, balance, keep, reserve, ours) => this.shadowAsk(SWEEP, to, [balance, keep, reserve], sweepAnswerText(ours), `sweep to ${to}`),
      decide: (to, balance, keep, reserve, ours) =>
        this.agrees(SWEEP, to, [balance, keep, reserve], sweepAnswerText(ours), 'send' in ours, `charter-core gave no yes to ${sweepAnswerText(ours)} to ${to}`, 'the sweep was not sent'),
    };
    const capital = o.capital ?? 'off';
    this.risks = capital === 'off' ? undefined : {
      inCharge: capital === 'on',
      ask: (host, q) => {
        for (const a of riskAsks(q)) this.shadowAsk(CAPITAL, host, a.fields, a.ours);
      },
      decide: async (host, q) => {
        // Together: each piece's `before` is the door's own total so far, which the piece before it must be answered with.
        const said = await Promise.all(riskAsks(q).map((a) => this.client.decide(CAPITAL, host, a.fields, a.ours)));
        if (said.every((yes) => yes) && !this.unfit) return true;
        this.held(`charter-core gave no yes to the door's capital at risk (${q.locked} with host ${host}, ${q.tier} with its standing)`);
        return false;
      },
      held: (why) => this.held(why),
    };
    const floor = o.floor ?? 'off';
    this.floors = floor === 'off' ? undefined : {
      inCharge: floor === 'on',
      ask: (id, q, ours) => this.shadowAsk(FLOOR, id, floorFields(q), floorAnswerText(ours), `lease ${id}`),
      decide: (id, q, ours) =>
        this.agrees(FLOOR, id, floorFields(q), floorAnswerText(ours), 'show' in ours, `charter-core gave no yes to ${floorAnswerText(ours)} for lease ${id}`, 'a paid time was not checked'),
    };
    this.hourly = setInterval(() => this.summary(), HOUR_MS);
    this.hourly.unref();
    if (this.charge) {
      this.writeState();
      const check = () => void this.check().catch((e: unknown) => this.client.broke(e));
      this.checks = setInterval(check, o.checkMs ?? CORE_CHECK_MS);
      this.checks.unref();
      check();
    }
  }

  private differCount = 0;

  /**
   * In charge, for kinds 2 to 4: true only when the door's own answer allows, the program gives the same, and it has not
   * answered a known question wrongly since. Otherwise the state file is told `why`, under the headline `what`.
   */
  private async agrees(rule: CoreRule, host: string, fields: readonly bigint[], ours: string, allows: boolean, why: string, what?: string): Promise<boolean> {
    if (allows && (await this.client.decide(rule, host, fields, ours)) && !this.unfit) return true;
    this.held(why, what);
    return false;
  }

  /**
   * In shadow, for kinds 3, 4, 8, 9, 11 and 13: asks, and an answer other than the door's is written down and alerted on, naming what it
   * was about as `about` says (`host <id>` unless said).
   */
  private shadowAsk(rule: CoreRule, who: string, fields: readonly bigint[], ours: string, about = `host ${who}`): void {
    if (!askable(fields)) return;
    this.client.ask(rule, who, fields, ours, (said) => {
      if (said !== undefined && said !== ours) this.differ(`${about}: kind ${rule.kind} (${rule.name}) says ${said} where the door says ${ours}`);
    });
  }

  /** Each setting but CHARTER_CORE, and its mode as given. */
  private settings(): Array<[string, CoreMode | undefined]> {
    return [['CHARTER_CORE_RANGES', this.o.ranges], ['CHARTER_CORE_DEPOSIT', this.o.deposit], ['CHARTER_CORE_TIMEOUT', this.o.timeout], ['CHARTER_CORE_REFERRAL', this.o.referral], ['CHARTER_CORE_SWEEP', this.o.sweep], ['CHARTER_CORE_CAPITAL', this.o.capital], ['CHARTER_CORE_FLOOR', this.o.floor]];
  }

  private differs(host: string, q: RangeQuestion, said: RangeAnswer): void {
    try {
      this.client.record({ kind: 'ranges_differs', rule: RANGES.name, who: host, fields: rangeFields(q).map(String), door: 'allows', rule_says: rangeAnswerText(said) });
      this.differ(`host ${host}: the door's book allows a voucher that kind 2 refuses (${rangeAnswerText(said)}, ${q.mine.length} parts for one tick)`);
    } catch (e) {
      this.client.broke(e);
    }
  }

  /** A difference seen in shadow: said, and written to CORE_DIFFERS_FILE for the ops check. Never throws. */
  private differ(why: string): void {
    this.differCount++;
    this.say(`charter-door: charter-core in shadow DIFFERS: ${why}`);
    this.writeDiffer(why);
  }

  /** CORE_DIFFERS_FILE, for the ops check: a difference, or (`unanswered`) that nothing was compared. Never throws. */
  private writeDiffer(why: string, unanswered = false): void {
    try {
      if (!this.o.differsFile) return;
      const differ: CoreDiffer = { at: Date.now(), count: this.differCount, why, ...(unanswered ? { unanswered } : {}) };
      writeFileSync(`${this.o.differsFile}.tmp`, JSON.stringify(differ), { mode: 0o600 });
      renameSync(`${this.o.differsFile}.tmp`, this.o.differsFile);
    } catch (e) {
      this.client.broke(e);
    }
  }

  /** The program is up. */
  get running(): boolean {
    return this.client.running;
  }

  /** Whether the running program has `rule` (CoreClient.supports). */
  supports(rule: CoreRule): Promise<boolean> {
    return this.client.supports(rule);
  }

  /** A rule in shadow that the program does not answer at start: the door goes on, and the watched file says so (reportMissing). */
  missing(rule: CoreRule, why: string): void {
    reportMissing(this.client, rule, why, (w) => this.writeDiffer(w, true), (m) => this.say(`charter-door: ${m}`));
  }

  get counts(): CoreCounts {
    return { ...this.client.counts, otherVoucher: this.otherVoucher };
  }

  /**
   * In charge: whether the voucher the door's own rule gave (`ours`) may be signed. Waits up to `waitMs` for an answer,
   * asking again as the program comes back; its first answer is final. Never throws.
   */
  async decide(host: string, q: TickQuestion, ours: TickAnswer): Promise<boolean> {
    try {
      const until = Date.now() + (this.o.waitMs ?? CORE_WAIT_MS);
      let said: string | undefined;
      for (;;) {
        if (this.client.running) said = await new Promise<string | undefined>((told) => this.ask(host, q, ours, told));
        if (said !== undefined || Date.now() >= until || this.client.ended) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const want = answerText(ours);
      if (said === want && !this.unfit) return 'sign' in ours;
      const why = said === undefined ? `no answer for host ${host}` : this.unfit ? 'charter-core answers a known question wrongly' : `the door said ${want} for host ${host}, charter-core said ${said}`;
      this.say(`charter-door: charter-core in charge: a voucher was not signed: ${why}`);
      this.client.record({ kind: 'blocked', host, ...numbers(q), door: want, ...(said === undefined ? {} : { core: said }) });
      this.held(why);
    } catch (e) {
      this.client.broke(e);
    }
    return false;
  }

  /** In charge: a voucher was not signed for want of a check, here or in the door's own records. The state file says so. */
  held(why: string, what = 'a payment was not signed'): void {
    if (!this.charge) return;
    this.state.blocked++;
    this.state.blockedAt = Date.now();
    this.state.why = why;
    this.state.what = what;
    this.writeState();
  }

  /** Asks the known questions, and writes down how it stands. */
  private async check(): Promise<void> {
    const said = await Promise.all(KNOWN.map(({ q }) => new Promise<string | undefined>((told) => (this.client.running ? this.client.put(TICK.kind, fieldsOf(q), (s) => told(s)) : told(undefined)))));
    if (said.every((s, i) => s === KNOWN[i]!.says)) {
      this.state.answeredAt = Date.now();
      this.unfit = false;
    } else if (!said.includes(undefined)) {
      this.unfit = true;
      this.say(`charter-door: charter-core answered a known question wrongly: ${said.join(', ')}`);
    }
    if (!this.client.ended) this.writeState();
  }

  private writeState(): void {
    if (!this.charge || !this.o.stateFile) return;
    try {
      this.state.at = Date.now();
      writeFileSync(`${this.o.stateFile}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(`${this.o.stateFile}.tmp`, this.o.stateFile);
    } catch (e) {
      this.client.broke(e);
    }
  }

  /** The door answered `q` with `ours` for this host: ask the program too. Returns at once, and never throws. */
  ask(host: string, q: TickQuestion, ours: TickAnswer, told?: (said: string | undefined) => void): void {
    try {
      const door = answerText(ours);
      const at = process.hrtime.bigint();
      this.client.counts.asked++;
      this.client.wake();
      this.client.put(TICK.kind, fieldsOf(q), (core, why) => {
        if (core === undefined) {
          this.client.counts.unanswered++;
          this.client.record({ kind: 'no_answer', host, ...numbers(q), door, why });
        } else {
          const same = core === door;
          this.client.counts[same ? 'same' : 'different']++;
          if (!same) this.say(`charter-door: charter-core DIFFERS for host ${host}: the door said ${door}, it said ${core}`);
          this.client.record({ kind: 'answer', host, ...numbers(q), door, core, same, us: Number((process.hrtime.bigint() - at) / 1000n) });
        }
        told?.(core);
      }, told !== undefined);
    } catch (e) {
      this.client.broke(e);
      told?.(undefined);
    }
  }

  /** The door signed `voucher` after its rule gave `ours`: they must be one number. Never throws. */
  signed(host: string, ours: TickAnswer, voucher: bigint): void {
    try {
      if ('sign' in ours && ours.sign === voucher) return;
      this.otherVoucher++;
      this.say(`charter-door: signed voucher ${voucher} for host ${host}, but its rule said ${answerText(ours)}`);
      this.client.record({ kind: 'other_voucher', host, door: answerText(ours), signed: String(voucher) });
    } catch (e) {
      this.client.broke(e);
    }
  }

  /** Every question asked so far is answered or given up, and written down. For tests. */
  async settled(): Promise<void> {
    await this.client.settled();
  }

  /** Writes the totals and ends the program. Waits for the disk at most `ms`. */
  async stop(ms = 1000): Promise<void> {
    clearInterval(this.hourly);
    clearInterval(this.checks);
    this.summary();
    this.client.stop();
    await this.client.drained(ms);
  }

  private say(m: string): void {
    try {
      (this.o.log ?? ((x: string) => console.error(x)))(m);
    } catch {
      // Not even a log line: the payment goes on.
    }
  }

  private summary(): void {
    const c = this.counts;
    const others = this.settings();
    const tick = this.o.tick ?? (this.inCharge ? 'on' : others.some(([, m]) => m && m !== 'off') ? 'off' : 'shadow');
    const modes = ([['CHARTER_CORE', tick], ...others] as Array<[string, CoreMode | undefined]>)
      .filter(([, m]) => m !== undefined && m !== 'off').map(([k, m]) => `${k} ${m}`).join(', ');
    this.say(`charter-door: charter-core (${modes}) since start: ${c.asked} asked, ${c.same} the same, ${c.different} different, ${c.otherVoucher} other vouchers, ${c.unanswered} unanswered, ${c.lost} lines not written${this.charge ? `, ${this.state.blocked} payments not signed` : ''}`);
    this.client.record({ kind: 'summary', ...c, ...(this.charge ? { blocked: this.state.blocked } : {}) });
  }
}

const numbers = (q: TickQuestion): Record<string, string> => ({
  price: String(q.price), amount: String(q.amount), start: String(q.start), charged: String(q.charged), unanswered: String(q.unanswered),
});
