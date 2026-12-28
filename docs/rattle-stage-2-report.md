# Stage 2 of Built on Rattle: what we have, and what stage 3 needs

For Drew, 2026-12-22. Nothing here is live. No Charter service uses this code yet, and it holds no key and moves no money.

**In short.** The building blocks work. The web server was faster than the host's, and gave no wrong answer in an hour under heavy load.
That first hour still failed its test: memory grew by 24%, and we had allowed 10%. We found the cause, changed the code and ran the hour again.
The second hour passed. Stage 3 needs two decisions from you.

## What works

Rattle code that reads and writes JSON, answers and makes web requests, and saves files.

| Measured on the Rattle server | Result |
|---|---|
| The first hour, 50 clients without a pause, one call in ten hostile, 2 CPUs and 1 GiB of memory | 89.6 million calls, 0 wrong. For one call in twenty, hostile ones with no single right answer, we could check little or nothing. Same process throughout. All 3,600 records and the saved file were right |
| Memory in that hour | **Failed:** 118 MiB after the warm-up, 146 MiB at the end (1 MiB is about a million bytes). Threads and open files stayed level |
| The second hour, the same load after the change | 87.8 million calls, 0 wrong, checked as in the first. The test has since been made stricter, and that version has run for one minute only. Same process throughout. All 3,600 records and the saved file were right |
| Memory in the second hour | **Passed:** 62 MiB after the warm-up, 60 MiB at the end. Threads and open files stayed level |
| Small requests, 50 at a time, against the host's current set-up (Express) | About 9 times as many a second: 105,000 against 11,600, and 82,000 against 8,800 with 1 KB |
| Requests of 100 KB, 50 at a time | About twice as many: 4,400 against 2,200 |
| One at a time | 2.6 and 3.2 times as many small ones, and about the same for 100 KB |
| Adding a record and waiting until the disk has it | 0.4 ms, against 0.05 ms without waiting. Node, which our stores use today and which does not wait, takes about 0.01 ms |
| Checking the proofs of this code, then 2 and 4 times as much | 18, 25 and 39 seconds, and 1.5, 1.8 and 2.4 GiB of memory (a GiB is 1,024 MiB) |

**No 24-hour run was done,** as you decided. A fault that needs many hours to show would not have been seen.

**The memory.** Each connection keeps room for the largest requests it has had until it closes. In the first hour the 50 that carry
the normal calls never closed. Now each closes after 1,000 requests, and the caller opens another. With ten times as many large requests, memory
then stayed at about 100 MiB for 20 minutes, where it had grown from 111 to 152 MiB before. We also cut the connections allowed at once from 512
to 128: with the heaviest requests we tried, 256 took 828 MiB, and 128 took 450 MiB. A service that keeps more for each request will need a lower limit still.

**The speed** was measured before that change. It compares two test routes on one machine. Rattle used both CPUs and Express little more than one. Neither checked a signature,
and it was not the door's real traffic.

## What Rattle proved

- **JSON:** what we write, we read back as the same value, for any proper value with at most 64 lists inside one another.
- **Web messages:** a message we write has exactly the lines we gave it and says its length once. We accept a length only when it is said
  in one clear way and is within the limit, and a body that comes in pieces never grows past it. That the server then takes exactly that many
  bytes is tested, not proved.
- **Records:** splitting a file into lines loses nothing, and records we wrote are read back in order. This is about bytes in memory, not on a disk.
- **No crash** from a mistake such as reading past the end of a list. Running out of memory can still end a program.

## What is only tested

That answers are the right ones, that time limits hold, what files look like after a kill, that a call is never sent twice, SHA-256, and
the way out through Caddy. No proof covers speed, memory, or that a call ends. Nobody has tested a power cut.

The Rattle server runs all 91 tests. GitHub should run 84, the one that needs Docker among them, and skip 7: six need Caddy, and one a tiny disk.
We counted that in a copy of its set-up, as this branch has not been there. A Mac runs 1, since the programs run on Linux only.

## What the compiler could not do

- It can't start another program, and it has no encryption for web traffic, so Caddy does that.
- It can't state what is on a disk or a network, so that part can only be tested.
- It hit no size limit, even at 8 times this code (23,000 lines, 73 seconds, 3.5 GiB). The door is about 10,000 lines. These were copies, so
  larger functions could still meet one.

## What it means for the next stages

**Two decisions for you, before stage 3 (the host). Neither is made yet.**

1. **A small helper outside Rattle.** The host runs Linux's disk tools to make homes, and Rattle can't. A helper with a short fixed list of
   actions could. It would be listed as "not Rattle", and the finish line would have to allow it.
2. **Checking the door's signature early.** The host has to, and the design leaves signatures to stage 6. Checking one needs no secret key, so we
   suggest bringing only that part forward.

**For whoever builds stage 3:**

- Today's host treats a request that is not JSON as having an empty body when it checks the signature (`requireDoor`, `src/door-auth.ts`). Rattle must
  do the same or refuse it. A body that is not UTF-8 has to be refused.
- Today's host refuses a request that has a signature header twice, and our server passes both on. Rattle must refuse any request that repeats a header
  it relies on.
- Today's host unpacks a compressed body before it checks the signature, and reads three more kinds of body that ours does not (`rattle/README.md` lists
  them). Rattle must refuse any `Content-Encoding`.
- When a name comes twice in JSON, today's host takes the last. Our JSON code keeps both, so stage 3 starts with a function that takes the last.
- If adding a record fails while waiting for the disk, the record may be there or not. Add it again under the same id, or stop.
- A blockchain provider (RPC) whose key comes after a `?` in its address can't be used through the way out as it is.

**Stage 4 (the door)** calls hosts at addresses it learns while running. The fixed Caddy set-up can't do that, so it needs its own answer.
**Stage 5 (the other services)** can start from these blocks. **Stage 6 (signing)** still has all of its own code to write.
