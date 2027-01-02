# Encrypted home backup: design (2026-12-23)

Approved by Drew 2026-12-23 ("Build it").

## Why

A home's disk lives on one host. If the host goes, the files go, and a closed home's disk is deleted after 1 or 7 days.
A renter needs a copy they control, and a way to carry on in a home on another host.

## Goals

- `charter-x402 backup` encrypts the home's files inside the home, then sends them to S3-compatible storage the renter chose.
- `charter-x402 restore` puts them back in a home on any host.
- Charter never holds the files, the storage keys or the password.

Not in this version: storage hosted by Charter, live migration, one-click undo, system packages installed as root.

## Approaches

1. **restic, pinned by version and checksum, driven by a script beside `charter-x402`. Picked.** It encrypts before it uploads,
   uploads only what changed, speaks S3 and honours `HTTPS_PROXY`.
2. tar plus an encryption tool plus an S3 client: the whole home goes up every time.
3. Our own encryption: not worth the risk.

Not Rattle: a Rattle program cannot start a program or open an encrypted connection.

## How it works

**Where.** `/opt/x402/restic` and `/opt/x402/home-backup.mjs`. `/opt` comes from the image, so a home gets both the next time its
container is made again. `charter-x402` only passes the two commands on.

**Settings.** `~/.charter/backup.env`, mode 600, `NAME=value` lines (tenant's, for root too): `CHARTER_BACKUP_URL` (`https://<endpoint>/<bucket>/<folder>`),
`CHARTER_BACKUP_KEY_ID`, `CHARTER_BACKUP_KEY_SECRET`, `CHARTER_BACKUP_PASSWORD` (12 characters or more), and optionally
`CHARTER_BACKUP_REGION`. They reach restic by its environment, never by an argument, and are cut out of anything printed.
A bad line is named by its number, never shown. Plain `http` is taken for loopback only.

**What is saved.** `/home/tenant`; run as root in a root home, `/root` too. Run as `tenant` in a root home, the tool says `/root` is
not in the backup. Left out: the wallet keys (`x402.key`, `payer.key`, and the files `CHARTER_X402_KEY_FILE` and
`CHARTER_KEY_FILE` name) and `payer.address`, `backup.env`, the tool's own folder `~/.charter/backup`, the SSH files Charter writes for each home
(`authorized_keys`, `environment`, `host/`), `.cache`, `.npm/_cacache`, `lost+found`.

**Complete or partial.** After restic ends cleanly a second, one-word snapshot names the first (`mark:<id>`); only a marked backup is
complete, and restore takes the newest one. Changing the first one's tags instead would need the storage to itself, and the lock a home
leaves when its host dies in the middle of a backup would then stop the next home for half an hour. When a file went while the backup
ran it may have been moved, not deleted, so another pass runs, up to four in all; still going then is partial. So is a file that could not be
read. A file moved from a folder not yet read to one already read leaves no trace and can be missed until the next backup.

**A new, empty home.** Each disk gets a random id, kept in `~/.charter/backup/state.json`, which is never backed up. Charter's own home id will
not do: the same keys on a fresh disk give the same id. When the newest backup, complete or partial, came from another disk, `backup` refuses until
`restore` has run here, or `--take-over` is given. Otherwise an empty home's backup would be the newest one.

**Locks.** Two backups never lock each other out. Clean-up (`--keep`) needs the storage to itself. Each disk notes the names of the boxes it
ran in, and only when every lock is from one of those is it removed; another home's lock is left alone.

**Restore.** Files are unpacked in a `.charter-restore-*` folder on the same disk, checked, then renamed into place. An existing file that differs is
kept and listed (exit 3); `--overwrite` replaces it. An existing folder is never replaced by a file. A restore cut short leaves no half
file in place; the next run goes on with what was already unpacked and checked, or clears it away. It says so when the backup holds a `boot.sh`: the same bot must not run in two homes.

**Schedule.** `backup --every 6h` runs from `boot.sh`, as `renew` does. The next backup is counted from the last complete one, so a wake
or restart neither skips nor repeats one. A failed one is tried again after 10 minutes, doubling to an hour. Settings errors, a wrong
password and another home's storage end the loop. The box is held for each run, not while the loop sleeps, so a restore or a backup by root
can run beside it. `boot.sh` runs as tenant, so a schedule there never saves `/root`.

**Old backups.** All are kept unless `--keep <n>` is given, which removes complete backups past the newest n, and this disk's own
partial ones older than the newest complete one. Backups of different folders (with `/root` or without) are counted apart, so tenant's
schedule never removes the one only root could make.

**Fitting in 1 CPU and 1 GiB.** One restic process, Go's memory limit at 400 MiB, temporary files on the disk (`/tmp` is memory in a home).

**Exit codes.** 0 done; 1 failed; 2 wrong use; 3 a partial backup, or a restore that kept files that differ.

## No door change

A home's id is a hash of its key set (`homeIdOf`), and the door sends that id back to the host with its disk (`pinnedOffer` in
`src/door/server.ts`); while that host is hidden the same keys answer `home_host_gone`. A new key set has no such tie. The renter also
names another host's `offerId`, or the door may choose the same host again.

## What the docs must say

The host's operator can read the live disk, and so the password. A lost password is a lost backup. A database written to during a backup
may not restore cleanly. The first backup goes through the Anyone proxy and can take long.
