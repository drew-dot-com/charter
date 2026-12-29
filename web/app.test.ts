import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// app.ts runs against the live DOM, so its wiring is checked as source here, as allow-copy.test.ts
// checks allow.ts.
const src = readFileSync(new URL('./app.ts', import.meta.url), 'utf8');

test('the rent form cannot be cancelled while its lease is opening', () => {
  // Cancel only removes the form and re-enables Rent; it does not stop the wallet prompt or the
  // POST /v1/leases that follow Start. Left enabled, a cancelled rent still opens its lease and
  // navigates to it, and Rent is free for a second form while the first is still opening.
  assert.match(src, /start\.disabled = true;\n(?:\s*\/\/[^\n]*\n)*\s*cancel\.disabled = true;/);
  assert.match(src, /start\.disabled = false;\s*\n\s*cancel\.disabled = false;/);
});
