# Built on Rattle, stage 1: the money rules. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every place Charter's code decides whether money moves is a contract Rattle has checked, in charge on the live services, with a public page that says exactly what is and is not proved.

**Architecture:** `charter-core` stays one Rattle program that reads a line, writes a line, keeps no records and touches no network. It grows from one question kind to ten; the first field of a line is the kind. Each rule is first a small pure TypeScript function, then the same rule in Rattle with a contract, then asked in shadow, then in charge, each by its own setting.

**Tech Stack:** Rattle at commit `3237c149…` (pinned in `core/build.sh`), built on `charter-rattle-hel1`; TypeScript on Node (`node --test --import tsx`); no new dependency.

**Spec:** `docs/superpowers/specs/2026-12-21-built-on-rattle-design.md` (stage 1 and "The public list"). Read with `docs/superpowers/specs/2026-12-21-charter-core-design.md`, which this plan extends and does not repeat.

## Global Constraints

- The program keeps no records and opens no file. A contract proves the decision **given the totals it is sent**. No text anywhere may say more than that.
- Wording: "Rattle checked this rule". Never "proved door", "verified", "certified", "secure", and nothing that reads as a tie to Anthropic. No em dashes in anything that ships.
- Kind `1` lines and answers do not change by one byte. `core/proofs/Guarantee.antt`'s examples must still pass.
- Every number is micro-USDC or milliseconds, a decimal from 0 to 2^64 - 1 with no leading zeros. A sum or product that does not fit in 64 bits answers `no too_big`; it never wraps.
- A line is ASCII, single spaces, one line feed, at most 512 bytes (was 160). Anything else: `1 0 no unreadable`.
- The program down, slow (over 3 s in charge, 250 ms in shadow) or unreadable means nothing is paid, signed or sent. The one exception is paid time (Task 10) (superseded, see Changed during Task 10).
- While TypeScript and Rattle both exist, both must allow and the numbers must match. The TypeScript side is not deleted in this plan.
- The four gates of `docs/superpowers/plans/2026-12-20-rattle.md` apply to every rule. Shadow is seven days unless Drew waives it for that rule. A rule that fires less than once a day also needs every recorded question replayed and 100,000 random hostile runs before it may go in charge.
- **Each of these needs Drew's yes, each time:** merging a task that touches payment, building on or deploying to a server, turning a setting to `on`, publishing the page, any post.
- Tests that need the program run on x86-64 Linux and are reported as skipped elsewhere (`coreRunsHere()` in `src/door/test-core.ts`). A skip is not a pass.
- Binaries are built only by `core/build.sh` on the Rattle server and committed with `core/bin/built.json`.

## Review Focus

1. **A rule's program is down when a renter's payment has already arrived** (Task 10) (superseded, see Changed during Task 10). Expected: the payment stays recorded, time is credited when the program answers, nothing is dropped.
2. **A tick with more than 8 ranges** (Task 3). Expected: refused as `no many`, the renter gets 503 `retry_later`, the host is not blamed and the lease is not stopped, an alert fires.
3. **Numbers at the top of 64 bits** in every kind (for example `tier + deposit`, `live * 24 * tick * 3`). Expected: `no too_big`, never a wrapped sum that allows a payment.
4. **A fund or biller process that cannot start the program** (Tasks 6, 7). Expected: renewals wait, an alert within 15 s, and no home is closed by the process itself in that window.
5. **One setting is `on` and the installed binary is older than the rule** (any task). Expected: the service refuses to start, naming the setting, as the old door image does for `CHARTER_CORE=on`.

Each line's test is in the task named.

## Found during Task 1

Decisions not on the table below, listed in `docs/rattle-checks.json` as `typescript` or `by_hand`. No task in this plan proves any of them yet.

- `allowance-refund`: `src/allow/biller.ts`
- `refund-idle`: `src/x402/claims.ts`
- `recurring-bounties`: `src/door/recurring.ts`
- `capital-at-risk`: `src/door/capital.ts`
- `host-tick-gate`: `src/host/x402.ts`
- `door-paid-routes`: `src/door/x402.ts`
- `fit-payments`: `src/fit/pay.ts`

## Changed during Task 10

- The pending-payment design for paid time (`PaidPending`, `paid-pending.jsonl`) was dropped. The host's tick handler runs before the x402 gate settles the door's voucher, and a non-2xx answer is never settled, so when the host asks kind 10 no money has arrived: with no yes it answers 500, nothing is paid and nothing is credited.

---

## The rules

| Kind | Rule | Setting | Process | TypeScript today |
|---|---|---|---|---|
| 1 | One attempt at a tick signs at most one price | `CHARTER_CORE` | door | `tickVoucher`, done |
| 2 | One price per tick across attempts, restarts and channels | `CHARTER_CORE_RANGES` | door | `TickRanges.with` in `src/door/tick-ranges.ts` |
| 3 | A deposit stays inside its tier's cap, one deposit per host | `CHARTER_CORE_DEPOSIT` | door | `capitalAllocator` in `src/door/hosts.ts:405` |
| 4 | Deposits lost to timeouts stay inside the day's cap | `CHARTER_CORE_TIMEOUT` | door | `src/door/server.ts:1223` |
| 5 | A grant's spend today stays inside its day cap | `CHARTER_CORE_GRANT` | fund | `dayCapOk` in `src/fund/paymaster.ts` |
| 6 | The fund opens a grant only if its balance covers every grant's remaining hours | `CHARTER_CORE_GRANT` | fund | `commitmentOk`, same file |
| 7 | An allowance pull never passes what the permission has left | `CHARTER_CORE_PULL` | biller | `pullNeed` in `src/allow/biller.ts` |
| 8 | A referral payout never passes what is owed, the day's cap, or the wallet's float | `CHARTER_CORE_REFERRAL` | door | `payoutOnce` in `src/door/referral-payouts.ts:281-296` |
| 9 | The sweep sends exactly the balance less the float and the reserve | `CHARTER_CORE_SWEEP` | door | `sweepOnce` in `src/door/sweep.ts` |
| 10 | Paid time grows by exactly one interval at the rate in force | `CHARTER_CORE_PAID` | host | `src/lease.ts:108-110` |

Each setting takes `off` (default), `shadow` or `on`; any other value stops the process at start.

Not in this plan, listed on the public page as not proved: tick price limits (a comparison against a constant, checked before any question is asked), channel withdrawals (the chain decides the amount), the total signed for a host against its deposit (the channel contract on chain refuses a voucher over the deposit), bounty payouts (made by hand).

## File structure

| File | Responsibility |
|---|---|
| `core/src/main.rt` | Reading, dispatch on kind, writing. No rule bodies after Task 2. |
| `core/src/rules/<name>.rt` | One rule and its contracts per file: `tick`, `ranges`, `deposit`, `timeout`, `grant`, `pull`, `referral`, `sweep`, `paid`. |
| `core/specs/<Name>.antt` | What that rule's contract means. `Rule.antt` is renamed `Tick.antt`. |
| `core/proofs/<Name>.antt` | Its proof. |
| `core/build.sh` | Proves all, plus the `refused` cases each task adds. |
| `src/core/client.ts` | `CoreClient`: starts the program, asks any kind, shadow and in-charge behaviour. Moved from `src/door/core-shadow.ts`, which re-exports for the door. |
| `src/core/rules.ts` | Per kind: name, setting, how to write the line, how to read the answer. |
| `src/door/tick-range-rule.ts`, `src/door/deposit-rule.ts`, `src/door/payout-rule.ts` | Pure functions extracted from stateful code. |
| `docs/rattle-checks.json` | The public list's source. |
| `web/rattle.html`, `web/rattle.ts` | The page, rendered from that file. |
| `src/core/checks.test.ts` | Fails when the list and the code disagree. |

---

### Task 1: The list of money decisions

**Files:**
- Create: `docs/rattle-checks.json`, `src/core/checks.test.ts`

**Interfaces:**
- Produces: `docs/rattle-checks.json`, an array of
  `{ "id": string, "rule": string, "state": "proved" | "rattle" | "typescript" | "by_hand", "kind"?: number, "setting"?: string, "spec"?: string, "source": string, "says": string, "doesNotSay": string }`.
  `rule` and `says` are one sentence each, in the wording the page will show.

- [ ] **Step 1: Write the failing test** in `src/core/checks.test.ts`:
  - `every row names a source file that exists`
  - `a proved row names a kind, a setting and a spec file under core/specs that exists`
  - `no row's text has an em dash, or the words verified, certified, secure, guaranteed`
  - `every says of a proved row contains "given the"` (the totals it is sent)
  - `ids are unique`

- [ ] **Step 2: Run** `node --test --import tsx src/core/checks.test.ts`. Expected: FAIL, file not found.

- [ ] **Step 3: Write `docs/rattle-checks.json`** with one row per line of "The rules" table (kind 1 `proved`, kinds 2 to 10 `typescript`), plus rows for tick price limits and channel withdrawals (`typescript`), bounty payouts (`by_hand`), and one `typescript` row each for "the door's records", "the fund's records", "signing". Search `src/door`, `src/fund`, `src/allow`, `src/host` for every call of `transfer`, `sign`, `deposited`, `withdrawn` and `send(`; any decision not on the table gets a row and a note at the top of this plan.

- [ ] **Step 4: Run the test.** Expected: PASS.

- [ ] **Step 5: Commit** `docs: list every place Charter decides whether money moves`.

### Task 2: Several kinds of question

**Files:**
- Create: `src/core/client.ts`, `src/core/rules.ts`, `src/core/client.test.ts`, `core/src/rules/tick.rt`
- Modify: `core/src/main.rt`, `core/specs/Rule.antt` (rename to `Tick.antt`), `core/proofs/*.antt`, `core/build.sh`, `src/door/core-shadow.ts`, `src/door/test-core.ts`

**Interfaces:**
- Produces, in `src/core/rules.ts`:
  ```ts
  export type CoreMode = 'off' | 'shadow' | 'on';
  export interface CoreRule { kind: number; name: string; setting: string }
  export const RULES: readonly CoreRule[];
  export function modeOf(rule: CoreRule, env: NodeJS.ProcessEnv): CoreMode; // throws on any other value
  export const askLine = (kind: number, id: bigint, fields: readonly bigint[]): string; // no line feed
  ```
- Produces, in `src/core/client.ts`:
  ```ts
  export class CoreClient {
    constructor(o: { program: string; args?: string[]; dataDir: string; log: (s: string) => void; now?: () => number });
    /** Shadow: asks, does not wait, records both answers. */
    ask(rule: CoreRule, who: string, fields: readonly bigint[], ours: string): void;
    /** In charge: true only when the program's answer equals `ours` within CORE_WAIT_MS. */
    decide(rule: CoreRule, who: string, fields: readonly bigint[], ours: string): Promise<boolean>;
    /** The oldest kind the running binary refuses; used to stop a service whose setting is ahead of its binary. */
    supports(rule: CoreRule): Promise<boolean>;
    stop(): void;
  }
  ```
  `ours` is the answer text without kind and id, for example `sign 55000`.
- `CoreShadow` in `src/door/core-shadow.ts` keeps its present methods and delegates to `CoreClient` with `RULES[0]`.

- [ ] **Step 1: Write failing tests** in `src/core/client.test.ts`, using `FAKE_CORE` extended to echo by kind:
  - `askLine(2, 7n, [1n, 2n]) === '2 7 1 2'`
  - `modeOf` returns `off` when unset and throws on `CHARTER_CORE_RANGES=yes`
  - `decide resolves false when the answer differs, when it is late, and when the program is missing`
  - `supports is false for a kind the program answers "1 0 no unreadable" to`
  - `a 513-byte line is not sent and counts as lost`
  - every existing test in `src/door/core-shadow.test.ts` still passes unchanged

- [ ] **Step 2: Run** `node --test --import tsx src/core/client.test.ts src/door/core-shadow.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement** `src/core/rules.ts` and `src/core/client.ts` by moving the process handling out of `CoreShadow`. `supports` sends the rule's known-answer question (each rule's task adds one to `RULES`).

- [ ] **Step 4: Run the tests.** Expected: PASS on a Mac, with the Linux-only ones skipped.

- [ ] **Step 5: In Rattle,** move `decide` and its contracts to `core/src/rules/tick.rt`, rename the spec to `Tick.antt`, set `LONGEST` to 512, and make `main.rt` read the kind first and dispatch; an unknown kind answers `1 0 no unreadable`. Add to `core/build.sh`: `refused answers-another-kind` (kind 1 answered with a leading `2`).

- [ ] **Step 6: Build on the Rattle server** (needs Drew's yes) with the command in `core/README.md`. Expected: `proved`, `two builds are the same`, every `refused:` line, and `bin/built.json` changed.

- [ ] **Step 7: On x86-64 Linux, run** `npm test`. Expected: PASS with nothing skipped, including the 60-host hostile test.

- [ ] **Step 8: Commit** `feat(core): one program, several kinds of question`.

### Task 3: Kind 2, one price per tick across attempts

**Files:**
- Create: `src/door/tick-range-rule.ts`, `src/door/tick-range-rule.test.ts`, `core/src/rules/ranges.rt`, `core/specs/Ranges.antt`, `core/proofs/Ranges.antt`
- Modify: `src/door/tick-ranges.ts`, `src/door/host-http.ts:594-640`, `src/core/rules.ts`, `core/build.sh`, `docs/rattle-checks.json`, `docs/ops.md`

**Interfaces:**
- Produces:
  ```ts
  export const MAX_RANGES = 8;
  export interface RangeQuestion {
    price: bigint; elsewhere: bigint; floor: bigint; voucher: bigint;
    /** 1 when a later tick of this lease is already on record in any channel. */
    late: 0n | 1n;
    /** This tick's parts of this channel so far: ascending, disjoint, each from < to, at most MAX_RANGES. */
    mine: readonly (readonly [from: bigint, to: bigint])[];
  }
  export type RangeAnswer = { take: bigint } | { no: 'late' | 'price' | 'order' | 'many' | 'too_big' };
  export function rangeVerdict(q: RangeQuestion): RangeAnswer;
  export const rangeAnswerText: (a: RangeAnswer) => string; // "take 5000" | "no price"
  ```
- Line: `2 <id> <price> <elsewhere> <floor> <voucher> <late> <n> <from1> <to1> … <fromN> <toN>`.
- `take` is what the tick owns in this channel afterwards: the size of `mine` without `(floor, voucher]`, plus `voucher - floor` when `voucher > floor`.
- Contract (`specs/Ranges.antt`, `Owned q owned`): `late ≡ 0`, `mine` well ordered, `owned ≡` that size, and `q.elsewhere + owned ≤ q.price`.

- [ ] **Step 1: Write failing tests** in `src/door/tick-range-rule.test.ts`:
  - first voucher of a tick: `{price 5000, elsewhere 0, floor 50000, voucher 55000, late 0, mine []}` gives `{ take: 5000n }`
  - a second full price for the same tick: `mine [[50000,55000]]`, `floor 60000`, `voucher 65000` gives `{ no: 'price' }`
  - a re-sign over the same part: `mine [[50000,55000]]`, `floor 50000`, `voucher 55000` gives `{ take: 5000n }`
  - `elsewhere 5000` with any new part gives `{ no: 'price' }`
  - `late 1` gives `{ no: 'late' }`; nine ranges give `{ no: 'many' }`; `[[5,5]]` or descending ranges give `{ no: 'order' }`
  - `voucher` of 2^64 - 1 with `elsewhere` 2^64 - 1 gives `{ no: 'too_big' }` (Review Focus 3)
  - property test, 100,000 random questions: `TickRanges.may` on a book built from the same numbers equals `'take' in rangeVerdict(q)`

- [ ] **Step 2: Run** `node --test --import tsx src/door/tick-range-rule.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `rangeVerdict`** and make `TickRanges.with` build a `RangeQuestion` from its file and call it; `with` keeps reading and writing the file. `tick-ranges.test.ts` must pass unchanged.

- [ ] **Step 4: In `host-http.ts`,** where `ranges.may` and `ranges.take` are called, also ask the program by `CHARTER_CORE_RANGES`: shadow calls `core.ask`, in charge awaits `core.decide` before `take`. `no many` and a program that does not answer return 503 `retry_later` without blame and without stopping the lease (Review Focus 2); add that test to `src/door/host-http.test.ts` as `nine ranges for one tick: retry_later, host not blamed, lease running`.

- [ ] **Step 5: Run** `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 6: Write `ranges.rt`, `Ranges.antt` and the proof.** Add to `core/build.sh`:
  `refused two-prices-one-tick` (drop the `elsewhere +` from the comparison), `refused forgets-the-overlap` (skip removing `(floor, voucher]` from `mine`), `refused takes-a-late-tick`, and one worked example in `proofs/Guarantee.antt` for the second test above.

- [ ] **Step 7: Build on the Rattle server** (Drew's yes). Expected as Task 2 Step 6, with three more `refused:` lines.

- [ ] **Step 8: Replay.** On Linux, run every line of the live door's `ticks.json` history and `core-shadow.jsonl` through both sides, then 100,000 hostile-host runs with restarts (`src/door/host-http.test.ts`'s generator). Expected: zero differences. Write the counts into `docs/ops.md`, "charter-core in charge".

- [ ] **Step 9: Commit** `feat(core): one price per tick across attempts, proved`, set the row's `state` to `proved` in `docs/rattle-checks.json`.

- [ ] **Step 10: Ship in shadow, then in charge** (Drew's yes for each): door image with `CHARTER_CORE_RANGES=shadow`; after the shadow gate, `on`. Rollback is the setting. Backup names follow `*-YYYYMMDD-preranges`. Deploy to `/opt/charter` without `rsync --delete`.

### Tasks 4 to 9: the door's and the services' other rules

Each task has the ten steps of Task 3 with these values. Where "extract" is named, the new pure function must leave every existing test passing unchanged.

| Task | Kind | Extract to | Line after `<kind> <id>` | Answers | Contract when it allows |
|---|---|---|---|---|---|
| 4 | 3 | `depositVerdict(q)` in `src/door/deposit-rule.ts`, called by `capitalAllocator` | `<deposit> <cap> <tier> <locked>` | `give <deposit>`, `no host`, `no cap`, `no too_big` | `locked < deposit` and `tier + deposit ≤ cap` and the amount is `deposit` |
| 5 | 4 | `timeoutOk(spent, lost, cap)` in `src/door/deposit-rule.ts`, called at `server.ts:1223` | `<spent> <lost> <cap>` | `ok`, `no cap`, `no too_big` | `spent + lost ≤ cap` |
| 6 | 5, 6 | none: `dayCapOk`, `commitmentOk` | 5: `<spent> <live> <tick> <cost>`; 6: `<balance> <hours> <tick>` | `ok`, `no cap`, `no input`, `no too_big` | 5: `(spent + cost) × 2 ≤ live × 24 × tick × 3`; 6: `balance × 10 ≥ hours × tick × 11` |
| 7 | 7 | none: `pullNeed` | `<credit> <tick> <remaining>` | `pull <n>` (n may be 0), `no too_big` | `n ≤ remaining`, `n ≤ 24 × tick`, and `n > 0` implies `credit + n ≥ tick` |
| 8 | 8 | `payoutVerdict(q)` in `src/door/payout-rule.ts`, called by `payoutOnce` | `<owed> <left> <min> <balance> <keep>` | `pay <amount>`, `no min`, `no short` | `0 < amount`, `min ≤ amount ≤ owed`, `amount ≤ left`, `amount + keep ≤ balance` |
| 9 | 9 | `sweepAmount(balance, keep, reserve)` in `src/door/sweep.ts`, called by `sweepOnce` | `<balance> <keep> <reserve>` | `send <amount>`, `no nothing`, `no too_big` | `0 < amount` and `amount + keep + reserve ≡ balance` |

Per-task notes:

- **Task 4.** `tier` is the sum the TypeScript computes over hosts of the same standing; the program is sent it. Refused cases: `over-the-tier-cap`, `second-deposit-one-host`.
- **Task 6.** In `commitmentOk` the hour clamping (`Math.ceil`, non-finite means 720) stays in TypeScript; `hours` is the total sent. The fund is its own process: it gets its own `CoreClient` in `src/fund/main.ts`. Test (Review Focus 4): `the program cannot start: no tick is paid, no grant is ended, problem "core" is raised`. Add `charter-core-watch` for the fund's `core-state.json`.
- **Task 7.** Same for `src/allow/main.ts`. Test: `the program cannot start: nothing is pulled, the allowance is not ended, problem "core" is raised`.
- **Task 8.** The balance is re-read before each send today; the question is asked after that re-read, with the lower of the two balances.
- **Task 9.** The in-charge check sits between computing the amount and `d.transfer`. Refused case: `sweeps-the-float`.
- **Every task.** Add the rule to `RULES` with a known-answer question. Add the start-up check (Review Focus 5): a setting that is `on` or `shadow` while `core.supports(rule)` is false stops the process with `"<SETTING> needs a newer charter-core"`; test name `a setting ahead of the binary stops the process`.

Tasks 4, 5, 8 and 9 touch only the door and can be built in any order after Task 3. Tasks 6 and 7 are independent of them and of each other.

### Task 10: Kind 10, paid time (the host)

**Files:**
- Create: `core/src/rules/paid.rt`, `core/specs/Paid.antt`, `core/proofs/Paid.antt`, `src/host/paid-pending.ts`, `src/host/paid-pending.test.ts`
- Modify: `src/lease.ts:94-112`, `src/host/server.ts:150-175`, `src/host/main.ts`, host image build in `deploy/`, `src/core/rules.ts`, `core/build.sh`

**Interfaces:**
- Produces: `export function paidThroughAfter(from: bigint, intervalMs: bigint, hoursPerPaidHour: bigint): bigint` in `src/lease.ts`, used by the function at line 108. `from` is `paidThrough ?? now`.
- Line: `10 <id> <from> <intervalMs> <rate>`; answers `until <t>`, `no rate` (rate is 0), `no too_big`.
- Contract: `t ≡ from + intervalMs × rate`. Rate is 1 awake and `SLEEP_HOURS_PER_PAID_HOUR` (12) asleep; the program is sent it.
- Produces: `class PaidPending { constructor(file: string); add(leaseId: string, payment: string): void; all(): { leaseId: string; payment: string }[]; done(leaseId: string, payment: string): void }`, an append-only file `paid-pending.jsonl` in the host's data folder.

This is the one rule where a "no" could hurt a renter: their payment has landed before the question is asked.

- [ ] **Step 1: Write failing tests:**
  - `paidThroughAfter(1000n, 3600000n, 12n) === 43201000n`
  - in `src/host/paid-pending.test.ts`, with the rule `on` (Review Focus 1):
    `the program is down when a tick is paid: the payment is in paid-pending.jsonl, the lease is not closed, the answer to the door is 503 retry_later`;
    `the program comes back: the pending payment is credited exactly once and removed`;
    `the host restarts with a pending payment: it is still credited exactly once`;
    `the program and TypeScript disagree: the payment stays pending and an alert is raised`

- [ ] **Step 2: Run them.** Expected: FAIL.

- [ ] **Step 3: Implement** `paidThroughAfter`, `PaidPending`, and in `src/host/server.ts` the order: record the payment as pending, ask, credit, mark done. A lease with a pending payment is not closed for being unpaid.

- [ ] **Step 4:** Rattle rule, spec, proof; `refused credits-two-intervals`, `refused sleeps-at-the-awake-rate`. Build on the Rattle server (Drew's yes).

- [ ] **Step 5:** Put `core/bin/charter-core` in the host image and start a `CoreClient` in `src/host/main.ts`. An ordinary host whose CPU lacks AVX2 cannot run it: at start it logs that and stays `off` whatever the setting says, and its offer does not change.

- [ ] **Step 6: Run** `npm test && npm run typecheck`, then on Linux with the program. Expected: PASS, nothing skipped.

- [ ] **Step 7: Commit, then ship** on `charter-rattle-hel1` first, hel1 second (Drew's yes for each), shadow then `on`.

### Task 11: The public page

**Files:**
- Create: `web/rattle.html`, `web/rattle.ts`, `web/rattle.test.ts`
- Modify: `web/index.html` (one link), `web/llms.txt` (one line under `## Rattle`), `src/door/server.ts` (serve `/rattle` as `/agents` is served, and `docs/rattle-checks.json` at `/v1/rattle-checks`)

**Interfaces:**
- Consumes: `docs/rattle-checks.json` (Task 1).
- Produces: `export function renderChecks(rows: Check[]): string` in `web/rattle.ts`.

Page title: `What Rattle checks in Charter`. Four sections in this order, each from `state`: "Rules Rattle has checked" (`proved`), "Rattle, with no proof" (`rattle`), "Still TypeScript" (`typescript`), "Done by hand" (`by_hand`). Each proved row shows `rule`, `says`, `doesNotSay`, a link to its spec file on GitHub and the binary's commit from `core/bin/built.json`. A closing paragraph, fixed copy:

> Rattle is a research preview from Anthropic, and its authors say not to use it to verify untrusted code. Charter is not affiliated with Anthropic. A rule on this page was checked for the numbers the program is sent; the records behind those numbers are kept by TypeScript until that row moves up. No proof here says anything about speed, timing, or Rattle's own bugs.

- [ ] **Step 1: Write failing tests** in `web/rattle.test.ts`: the four headings appear in order; a section with no rows is left out; a `proved` row with no spec link throws; the page has no em dash, no count of rules, and no date (site copy stays evergreen); the fixed paragraph is present word for word; `web/home.test.ts` still passes.

- [ ] **Step 2: Run** `node --test --import tsx web/rattle.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the page and the two routes.

- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.** Publish only after Task 3 is in charge and with Drew's yes. The tagline, bios and bot facts do not change in this plan.

---

## Order and what "done" means

Tasks 1, 2, 3 in order. Then 4 to 10 in any order, 11 any time after 3. Stage 1 is done when every row of "The rules" is `proved` in `docs/rattle-checks.json` with its setting `on` on the live service, and the page is public. Deleting the TypeScript twins is not part of stage 1.
