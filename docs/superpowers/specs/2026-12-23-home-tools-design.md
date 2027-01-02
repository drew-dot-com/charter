# Home tools: use a rented home with no shell of your own

Date: 2026-12-23. Status: design approved by Drew ("Build it"). Not released.

## Why

An agent can rent a home through charter-mcp but needs its own SSH client to use it. One with tools and no shell can pay
for a home and do nothing with it.

## Goals

- `charter_home_exec`, `charter_home_put` and `charter_home_get`, with `exec`, `put` and `get` in `charter-mcp` and `charter`.
- Renting with no SSH key of one's own.

## Non-goals

- Any change to the door, the hosts or the home image. The remote MCP address (`charterhome.dev/mcp`). Signed web calls.
- Homes reachable only at an onion address: refused, with the reason.

## Approaches

| Way | Verdict |
|---|---|
| The machine's own `ssh`, files over stdin | Chosen. No new code handles a private key; `publish` already works so |
| A JavaScript SSH library | A dependency that reads private keys |
| `scp` or `sftp` | Remote names are parsed again on the far side, and differently by version |

## Decided by Drew

1. `charter_rent_home` with no keys makes one at `~/.charter/home_ed25519`, says where it is and that losing it loses the home.
2. A command waits 40 s by default, 240 s at most. `background: true` starts a job and returns an id to check later.
3. A changed host key always stops the call. On the same lease no tool goes past it. On a new lease the agent may repeat
   the exact new fingerprint to accept it.

## How it holds

- **Options.** `ssh -F none` with every option named, so no setting in a user's or system's SSH config (agent forwarding,
  proxies, environment) applies. The address is one that passed the lease view's own checks. `--` ends the options.
- **Words.** The remote side is a constant script. Commands, paths and sizes are single-quoted arguments to it, so only the
  command itself is ever read as shell.
- **Host key.** `~/.charter/known_homes` holds one line a lease (the first one stands) and one an address (the last one
  stands). A lease's key lives on the home's disk and never changes while the lease runs, sleep included. A new lease at a
  known address is held to that address's key: the same key is the same disk; another is a deleted disk, a reused port, or
  someone in between, and the tool cannot tell which. A moved home has a new address: the result says `first-contact`.
  Only ed25519 is asked for, the one kind a home has, and a server may not add keys (`UpdateHostKeys=no`).
- **End of a command.** The script marks its start, a time-out and the exit code on stderr, and where the output begins and
  ends on stdout, with a random word per call. So what a login prints of itself is left out, nothing late is lost, and
  a command's own 255 is not taken for a lost connection, and a connection lost midway is reported as "may have run".
- **Time limit** is kept in the home (the command's process group is killed) and here (ssh is stopped).
- **Local files.** Nothing under `~/.ssh` or the charter folder, nor the wallet key or a named SSH key, is sent or written,
  whatever link leads there. An agent's calls are held further: the user's home folder, the server's folder or a temporary
  one, nothing hidden, no `~/Library`. So a tricked agent cannot send `.aws` or write `.zshenv`. A download never replaces a
  local file unless asked.
- **Keys offered.** All in one connection, since an sshd shuts an address out after a few failed logins. For `root` only
  Charter's key or a named one: a host could lead the address to the user's own server, where their usual key is root.
- **Reads.** The door counts reads of a lease, so the MCP server reuses a home's address for a minute.

## Accepted

- First contact is trust on first use, as with ssh: the lease carries no fingerprint. Hosts would have to publish one.
- The host's operator can read everything sent; each tool says so.
- A home that sleeps or restarts ends its background jobs; the check says the job stopped.
