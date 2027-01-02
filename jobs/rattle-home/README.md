# Rattle in this home

[Rattle](https://github.com/anthropics/rattle) is Anthropic's research preview of a Rust dialect whose programs come with
proofs. Its authors do not maintain it, and say not to deploy it or to verify untrusted code with it. Charter is not
connected to Anthropic. What `rattle-crate` prints is what Rattle reported, not Charter's word about your program.

```sh
rattle-crate new hello          # src/main.rt and proofs/Lib.antt
rattle-crate prove hello        # exit 0 only when every proof checked
hello/target/program
```

Change `result ≡ 2` to `result ≡ 3` in `hello/src/main.rt` and prove it again: it fails, and no program is kept.

- A crate is `src/main.rt` (or `src/main.rs`) and any other files under `src/`, with `specs/`, `proofs/` and `lemmas/`
  for AnTT files.
- The crate is always called `job`, whatever its folder is called, so a proof imports `Rattle.job.specs` and the like.
  A crate that proves here proves the same way as a Charter Rattle job.
- It can use `core` and `std`, and no other crates, axioms or foreign code. `#[test]` functions are not proved or run.
- `rattle-crate build` skips the proofs. Rattle promises nothing about a program built that way.
- The tool needs no network. It uses every CPU of the home; `CHARTER_RATTLE_THREADS=4` makes it use fewer.

The toolchain is in `/opt/rattle`: read-only, and none of it counts against your disk. Rattle's guide is
`/opt/rattle/root/docs/GUIDE.md`. Its licence (Apache-2.0) and notices are `/opt/rattle/root/LICENSE` and `NOTICE`, and
those of the projects it builds on are under `/opt/rattle/root/licences`.
