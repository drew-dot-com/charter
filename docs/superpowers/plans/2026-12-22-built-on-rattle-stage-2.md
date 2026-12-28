# Built on Rattle, stage 2: JSON, HTTP and files. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rattle code that reads and writes JSON, serves and calls HTTP/1.1, and keeps files the way Charter's TypeScript does, tested against that TypeScript, so that stage 3 can build a host on it.

**Architecture:** One folder of shared Rattle source, `rattle/base/`, with the parsing and writing in pure functions that never panic, and a thin layer around them that touches sockets and files. A test program, `base-check`, answers framed questions so that TypeScript tests compare both sides on the same bytes. A second one, `base-serve`, is a small server used for hostile clients, load and a one-hour run. Nothing in this stage serves a renter, holds a key or moves money.

**Tech Stack:** Rattle at commit `3237c149…` (pinned in `core/build.sh`), built on `charter-rattle-hel1`; TypeScript tests on Node (`node --test --import tsx`); Caddy for outgoing TLS; no new npm dependency.

**Spec:** `docs/superpowers/specs/2026-12-21-built-on-rattle-design.md` ("Stage 2: building blocks", "Constraints", "Gates").

## What a trial showed (2026-12-22)

A 45-line HTTP server in Rattle (a thread per connection, one JSON answer and one appended log line per request), and a second small program for files and Docker, were built on the Rattle server. Both proved with no axioms and no contracts of their own, which covers memory safety and nothing about what they answer.

| | Rattle | Node |
|---|---|---|
| Requests a second, 1 connection | 12,466 | 8,273 |
| Requests a second, 50 connections | 22,864 | 26,873 |
| p99 at 50 connections | 5.4 ms | 3.9 ms |
| Memory afterwards | 1.4 MiB | 23 MiB |
| Failed answers | 0 | 0 |

One run of 5 s each, on one machine, against a bare `node:http` server and not Express. It says that speed is unlikely to stop this, no more.

- **There already:** TCP and Unix sockets, read timeouts, threads, append mode, `sync_all`, `rename`, file modes. The proof took 7 s.
- **Not there: starting a program.** The compiler's own docs say the library "can't start a process". The TypeScript host runs `docker`, `losetup`, `mkfs.ext4` and `truncate`. A Rattle program did reach Docker's API over `/var/run/docker.sock`. The other three have no answer yet. See "Handed to stage 3".
- **A panic ends the whole process**, not one request: nothing unwinds. So does running out of stack.

## Global Constraints

- Nothing here is deployed, answers a public address, holds a key, or moves money. No service in `src/` changes behaviour.
- **Each of these needs Drew's yes, each time:** merging, anything on toonbox or hel1, any post. Building, proving and testing on the Rattle server in `/root/charter-stage2/` is approved; never touch `/srv/rattle`, and leave 2 CPUs for the live host there.
- No foreign code and no axioms: either voids the theorem.
- Every function in `json`, `http/head`, `http/body`, `lines` and `sha256` is under `#![never_panics]`. The socket and file layer uses no `unwrap`, `expect`, indexing that can fail, or `panic!`.
- Every size that comes from outside has a limit, checked before memory is taken for it. Limits: head 16 KiB, body 160 KiB unless the caller gives less, JSON depth 64, 128 connections with 1,000 requests each (512 without a limit on requests, until the hour of Task 8 failed on memory).
- Wording: "Rattle checked this rule" for what a contract states, and only that. Never "verified", "certified", "secure" or "guaranteed". No em dashes in anything that ships.
- Where Rattle and TypeScript differ on an input, the difference is refused by Rattle, listed in `rattle/README.md`, and pinned by a test. No silent difference.
- Programs are built only by `rattle/build.sh` on the Rattle server and committed with `rattle/bin/built.json`. Tests that need them skip elsewhere through `coreRunsHere()`. A skip is not a pass.
- `core/` does not change in this stage.

## Review Focus

1. **A client that sends one byte every few seconds, or 512 of them.** Expected: the whole head has 10 s, not each read; the connection then closes; other clients are still answered. (Task 5)
2. **A request whose length is said two ways** (`Content-Length` with `Transfer-Encoding`, or two lengths). Expected: 400 and the connection closes. Guessing lets one request hide inside another behind Caddy. (Task 4)
3. **JSON nested 100,000 deep.** Expected: refused at 65, and the process lives. (Task 2)
4. **The disk fills, or the process is killed, in the middle of a save.** Expected: the old file is whole. A file that cannot be read is an error, never an empty store. (Task 6)
5. **A record file that TypeScript wrote and Rattle appends to, and the reverse, with a torn last line.** Expected: only the torn line is lost, and the next record starts on its own line. (Task 6)

Each line's test is in the task named.

## Decisions made here

- **Numbers.** `Int(i64)` for whole numbers within ±(2^53 - 1), written with no leading zero, fraction or exponent. Every other valid JSON number is `Raw`, its text kept as it came. No floating point, so no rounding. Charter's money is already decimal strings.
- **Text is UTF-8.** Bytes that are not UTF-8, and a lone surrogate escape (`\ud800`), are refused. Node accepts both by replacing or keeping them. This is a listed difference.
- **Repeated keys.** All are kept in order. The `get` that gives the last, as JavaScript does, was not written in this stage: see "Handed to stage 3".
- **A thread per connection,** at most 128 (512 until Task 8), the next one answered 503 and closed. No async: Rattle's library has no reactor, and the door has far fewer callers than this.
- **Idle connections close after 125 s,** longer than Caddy keeps them (120 s), so Caddy is always the side that closes and never sends a request into a closing connection.
- **Outgoing HTTPS goes through Caddy on loopback, one listener for each fixed address** (the door, the facilitator, the RPC). It cannot serve addresses that are not known when it starts. See "Handed to stage 3".
- **Signatures come from outside.** The client builds the exact message to sign and asks a signer on a Unix socket. Keys move only in stage 6.

## File structure

| File | Responsibility |
|---|---|
| `rattle/base/src/json.rt` | `Json`, reading, writing. Pure. (`get` was planned here and not written.) |
| `rattle/base/src/http/head.rt` | Request and response heads: parse and write. Pure. |
| `rattle/base/src/http/body.rt` | Which length a message has; chunked decoding. Pure. |
| `rattle/base/src/http/server.rt` | Listener, threads, deadlines, limits. |
| `rattle/base/src/http/client.rt` | One request over TCP or a Unix socket. |
| `rattle/base/src/lines.rt` | Records in a `.jsonl` file: join, split, torn end. Pure. |
| `rattle/base/src/store.rt` | Replace a file whole; append a line; read either. |
| `rattle/base/src/sha256.rt` | SHA-256. Pure. |
| `rattle/base/src/door_message.rt` | The text that `doorAuthMessage` in `src/door-auth.ts` builds. |
| `rattle/base/specs/`, `rattle/base/proofs/` | What the contracts mean, and their proofs. |
| `rattle/check/src/main.rt` | `base-check`: framed questions on stdin. |
| `rattle/serve/src/main.rt` | `base-serve`: the server on loopback, and `base-serve call <url>`, the client. |
| `rattle/build.sh` | Copies `base/` into each program's crate as the module `base`, proves, builds twice, refuses the broken versions, writes `rattle/bin/`. The build driver takes one crate, so shared code is copied in, never linked. |
| `rattle/bin/` | `base-check`, `base-serve`, `built.json` (same fields as `core/bin/built.json`, `source` over `rattle/`). |
| `rattle/README.md` | What each contract says and does not; the listed differences. |
| `src/rattle-base/check.ts` | Runs `base-check` for tests. |
| `src/rattle-base/*.test.ts` | The comparisons. |
| `deploy/egress/Caddyfile` | Outgoing TLS. |
| `docs/rattle-stage-2-report.md` | The report the design asks for. |

---

### Task 1: The JSON contract, and whether Rattle can prove it

The riskiest part goes first: a proof over a type that contains itself. If it fails, the rest of the plan is still worth doing, with a weaker claim, and Drew hears it here and not at the end.

**Files:**
- Create: `rattle/base/src/json.rt`, `rattle/base/specs/Json.antt`, `rattle/base/proofs/Json.antt`, `rattle/check/src/main.rt`, `rattle/build.sh`

**Interfaces:**
- Produces, in `base::json`:
  - `pub enum Json { Null, Bool(bool), Int(i64), Raw(String), Str(String), Arr(Vec<Json>), Obj(Vec<(String, Json)>) }`
  - `pub fn read(text: &[u8]) -> Result<Json, Bad>` with `pub enum Bad { Syntax, Depth, Utf8, Trailing }`
  - `pub fn write(v: &Json, out: &mut Vec<u8>)`
  - `pub const DEPTH: usize = 64;`
- Produces: `rattle/build.sh`, run from a copy of the repo on the Rattle server. Exits 0 only when both programs prove, two builds are identical and every broken version is refused.

- [ ] **Step 1: State the contracts** in `specs/Json.antt`. `WellFormed v` means: depth at most 64; `Int` within ±(2^53 - 1); every `Raw` is a JSON number that `Int` does not cover.
  - `round_trip`: for every well-formed `v`, `read(write(v)) = Ok(v)`.
  - `one_line`: `write(v)` has no byte below 0x20. A record can then never break a `.jsonl` file into two.
  - `reads_well_formed`: `read(t) = Ok(v)` implies `WellFormed v`.
- [ ] **Step 2: Write `read` and `write` with no proof,** and build with the driver's `unproved` mode. `write` gives the bytes that `JSON.stringify` gives: escapes `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, other bytes below 0x20 as `\u00xx` in lower case, everything else as it is.
- [ ] **Step 3: Prove `one_line`,** then `reads_well_formed`, then `round_trip` in this order: strings, `Int`, `Raw`, arrays and objects by depth.
- [ ] **Step 4: Decide.** If `round_trip` does not prove for the whole type, keep it for strings and numbers, and say in `rattle/README.md` that arrays and objects are tested and not proved. Do not add an axiom. Tell Drew which it was before Task 2.
- [ ] **Step 5: Write `rattle/build.sh`** from `core/build.sh`: same compiler hashes, `--network none`, `refused` and `as_many`. Broken versions that must be refused: a quote written without its escape; a newline written as it is; `\u001f` written as `\u001e`; a depth check that lets 65 through; `Int` accepting 2^53.
- [ ] **Step 6: Run** `rattle/build.sh` on the Rattle server. Expected: `proved`, `two builds are the same`, five `refused:` lines, exit 0.
- [ ] **Step 7: Commit** with the log's last 20 lines in the message.

### Task 2: JSON against `JSON.parse` and `JSON.stringify`

**Files:**
- Modify: `rattle/check/src/main.rt`
- Create: `src/rattle-base/check.ts`, `src/rattle-base/json.test.ts`, `rattle/README.md`, `rattle/bin/*`

**Interfaces:**
- Consumes: Task 1's `read`, `write`.
- Produces: `base-check`'s frame. A question is one byte of operation, a length as 4 bytes little-endian, then the bytes. An answer is one byte (0 ok, 1 refused), a length the same way, then the bytes; for a refusal the bytes are its name. A length over 4 MiB ends the program with status 2. Operation `j`: read JSON, write it back.
- Produces: `export async function ask(questions: Array<{ op: string; bytes: Uint8Array }>): Promise<Array<{ ok: boolean; bytes: Buffer }>>` in `check.ts`. Later tasks add operations and no new harness.

- [ ] **Step 1: Write the failing tests:**
  - `200,000 random values: what Rattle writes is byte for byte JSON.stringify of what JSON.parse gives` (whole numbers, strings and nesting; a seeded generator, `seeded()` from `src/door/test-core.ts`).
  - `numbers that are not whole keep their text`: `1.50`, `1e3`, `-0`, `9007199254740993` come back as they went in.
  - `200,000 damaged texts: Rattle accepts only what JSON.parse accepts` (one byte changed, removed, added or cut).
  - `the listed differences are refused`: `"\ud800"` gives `Utf8`, the bytes `22 ff 22` give `Utf8`, 65 arrays deep gives `Depth`, 64 is accepted.
  - `100,000 arrays deep is refused and the next question is still answered`.
  - `every line of the repo's own JSON files reads and writes back to an equal value`: `package-lock.json`, `docs/rattle-checks.json`.
- [ ] **Step 2: Run** `node --test --import tsx src/rattle-base/json.test.ts` on the Rattle server. Expected: FAIL, no `rattle/bin/base-check`.
- [ ] **Step 3: Implement** the frame and operation `j`, build, and copy `rattle/bin/`.
- [ ] **Step 4: Run again.** Expected: PASS, 0 skipped.
- [ ] **Step 5: Add** `src/rattle-base/built.test.ts`: fails when the hash of the files under `rattle/` differs from `built.json`, as `src/door/core-shadow.test.ts:29` does for `core/`. Run it, then commit.

### Task 3: SHA-256 and the door's message

The host checks a signature on every request from the door, over a text that has the body's SHA-256. This task makes the text. It checks no signature.

**Files:**
- Create: `rattle/base/src/sha256.rt`, `rattle/base/src/door_message.rt`, `src/rattle-base/message.test.ts`
- Modify: `rattle/check/src/main.rt`

**Interfaces:**
- Produces: `pub fn sha256(bytes: &[u8]) -> [u8; 32]`; `pub fn door_message(origin: &str, method: &str, path: &str, body: &[u8], ts: u64) -> String`. `origin` is already in the form `new URL(x).origin` gives; making it so is the caller's work.
- Operations: `s` gives the digest in hex. `m` takes a JSON array `[origin, method, path, body, ts]` and gives the message.

- [ ] **Step 1: Write the failing tests:** `the published SHA-256 vectors` (empty, `abc`, the 56-byte one, one million `a`); `20,000 random inputs of 0 to 300 bytes match node:crypto` (every padding length); `5,000 random messages match doorAuthMessage`.
- [ ] **Step 2: Run them,** see them fail with `refused: op`.
- [ ] **Step 3: Implement both.** Contract for `sha256`: it never panics. That the digest is right is tested, not proved, and `rattle/README.md` says so.
- [ ] **Step 4: Build, run, commit.** Expected: PASS.

### Task 4: HTTP heads and bodies

**Files:**
- Create: `rattle/base/src/http/head.rt`, `rattle/base/src/http/body.rt`, `rattle/base/specs/Http.antt`, `rattle/base/proofs/Http.antt`, `src/rattle-base/http-parse.test.ts`
- Modify: `rattle/check/src/main.rt`, `rattle/build.sh`

**Interfaces:**
- Produces:
  - `pub struct Request { method: String, target: String, headers: Vec<(String, String)> }`, names in lower case, order kept
  - `pub struct Response { status: u16, headers: Vec<(String, String)> }`
  - `pub fn read_request(head: &[u8]) -> Result<Request, HeadBad>` and `read_response`, with `pub enum HeadBad { Syntax, TooLong, Version }`
  - `pub fn write_response(status: u16, headers: &[(&str, &str)], body_len: usize) -> Option<Vec<u8>>` and `write_request(method, target, headers, body_len)`: `None` when a name or value could break the head
  - `pub enum Length { None, Fixed(usize), Chunked }` and `pub fn length_of(headers: &[(String, String)], limit: usize) -> Result<Length, BodyBad>` with `pub enum BodyBad { Conflict, Syntax, TooLong }`
  - `pub fn unchunk(bytes: &[u8], limit: usize) -> Result<Option<(Vec<u8>, usize)>, BodyBad>`: `None` for not finished, else the body and how many bytes it took
- Operations: `q` parses a request head and gives it as JSON; `c` runs `unchunk`.

- [ ] **Step 1: State the contracts.**
  - `no_injection`: when `write_response` gives `Some`, the head has exactly one line per header given, plus the status line and `Content-Length`.
  - `length_is_one`: `length_of` gives `Fixed` or `Chunked` only when the headers say one length in one way.
- [ ] **Step 2: Write the failing tests:**
  - `refused`: `Content-Length` with `Transfer-Encoding`; two `Content-Length`, equal or not; `Content-Length: +5`, `-1`, `5 5`, and 20 digits; `Transfer-Encoding: gzip, chunked`; a space before a header's colon; a header line that starts with a space; a line that ends in a bare line feed; a zero byte; `HTTP/2.0`; a head of 16,385 bytes.
  - `accepted`: `HTTP/1.0`; an empty header value; a repeated header that is not a length; `Transfer-Encoding: Chunked`.
  - `50,000 random heads that node:http accepts are read the same` (method, target, headers). Node is run on loopback with a server that echoes what it parsed.
  - `10,000 bodies in random chunks, with extensions and trailers, come back whole`; `a chunk size over the limit is refused before its bytes arrive`.
- [ ] **Step 3: Implement, prove, and add the broken versions** that must be refused: a header value with a line feed let through; `Conflict` never given.
- [ ] **Step 4: Build, run, commit.** Expected: PASS, and two more `refused:` lines.

### Task 5: The server

**Files:**
- Create: `rattle/base/src/http/server.rt`, `rattle/serve/src/main.rt`, `src/rattle-base/server.test.ts`
- Modify: `rattle/build.sh`

**Interfaces:**
- Consumes: Task 1's `Json`, `read` and `write`; Task 4.
- Produces:
  - `pub struct Limits { head_ms: u64, body_ms: u64, idle_ms: u64, body: usize, connections: usize, requests: usize }` with `Limits::usual()` = 10,000, 30,000, 125,000, 163,840, 128, 1,000 (Task 8 added `requests`, and lowered `connections` from 512)
  - `pub struct Answer { status: u16, headers: Vec<(String, String)>, body: Vec<u8> }` and `Answer::json(status: u16, v: &Json) -> Answer`
  - `pub fn serve<H>(listener: TcpListener, limits: Limits, handler: Arc<H>) -> io::Result<()> where H: Fn(&Request, &[u8]) -> Answer + Send + Sync + 'static`
  - `base-serve <port> [head_ms body_ms idle_ms connections]`, on 127.0.0.1 only: `GET /v1/health` gives `{"ok":true}`, `POST /echo` gives the JSON it was sent, anything else 404 `{"error":"not_found"}`, a body that is not JSON 400 `{"error":"bad_request"}`: the host's own answers (`finish` in `src/host/server.ts`).

- [ ] **Step 1: Write the failing tests:**
  - `answers what the host's Express app answers`: status, body and `Content-Type` for health, an unknown path, a wrong method, a bad body and a body over the limit (413). `HEAD` has the length and no body.
  - `one byte a second: closed at head_ms, not later` (`head_ms` 1000). The deadline is for the whole head, so each read gets the time that is left.
  - `512 stalled clients: the 513th gets 503, and once they are gone a request is answered`.
  - `two requests in one write get two answers, in order`; `half a request, then the rest`.
  - `Expect: 100-continue gets its 100 before the body is sent`.
  - `a client that leaves in the middle of an answer ends nothing but its own connection`.
  - `behind Caddy`: the same calls through a local `reverse_proxy`, with HTTP/2 to Caddy and a body with no length.
- [ ] **Step 2: Run,** see them fail.
- [ ] **Step 3: Implement.** After any 400 for a length or a head, answer, then close: what follows cannot be trusted to start a request. An error from `accept` waits 100 ms and goes on.
- [ ] **Step 4: Run** the tests, then 200,000 random byte streams at the server. Expected: PASS, the same process id at the end.
- [ ] **Step 5: Commit.**

### Task 6: Files

**Files:**
- Create: `rattle/base/src/lines.rt`, `rattle/base/src/store.rt`, `rattle/base/specs/Lines.antt`, `rattle/base/proofs/Lines.antt`, `src/rattle-base/store.test.ts`
- Modify: `rattle/check/src/main.rt`, `rattle/build.sh`

**Interfaces:**
- Produces:
  - `pub fn split(text: &[u8]) -> (Vec<&[u8]>, bool)`: the whole lines, and whether the end is torn
  - `pub fn replace(path: &str, bytes: &[u8]) -> io::Result<()>`: writes `<path>.tmp-rt` with mode 0600, `sync_all`, `rename`, then `sync_all` on the folder
  - `pub fn load(path: &str) -> io::Result<Option<Json>>`: `None` only when the file is not there
  - `pub fn append(path: &str, record: &Json) -> io::Result<()>`: one `write` of the record and its line feed, mode 0600, then `sync_data`
  - `pub fn records(path: &str) -> io::Result<(Vec<Json>, usize)>`: what could be read, and how many lines could not. Ends a torn last line with a line feed first, as `GrantStore` does (`src/door/grants.ts:126`)
- Operations: `r` (replace), `l` (load), `a` (append), `d` (records), each on a path under the folder given as `base-check`'s only argument. A path outside it is refused.

- [ ] **Step 1: State the contract** `split_joined`: for lines with no line feed, splitting what they were joined into gives them back, and is not torn. With Task 1's `one_line`, any records appended are the records read.
- [ ] **Step 2: Write the failing tests:**
  - `a file LeaseStore wrote loads the same, and LeaseStore reads what Rattle replaced` (`src/host/store.ts`).
  - `GrantStore and Rattle take turns appending, with a torn line put in between: only the torn line is lost`.
  - `not there is None; no permission, a folder, and damaged JSON are errors`.
  - `killed 500 times while it replaces a file: every load gives the old value or the new one`.
  - `a full disk (a 64 KiB tmpfs): the error is reported and the old file is whole`; for `append`, `what was half written is ended as a torn line, and the next record is read`.
  - `modes are 0600`.
- [ ] **Step 3: Implement and prove.** Broken version to refuse: `split` that drops an empty line.
- [ ] **Step 4: Build, run, commit.**

TypeScript's stores do not sync to disk today, except referral payouts. Rattle's do. Measure what an append costs with and without it, for the report.

### Task 7: The client, outgoing TLS, and the signer

**Files:**
- Create: `rattle/base/src/http/client.rt`, `deploy/egress/Caddyfile`, `src/rattle-base/client.test.ts`
- Modify: `rattle/serve/src/main.rt`

**Interfaces:**
- Consumes: Task 3's `door_message`; Task 4; Task 5's `Answer`.
- Produces:
  - `pub enum To<'a> { Tcp(&'a str), Unix(&'a str) }`
  - `pub enum CallBad { Connect, NotSent, NoAnswer, Head, Body }`
  - `pub fn call(to: To, host: &str, method: &str, target: &str, headers: &[(&str, &str)], body: &[u8], ms: u64, limit: usize) -> Result<Answer, CallBad>`: one connection per call, `ms` for all of it, never a retry
  - `pub fn sign_with(socket: &str, message: &str, ms: u64) -> Result<String, CallBad>`: sends `{"message": ...}` and a line feed to a Unix socket, reads `{"signature": "0x" and 130 hex digits}` and a line feed; anything else is `Body`

`NotSent` and `NoAnswer` differ on purpose. After `NoAnswer` the other side may have acted, and code that moves money must treat the two differently (`NotSent` in `src/allow/chain.ts`). `NotSent` is given only when no byte of the request was written.

- [ ] **Step 1: Write the failing tests:**
  - `reads a fixed, a chunked and a closed-at-the-end answer`; `an answer over the limit is Body`; `a 204 and a HEAD have no body`.
  - `nobody listens: Connect. Read, then closed with no answer: NoAnswer. Silent past ms: NoAnswer, within ms + 200`.
  - `a request signed through a test signer passes verifyDoorRequest`: a throwaway key in the test, the text from `door_message`, checked by `src/door-auth.ts`.
  - `Docker's GET /version over its Unix socket reads as JSON` (skipped, by name, where there is no Docker).
  - `through deploy/egress/Caddyfile: a server with a certificate the machine does not trust gives 502, never its answer`.
- [ ] **Step 2: Run,** see them fail.
- [ ] **Step 3: Implement.** The Caddyfile has one site per address, bound to 127.0.0.1, each `reverse_proxy https://…` with the upstream's own `Host`. An address that holds a secret (the RPC) comes from the environment, never the file. No access log: paths can hold secrets.
- [ ] **Step 4: Run, commit.** Expected: PASS.

### Task 8: An hour under load, and the report

Drew dropped the 24-hour run on 2026-12-22. Step 3 is one hour under heavy load, and the report says that no 24-hour run was done.

**Files:**
- Create: `scripts/rattle-base-soak.ts`, `docs/rattle-stage-2-report.md`
- Modify: `docs/ops.md` (a short section: what `rattle/` is, how to build it), `docs/superpowers/specs/2026-12-21-built-on-rattle-design.md` ("nothing is known yet" on speed, "can't start a process")

- [ ] **Step 1: Write the soak script.** It drives `base-serve` on loopback with 50 clients: 90% valid calls, 10% hostile ones from Task 5, one saved file and one appended record a second. Each minute it writes calls, failures, p99, memory, threads and open files.
- [ ] **Step 2: Run it for one minute.** Expected: no wrong answer.
- [ ] **Step 3: Run it for one hour** under heavy load on the Rattle server with 2 CPUs and 1 GB. It passes when no answer was wrong, the process id never changed, and memory, threads and open files at the end are within 10% of the values after a 5-minute warm-up.
- [ ] **Step 4: Measure for the report:** `base-serve` against the host's Express app with the same calls; proof time and memory at 1, 2 and 4 times this code (the compiler's docs warn of a step limit on very large crates, and the door is about 10,000 lines); an append with and without its sync.
- [ ] **Step 5: Write the report** for Drew, one page: what works, what each contract says, what is only tested, what the compiler could not do, and what that means for stages 3 to 6.
- [ ] **Step 6: Run the full suite** as stage 1 did, and the `rattle/build.sh` log at the final commit. Commit.

---

## Handed to stage 3

Found while planning. None blocks this stage; each needs an answer in stage 3's design.

1. **The host cannot start programs.** Docker has its API over a socket, and Task 7's client reaches it. For `losetup`, `mkfs.ext4` and `truncate` the likely answer is a small root helper with a fixed list of actions, outside Rattle. That is a "not Rattle" row on the public list, and the finish line would have to allow it. Drew's call, when stage 3 is designed.
2. **The host must check the door's signature,** which needs Keccak-256 and secp256k1 public-key recovery. The design puts those in stage 6. Checking a signature handles no secret, so the suggestion is to bring only that half forward to the start of stage 3 and leave signing where it is.
3. **The door calls hosts at addresses it learns while running.** Caddy's fixed listeners cannot do that, and `src/door/safe-fetch.ts` also pins the address it checked. Stage 4 needs its own answer. Stage 3 does not: the host calls only fixed addresses.

Found in the reviews. The first is stage 3's first step, and the second comes before any lease route:

4. **`get` for JSON objects,** in `rattle/base/src/json.rt`: the last member with a key, as JavaScript has it. With it a test that asks for each key of random objects, many
   with a key twice or more, and compares with `JSON.parse`. `member` in `rattle/serve` gives the first, and is not one to copy.
5. **An early test of who is let in:** the same raw signed requests to `hostHttpApp` and to the Rattle host, and both accept or both refuse, or the difference is
   listed. Among them repeated headers, `Content-Encoding` and `charset`, empty bodies, a byte order mark, and repeated keys. `src/rattle-base/door.test.ts` has the cases that are known.
6. **The server's own 503 `capacity`.** The host already has answers of its own for being full. Whether this one needs another name, so that the door can tell the two apart, is to be decided.
7. **Caddy in CI,** or a run on the Rattle server as a required step, before anything uses `deploy/egress/Caddyfile`. CI skips its tests today.
8. **The queue of new connections is 128 long,** where Node's is 511 (rattle/README.md, "The server"). See whether what stands before the host can open more at one moment.
9. The comment on `IsLine` in `rattle/base/specs/Json.antt` says "no control character", and means no byte under 32: 127 passes. To be corrected with the next change there.

## Not in this plan

HTTP/2, WebSockets, compression, streamed bodies, server-sent events, CORS and static files (stage 4, if the door still needs them), and any use of these blocks by a live service.
