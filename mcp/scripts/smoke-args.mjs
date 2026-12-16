// Argument parsing for smoke.mjs, kept apart so it can be tested without a live door.
// The only flag is --free: anything else (a mistyped --fre, a stray word) is refused,
// because falling through would run the paid call the operator meant to skip.
export function smokeFreeOnly(args) {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--free') return true;
  throw new Error('usage: node scripts/smoke.mjs [--free]');
}
