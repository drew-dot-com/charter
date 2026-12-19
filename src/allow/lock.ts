// The loop lock lives in ../loop-lock.ts, shared with the fund loop; this re-export keeps the biller's
// imports (and its tests) where they were.
export * from '../loop-lock.js';
