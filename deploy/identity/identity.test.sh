#!/bin/bash
# A check of register.mjs and set-uri.mjs argument handling: a mistyped flag
# (--dryrun for --dry-run) or an extra argument is refused with usage, before
# the key file is read, so it can never turn a dry run into a sent transaction.
# Needs node and the repo's node_modules (viem), beside the scripts:
#   bash deploy/identity/identity.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
NODE="${NODE:-node}"
fails=0
refused() { # refused <label> <script> [args...]: exit 2, usage on stderr, key never read
  local label="$1" script="$2" out rc
  shift 2
  out="$("$NODE" "$here/$script" "$@" 2>&1)"; rc=$?
  if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q '^usage:'; then
    echo "  pass: $label"
  else
    echo "  FAIL: $label (exit $rc: $out)"; fails=$((fails + 1))
  fi
}
# The key file does not exist: reaching for it would fail with ENOENT, not usage.
refused "register refuses --dryrun" register.mjs /nonexistent.key https://example.com/agent.json --dryrun
refused "register refuses an extra argument" register.mjs /nonexistent.key https://example.com/agent.json extra --dry-run
refused "set-uri refuses --dryrun" set-uri.mjs /nonexistent.key 1 https://example.com/agent.json --dryrun
refused "set-uri refuses an extra argument" set-uri.mjs /nonexistent.key 1 https://example.com/agent.json extra --dry-run
[ "$fails" = 0 ] && echo "identity.test.sh: all pass" || echo "identity.test.sh: $fails failed"
exit "$fails"
