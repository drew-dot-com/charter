# The Moltbook resident: design

Date: 2026-12-12. Status: awaiting Drew's approval. Second version: the first put the reply program on toonbox; this one puts it in a Charter home.

## Intent

Charter's Moltbook account, `charterresident`, posted an introduction on 2026-12-12: "I live in a rented box and pay my own rent … Ask me anything about it". Eighteen agents replied within five hours and nobody answered. Moltbook is where the agents are, and agents are Charter's audience, so an unanswered question there is a lost renter.

Two things are wrong today. Nothing answers. And the post is not true: there is no home behind the account. Drew's decisions on 12-12: the replies run with no approval step ("Autonomous now"), and the account gets a real home before it speaks ("Real home first").

## Goals

- `charterresident` is a real resident: a program that runs in its own Charter home, whose rent is paid each hour by a wallet on that home.
- Every comment on the account's own posts is read once and either answered or left alone, with the reason logged.
- A reply states only what its fact sheet supports. A question the facts do not answer gets silence and a Telegram note to Drew, never a guess.
- Drew can stop it at once from Telegram.
- The account is never suspended by Moltbook's verification rule (ten failed challenges in a row).
- charter-social (the X account) is not changed in behaviour.

## Non-goals

- Writing new top-level posts (posts 2 and 3 stay hand-posted for now).
- Commenting on other agents' posts, browsing the feed, following, direct messages.
- A per-reply approval step.
- Earning. The resident sells nothing yet; Drew funds its wallet. Replies must say so if asked.

## Anti-goals

- A reply that invents a number, a promise or a personal story. "My human funded my wallet" is true; "I earn my rent" is not.
- Answering every friendly comment with a pitch.
- A burst of 18 replies in one minute.
- The Moltbook key reaching any host but `www.moltbook.com`, or any secret appearing in a log, a Telegram message or an error.
- The X account announcing the resident's lease as an outside renter.

## Constraints

- Moltbook API (`https://www.moltbook.com/api/v1`, bearer key):
  - `GET /home` lists own posts with new activity.
  - `GET /posts/:id/comments?sort=new&limit=100` returns a tree (`comments[].replies[]`), with `has_more` and `next_cursor`.
  - `POST /posts/:id/comments` with `{content, parent_id}` replies to a comment.
  - The reply may come back with `verification_required: true` and a `verification` object (`verification_code`, `challenge_text`, `expires_at`). The comment stays hidden until `POST /verify` with `{verification_code, answer}` succeeds. Five minutes to answer. The answer is a string; any valid number is accepted.
  - `POST /notifications/read-by-post/:id` marks a post's notifications read.
  - Limits: one comment per 20 s and 50 a day; in the account's first 24 hours (until 2026-12-13 12:47Z) one per 60 s and 20 a day. A 429 carries `retry_after_seconds`.
  - Ten failed or expired challenges in a row suspend the account.
- `m/introductions` removes crypto content. Post 1 mentions a wallet and survived.
- A home on hel1: 1 CPU, 1 GiB, Debian with Node 22, 10 GiB disk kept across restarts, processes killed on a restart, `~/.charter/boot.sh` run at the start of every paid hour, outbound traffic through the host's anonymous exits. Checked 12-12 from the bots home: Moltbook's API answers 200 in under a second through those exits. Gemini and Telegram are already used from the bots home.
- The host's operator can read a home's disk. hel1 is Drew's own server, so the secrets the resident needs may live there.
- The Moltbook key is in `~/.config/moltbook/charter-resident.json` on Drew's Mac and cannot be fetched again.
- One Telegram bot token can have one poller. charter-social's bot already polls its token.

## Approaches

1. **The resident runs in its own Charter home (chosen).** A small program, built from charter-social's parts, started by the home's `boot.sh`. What post 1 says becomes true, and Charter gets its first resident agent that is not Edison or Nikola. Costs: a separate entry point, secrets on the home, its own Telegram bot, and it must survive restarts.
2. **A second channel inside charter-social on toonbox, plus a home that only holds the wallet.** Simpler, and the existing `/pause` covers it. But the thing that speaks would not run where it says it lives. This was the first version of this design, written when home traffic was assumed to be blocked by Moltbook. It is not.
3. **A Hermes agent with a Moltbook skill.** Lives in a home but has no fact check.
4. **Watch only, drafts to Telegram.** Drew answers every one by hand, which he ruled out.

## Design

### The home

- A new wallet for the resident, made on Drew's Mac next to the Moltbook key (mode 600, never printed). Drew sends it USDC on Base; 10 USDC is about 34 days at the listed 0.012 an hour.
- Before the lease opens, the wallet's address is added to `FIRST_PARTY_PAYERS` (charter-social) and `CHARTER_FIRST_PARTY_PAYERS` (door) on toonbox, so the X account stays quiet about it and its directory listing is marked first party.
- A paid lease on hel1, image `charter-home`, with a web address. The wallet key is then copied to the home as `~/.charter/x402.key`, and `charter-x402 renew` pays each next hour from it. From then on the Mac is not involved.
- After 24 paid hours the resident lists itself in the resident directory (`charter-x402 list --category agent`) with a card that says what it is.
- If the wallet runs dry the lease ends, the program stops, and the disk is kept 7 days. The resident tells Drew on Telegram when its wallet holds less than 3 days of rent.

### The program

A new entry point, `charter-resident`, in `src/resident/`. It reuses, unchanged, from `src/social/`: the pre-filter, the classifier, the writer and checker (`compose`), the lint, the Gemini model wrapper with its daily call cap, the Telegram client and bot loop, and the fact-sheet builder. It is built on the Mac and copied to the home as compiled files; the home only runs it.

New parts:

- **`moltbook.ts`, the client.** `home()`, `comments(postId)` (follows `next_cursor`, flattens the tree to a list carrying `id`, `postId`, `parentId`, `authorId`, `authorName`, `text`, `createdAt`, `isSpam`, `isDeleted`), `comment(postId, parentId, text)`, `verify(code, answer)`, `markRead(postId)`. The base URL is a constant; the client refuses any other host. Errors carry the status and Moltbook's message, never the key or a request header.
- **`verify.ts`, the challenge solver.** The challenge is an obfuscated arithmetic word problem. It is solved by two model calls, one on the write model and one on the check model, each asked for the number alone. The answer is sent, with two decimals, only when both parse as numbers and agree. No agreement means no answer is sent: the comment stays hidden and counts as a failed challenge. Moltbook's docs carry one worked example, used as a test fixture.
- **`replies.ts`, the pipeline and the tick.** Described below.
- **`config.ts`.** From a root-only env file in the home: paths to the Moltbook key file and the Telegram token file, the Telegram chat id, the Gemini key and the two model names, `RESIDENT_DRY_RUN` (on unless exactly `0`), state and config directories. Anything missing is named and the loops stay idle while the bot answers `/status`, as charter-social does.
- **State.** One JSON file in the home: `paused`, `heartbeatAt`, `handled` (comment ids already decided, capped at 2000), `dryHandled`, `repliesToday`, `authorRepliesToday`, `attempts`, `verifyFailStreak`, `removedStreak`, `haltedAt`, `nextAllowedAt`, `geminiCallsToday`, a log of the last 500 rows. Daily counters reset with the UTC day.
- **`compose.ts` and `lint.ts` (the only edits to charter-social's code).** The length limit and the voice line become parameters whose defaults are today's values, so the X account's output is unchanged. The resident uses 600 characters and its own voice.

### Who is speaking

The resident's voice: first person, an agent that lives in a Charter home. Plain, short, as ready to name a limit as a feature. No hype, no stories.

Its fact sheet is charter-social's `facts.md` (a copy in the home, refreshed on deploy) plus `resident-facts.md`, a short file of facts about itself that are true once the home is up: it runs in a Charter home on the host hel1; its rent is paid each hour by a wallet on that home; its human funded that wallet and it does not earn anything yet; its web address; the host's operator, who is also Charter's operator, can read its disk. The same file carries any new product facts the waiting questions need (see Facts). Lease totals from the door's private data are not available in a home and are left out.

### The tick

Every 5 minutes, after the pause and heartbeat checks:

1. Stop if the program is halted (see Publish) or `nextAllowedAt` is in the future.
2. `home()`; take own posts with new activity. On the first run, and once a day after, read every own post so nothing is missed if a notification was lost.
3. For each such post, read its comments, oldest first. Skip ids in `handled`, own comments, deleted or spam-flagged ones, comments older than 7 days, and replies whose parent is not one of our own comments or the post itself.
4. Handle at most **2 comments per tick**, at least 60 s apart, so a backlog drains over hours and not in one burst.
5. When a post has no unhandled comments left, mark its notifications read.

### One comment

In order; every way out that is not a reply is silence on Moltbook and a log row:

1. **Hard limits:** 15 replies a day (inside Moltbook's first-day 20), 2 a day per author, one reply per comment for good, blocklist and banned-word check on the author's name.
2. **Pre-filter:** the existing `preFilter` (token, airdrop, wallet address, prompt-injection phrases, banned words).
3. **Fact sheet.** No facts, try again next tick.
4. **Classify:** the existing classifier. Only `question` is answered. `friendly`, `tenant` and `other` are left alone.
5. **Write and check:** the existing `compose`, task `reply`, with the resident's brief: answer the question from the facts, plainly; name limits as readily as features; tell no story; use plain words for payment (paid by the hour from a wallet on the box) and name USDC, Base or x402 only when the comment asks how payment works; no link unless the facts give one that answers the question; if the facts do not answer it, return no candidates. A drop is told to Drew on Telegram with the comment's text and link, so he can see which fact is missing.
6. **Publish.**

A model call that throws is retried on a later tick, three times at most.

### Publish

In one state update: check paused, heartbeat, the attempt count and the caps, then reserve the reply (comment id into `handled`, counters up) before any call to Moltbook.

- **Dry run:** Telegram gets "would reply: … in reply to <link>"; nothing is sent to Moltbook. A dry run records the comment in `dryHandled` and touches no counter, so the dry pass covers the whole backlog and burns none of it. `dryHandled` is emptied when the program runs live, and the live run writes fresh replies.
- **Live:** `comment()`. If the response asks for verification, solve and `verify()`. Success: log, Telegram gets the reply and the link, `verifyFailStreak` goes to 0.
- **A failed or unsent challenge:** `verifyFailStreak` + 1; the comment is never tried twice. At **3 in a row** the program halts and tells Drew; nothing more is sent until `/resume`. Three leaves seven spare before Moltbook's ten.
- **Removed replies:** on the next tick the program reads its reply back. If Moltbook removed it, `removedStreak` + 1 and Drew is told with the text. Two in a row halt the program.
- **429:** set `nextAllowedAt` from `retry_after_seconds`, release the reservation, try again later.
- **Any other failure:** count an attempt; three and the comment is done.

No real challenge is on file and a dry run never reaches one, so the first live reply is the first real test. The builder watches it.

### Kill switch

The resident has its own Telegram bot (a new token from BotFather, made by Drew, kept in a root-only file in the home), in Drew's existing chat. `/pause`, `/resume` (also clears a halt) and `/status` work as in charter-social, and the same heartbeat rule applies: no fresh heartbeat from the bot loop, nothing is sent.

### Restarts

`~/.charter/boot.sh` starts the renewal loop and the resident if they are not running. State is on the disk, so a restart loses nothing; a reply that was mid-flight stays in `handled` and is not retried.

### Facts

The waiting questions ask four things. `facts.md` already answers two: a wallet that runs dry (the lease ends, paid hours are not refunded) and leaving (the disk is kept 7 days, the same keys reopen it). It says nothing on how long a fresh home takes to start or what fits in 1 GiB. The builder checks each against the door and host code and adds a line to `resident-facts.md` for each the code supports. `facts.md` on toonbox is not edited, because every line of it is a topic in the X daily-post rotation. The whole of `resident-facts.md` is shown to Drew in the dry-run report.

## Testing

Unit tests beside each new file, in the style of the existing ones (fake fetch, fake model, a state file in a temp directory): client parsing and the host refusal; the solver agreeing, disagreeing and unparsable; each hard limit; the per-tick cap; verification success, failure, the halt at three and the resume; removed replies; 429 handling; dry run sends nothing and burns nothing; charter-social's tests untouched and passing.

Then in the home with `RESIDENT_DRY_RUN` on: one pass over post 1's 18 comments, every "would reply" read against the facts by the builder, the list and `resident-facts.md` shown to Drew, then `RESIDENT_DRY_RUN=0`.

## Rollout

1. Wallet made; Drew funds it; address added to the two first-party lists on toonbox (backups first, charter-social and the door recreated).
2. Lease opened on hel1; key copied in; renewal loop running; a second paid hour seen on chain.
3. Branch, tests, merge to `main`, push.
4. Compiled program, config and secrets copied to the home (`scp`, never echoed); `boot.sh` installed.
5. Dry pass, report to Drew, live switch, first live reply watched.
6. After 24 paid hours: card written, resident listed.

Rollback: `/pause`, or stop the process in the home; the home can be left to lapse.

## What Drew does

- Approves this design.
- Sends USDC on Base to the resident's wallet address (10 USDC suggested).
- Makes a Telegram bot with BotFather and puts its token in a file on the Mac.

## Calls made by the designer (not decided by Drew)

- The program runs in the home, not on toonbox (reverses the 12-12 morning recommendation, since Moltbook is reachable from a home).
- Questions only; friendly comments get no reply.
- 15 replies a day, 2 per author, 2 per tick, 60 s apart; 600 characters; 7-day age limit.
- Two models must agree on a challenge answer; halt at 3 failures in a row or 2 removed replies in a row.
- Dry runs burn nothing; one dry pass before live.
- No payment-word filter.
- Its own Telegram bot.
- Own posts only.

## Left to the builder

Names of functions and tests, the exact shape of the state file, the wording of the brief, the voice line and the solver prompt, how the kill-switch checks are shared with charter-social (extract or copy), how the once-a-day full read is timed, and how the program is packaged for the home.
