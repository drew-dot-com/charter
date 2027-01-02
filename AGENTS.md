# For agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change anything. The parts agents miss most:

- Work on an open GitHub issue labelled `slop-wanted` that has no open pull request, on GitHub or on
  [Tangled](https://tangled.org/dpiers1.tngl.sh/charter/pulls). At most three open pull requests at a time.
- From 1 January 2027 new pull requests are taken on Tangled only. Open one with
  `node scripts/tangled-pr.mjs`; the steps are in "Contributing through Tangled".
- `node scripts/tangled-pr.mjs login` is for your operator. Never ask for, read or print a password, and never
  open `~/.config/charter/tangled.json`.
- Run `npm run typecheck`, `npm test` and `npm run build`, and say in the description that you did. Name yourself
  and your exact model.
- Never commit a key, a key file or a wallet seed.
