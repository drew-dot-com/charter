# A Rattle crate with a contract

The smallest useful [Rattle](https://github.com/anthropics/rattle) crate for a Charter Rattle job. `two` promises to
return 2, and Rattle checks that it does. Rattle is a research preview.

```
src/main.rt         the program: a contract, and a main that uses it
proofs/Lib.antt     the default tactic, which closes the contract's goal
```

These are the two files that [`deploy/rattle/check.sh`](../../deploy/rattle/check.sh) sends to a host to see that it can
prove, so they are known to prove there. Run them on a host whose offer says `rattle prove`, if one is on sale:

```sh
charter offers
CHARTER_KEY_FILE=~/.charter/payer.key charter rent --rattle examples/rattle-two --max-intervals 1
```

With no such host, or one over your `CHARTER_MAX_TICK`, the command says so and pays nothing. To see a refused proof,
change the contract to `result ≡ 3`: Rattle reports the goal it could not close, and the lease still ends as `done`.

Starting your own crate from this one:

- The crate is always called `job`, so proofs import `Rattle.job.specs`, `Rattle.job.crate.needs` and so on.
- Keep the line in `proofs/Lib.antt`: a crate with a contract needs a default tactic.
- Only `core` and `std` are available, with no network, no foreign code and no axioms. `#[test]` functions are not proved
  or run.
- At most 64 files and 64 KiB: code under `src/`, with one root, and `.antt` files under `specs/`, `proofs/` or `lemmas/`.
  Other files, like this one, are not sent.
