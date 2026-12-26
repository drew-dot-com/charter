/**
 * The plugin against the fake door, through the real charter-mcp (`mcp/` next door): what reaches
 * the door, what is signed, and what is refused before anything is. No network beyond 127.0.0.1,
 * no payment: the fake door verifies nothing and settles nothing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extendHomeAction, readOffersAction, rentHomeAction, usdcToMicro, microToUsdc } from '../dist/index.js';
import { LEASE_ID, OFFER_ID, PAY_TO, offer, startFakeDoor } from './fake-door.mjs';
import { charterMcpCommand, fakeRuntime, KEY, pluginDir, repoRoot, run, settingsFor } from './harness.mjs';

const command = charterMcpCommand();
const skip = command ? false : `charter-mcp is not built: ${repoRoot}/mcp/dist/main.js (npm run build in mcp/)`;

before(() => assert.ok(command, skip));

async function started(t, door, caps, cmd = command) {
  const settings = settingsFor(door, caps, cmd);
  const runtime = fakeRuntime(settings);
  const service = await runtime.startService();
  t.after(async () => {
    await service.stop();
    await door.close();
  });
  return { runtime, service, settings };
}

test('read offers is free: the door sees one GET /v1/offers and no POST', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, {});
  const r = await run(readOffersAction, runtime);
  assert.equal(r.success, true, r.error);
  assert.match(r.text, new RegExp(`${OFFER_ID}: 0\\.012 USDC per 3600 s`));
  assert.match(r.text, /at most 0\.02 USDC per paid action and 0\.5 USDC a day \(UTC\); spent today: 0 USDC/);
  assert.equal(r.data.offers.length, 1);
  assert.deepEqual(door.calls.map((c) => `${c.method} ${c.path}`), ['GET /v1/offers']);
  assert.ok(door.calls.every((c) => !c.paid));
});

test('rent pays one interval inside the cap: a signed payment to the door\'s payee, the lease id and the transaction', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, {});
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, true, r.error);
  assert.equal(r.data.leaseId, LEASE_ID);
  assert.match(r.data.tx, /^0x[0-9a-f]{64}$/);
  assert.equal(r.data.paidUsdc, '0.012');
  assert.equal(r.data.offerId, OFFER_ID);
  assert.match(r.text, new RegExp(`lease ${LEASE_ID}, 0\\.012 USDC on Base \\(transaction ${r.data.tx}\\)`));
  assert.match(r.text, /SSH: Plain SSH: ssh -p 22000 tenant@home\.example\.net \(plain SSH to a public address; the host's operator can read the disk\)\./);
  assert.equal(door.paidIntervals, 1);

  // The x402 flow: one POST answered 402 (the price), then the same POST with a signed payment.
  assert.deepEqual(
    door.posts().map((c) => `${c.path} paid=${c.paid}`),
    ['/v1/rent paid=false', '/v1/rent paid=true'],
  );
  const paid = door.signedPayments();
  assert.equal(paid.length, 1);
  assert.equal(paid[0].payment.to.toLowerCase(), PAY_TO, 'paid to the payee the door names (checksummed by the signer)');
  assert.equal(paid[0].payment.micro, '12000');
  assert.match(paid[0].payment.signature, /^0x[0-9a-f]{130}$/);
  assert.match(paid[0].payment.from, /^0x[0-9a-fA-F]{40}$/);
  assert.deepEqual(Object.keys(paid[0].body).sort(), ['home', 'offerId'], 'charter-mcp rents a home: the key set and the offer');
  assert.deepEqual(paid[0].body.home.sshKeys, [KEY]);
});

test('extend pays one more hour on the same lease, at the lease\'s price', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, {});
  const rent = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(rent.success, true, rent.error);
  const before = door.paidIntervals;
  const r = await run(extendHomeAction, runtime, { leaseId: LEASE_ID });
  assert.equal(r.success, true, r.error);
  assert.equal(r.data.hoursPaid, 1);
  assert.equal(r.data.paidUsdc, '0.012');
  assert.equal(r.data.txs.length, 1);
  assert.match(r.data.txs[0], /^0x[0-9a-f]{64}$/);
  assert.match(r.text, new RegExp(`Paid one more hour on lease ${LEASE_ID}: 0\\.012 USDC on Base \\(transaction ${r.data.txs[0]}\\)`));
  assert.equal(door.paidIntervals, before + 1);
  assert.deepEqual(
    door.signedPayments().map((c) => c.path),
    ['/v1/rent', `/v1/leases/${LEASE_ID}/ticks`],
  );
  assert.equal(door.signedPayments()[1].payment.micro, '12000');
  assert.equal(door.signedPayments()[1].body.index, 1, 'the second interval of the lease');
});

test('a per-action cap under the price refuses before any request that could pay', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, { perAction: '0.011' });
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, false);
  assert.match(r.error, /one interval costs 0\.012 USDC, over this agent's cap of 0\.011 USDC per paid action \(CHARTER_MAX_USDC_PER_ACTION\)\. Nothing was paid\./);
  assert.deepEqual(door.calls.map((c) => `${c.method} ${c.path}`), ['GET /v1/offers']);
  assert.equal(door.posts().length, 0);
  assert.equal(door.paidIntervals, 0);
});

test('the day cap refuses the second paid action once the first has filled it', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, { perDay: '0.015' });
  const rent = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(rent.success, true, rent.error);
  const r = await run(extendHomeAction, runtime, { leaseId: LEASE_ID });
  assert.equal(r.success, false);
  assert.match(r.error, /the day's cap: 0\.012 of 0\.015 USDC spent today \(UTC\) and one interval costs at least 0\.012\. The operator raises it with CHARTER_MAX_USDC_PER_DAY\. Nothing was paid\./);
  assert.equal(door.paidIntervals, 1);
  assert.equal(door.posts().length, 2, 'no POST for the extend reached the door');
  // The same ledger, read back (free), shows the spend.
  const offers = await run(readOffersAction, runtime);
  assert.match(offers.text, /spent today: 0\.012 USDC/);
});

test('a cap of 0 keeps the paid actions off', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, { perAction: '0' });
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, false);
  assert.match(r.error, /CHARTER_MAX_USDC_PER_ACTION is 0, so this agent pays nothing/);
  assert.equal(door.calls.length, 0);
});

test('a cap that is not a plain USDC amount refuses (fails closed)', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, { perDay: 'five' });
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, false);
  assert.match(r.error, /CHARTER_MAX_USDC_PER_DAY must be a plain USDC amount such as 0\.02, or 0 to turn the paid actions off; it is "five"\. Nothing was paid\./);
  assert.equal(door.calls.length, 0);
});

test('a private key pasted as an SSH key is refused unread', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, {});
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: ['-----BEGIN OPENSSH PRIVATE KEY-----'] });
  assert.equal(r.success, false);
  assert.match(r.error, /that is a private key\. Pass the PUBLIC key lines only/);
  assert.equal(door.calls.length, 0);
});

test('a bad lease id is refused before anything is read', { skip }, async (t) => {
  const door = await startFakeDoor();
  const { runtime } = await started(t, door, {});
  const r = await run(extendHomeAction, runtime, { leaseId: 'not-a-lease' });
  assert.equal(r.success, false);
  assert.match(r.error, /leaseId is the 32 lowercase hex characters a rent returned; nothing was sent or paid/);
  assert.equal(door.calls.length, 0);
});

test('a charter-mcp that was not started with the agent\'s caps keeps the paid actions off', { skip }, async (t) => {
  // A wrapper that overrides the cap the service passes, as an operator's own CHARTER_MCP_COMMAND could.
  const door = await startFakeDoor();
  const dir = settingsFor(door, {}, command).dir;
  const wrapper = join(dir, 'other-caps.mjs');
  writeFileSync(wrapper, `process.env.CHARTER_MAX_USDC_PER_HOUR = '9';\nawait import(${JSON.stringify(join(repoRoot, 'mcp', 'dist', 'main.js'))});\n`);
  const { runtime } = await started(t, door, {}, ['node', wrapper]);
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, false);
  assert.match(r.error, /charter-mcp reports caps of 9 USDC per hour and 0\.5 per day, not this agent's 0\.02 and 0\.5: it was not started with the agent's settings, so the paid actions stay off\. Nothing was paid\./);
  assert.deepEqual(door.calls.map((c) => `${c.method} ${c.path}`), ['GET /v1/offers']);
});

test('a payment the door turns down is reported, and nothing more is paid', { skip }, async (t) => {
  const door = await startFakeDoor({ refusePayments: true });
  const { runtime } = await started(t, door, {});
  const r = await run(rentHomeAction, runtime, { sshPublicKeys: [KEY] });
  assert.equal(r.success, false);
  assert.match(r.error, /the rent was refused: the wallet's payment was turned down \(invalid signature\)/);
  assert.equal(door.signedPayments().length, 1, 'one payment was signed and turned down');
  assert.equal(door.paidIntervals, 0);
  // A refused payment never settles, and charter-mcp does not count it against the day.
  const offers = await run(readOffersAction, runtime);
  assert.match(offers.text, /spent today: 0 USDC/);
});

test('a lease that is over cannot be extended: charter-mcp refuses and nothing is paid', { skip }, async (t) => {
  const door = await startFakeDoor({ leaseState: 'closed' });
  const { runtime } = await started(t, door, {});
  const r = await run(extendHomeAction, runtime, { leaseId: LEASE_ID });
  assert.equal(r.success, false);
  assert.match(r.error, /the lease is over \(the paid time ran out\); nothing to extend and nothing was paid/);
  assert.equal(door.posts().length, 0);
});

test('amounts: micro-USDC and USDC are the same money both ways', () => {
  assert.equal(usdcToMicro('0.012'), 12000n);
  assert.equal(microToUsdc(12000n), '0.012');
  assert.equal(microToUsdc(20000n), '0.02');
  assert.equal(microToUsdc(0n), '0');
  assert.throws(() => usdcToMicro('-1'), /not a USDC amount/);
  assert.throws(() => usdcToMicro('1e2'), /not a USDC amount/);
  assert.equal(offer().tickPrice, '12000');
});

test('without the service the actions say so; a stopped service starts a fresh charter-mcp when asked again', { skip }, async (t) => {
  const r = await run(readOffersAction, fakeRuntime({}));
  assert.equal(r.success, false);
  assert.match(r.error, /the Charter service is not running for this agent \(the charter plugin did not start\); nothing was sent or paid\./);

  const door = await startFakeDoor();
  const { service } = await started(t, door, {});
  const first = await service.call('charter_offers');
  assert.equal(first.ok, true);
  await service.stop();
  const second = await service.call('charter_offers');
  assert.equal(second.ok, true);
  assert.deepEqual(door.calls.map((c) => `${c.method} ${c.path}`), ['GET /v1/offers', 'GET /v1/offers']);
});
