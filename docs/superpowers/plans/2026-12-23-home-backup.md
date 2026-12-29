# Home backup: plan

**Spec:** `docs/superpowers/specs/2026-12-23-home-backup-design.md`. Built test first, in one session.

**Global constraints:** restic 0.20.0 (sha256 amd64 `0ccd9fa7...2107f7`, arm64 `1188dade...8944ef`); no new npm dependency; no em
dashes; secrets never in output, logs or arguments; works on 1 CPU and 1 GiB.

## Files

- Create `jobs/home/home-backup.mjs`: settings, backup, loop, restore, merge.
- Create `jobs/home/home-backup.test.mjs`: the rules, with a stand-in for restic.
- Create `jobs/home/s3-stand-in.mjs`: a small S3 server and CONNECT proxy, for tests only.
- Create `jobs/home/home-backup-restic.test.mjs`: the real restic (`RESTIC_BIN`) against that server.
- Create `jobs/home/home-backup-box.test.mjs`: two home containers behind the proxy (`CHARTER_IMAGE_TESTS=1`).
- Modify `jobs/home/x402-rent.mjs`: pass `backup` and `restore` on, and the usage line.
- Modify `jobs/home/Dockerfile`: restic and the script in `/opt/x402`.
- Modify `docs/ops.md`, `web/llms.txt`, `web/agents.html`, `README.md`, the plugin skill.

## Interfaces (`home-backup.mjs`)

- `parseSettings(text) -> { url, secrets, env }`; `loadSettings(file)`; `hideSecrets(text, secrets) -> string`
- `parseEvery('6h') -> ms`; `excludesFor(folders, env) -> string[]`
- `runRestic(args, { bin, env, secrets, signalled }) -> { code, messages }`
- `backupOnce(opts, deps) -> { code, stop? }`; `backupLoop(opts, deps)`; `restoreHome(opts, deps) -> code`
- `mergeInto(from, to, { overwrite }) -> { moved, same, kept, replaced }`

## Tasks

- [x] 1. Settings, hiding secrets, excludes. Tests: bad line named by number only; http refused off loopback; loose file mode refused.
- [x] 2. `mergeInto`. Tests: differing file kept, `--overwrite`, symlinked folder not followed, read-only folder moved, rerun is a no-op.
- [x] 3. `backupOnce`, `backupLoop`. Tests: a partial one is never complete; a file deleted meanwhile is no fault; other disk refused; loop timing.
- [x] 4. `restoreHome`. Tests: newest complete is chosen over a newer partial; wrong password; no room on the disk.
- [x] 5. Real restic: unchanged data is not sent again; stored bytes hold no plain text or names; killed backup keeps the last good one.
- [x] 6. Dispatch, Dockerfile, two-container test through a proxy at 1 CPU and 1 GiB, then the same under gVisor on the Rattle host.
- [x] 7. Docs, full suite, typecheck, review, commit.

## Review focus

- A file deleted while the backup runs: still a complete backup.
- A home reopened with the same keys on a fresh disk: must not push out the old backups.
- A second backup started while one runs: refused, and says so.
- Read-only folders (Go's module cache) and links out of the home: restored as they were, not followed.
- A storage address or key typed wrong: says which, shows no secret.
