import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_TICK_GRACE_MS, GRACE_MS, LeaseError, due, leaseTickPrice, newLease, onBootFailed, onBooted, onContainerRunning, onHomeRestarted, onJobExit, onTick, isHome, tickLeadMs } from './lease.js';
import { readFileSync } from 'node:fs';
import { homeIdOf, homeJob, normalizeSshKeys } from './jobs.js';
import type { Offer, JobSpec } from './types.js';

const t0 = 1_000_000;
const intervalMs = 30_000;

const offer: Offer = {
  id: 'offer-1',
  hostId: 'a'.repeat(64),
  url: 'https://host.example',
  payTo: `0x${'3'.repeat(40)}`,
  cpu: 1,
  memoryMiB: 1024,
  intervalSeconds: 30,
  firstTickGraceSeconds: 90,
  tickPrice: 5000n,
  openPrice: 1000n,
  statusPrice: 100n,
  images: ['alpine:3'],
  hiddenHost: true,
  hiddenEgress: false,
  expiresAt: t0 + 30 * 60_000,
};

const job: JobSpec = { image: 'alpine:3', args: { cmd: 'echo hi' } };

function awaiting() {
  return onBooted(newLease('lease-1', offer, job, t0), t0 + 5000);
}

function running() {
  return onTick(awaiting(), 0, t0 + 6000, intervalMs).lease;
}

test('GRACE_MS is 10 seconds and FIRST_TICK_GRACE_MS is 90 seconds', () => {
  assert.equal(GRACE_MS, 10_000);
  assert.equal(FIRST_TICK_GRACE_MS, 90_000);
});

test('newLease starts booting with no paid intervals', () => {
  const l = newLease('lease-1', offer, job, t0);
  assert.equal(l.id, 'lease-1');
  assert.equal(l.offerId, 'offer-1');
  assert.deepEqual(l.job, job);
  assert.equal(l.state, 'booting');
  assert.equal(l.createdAt, t0);
  assert.equal(l.paidIntervals, 0);
  assert.equal(l.tickPrice, offer.tickPrice.toString());
});

test('leaseTickPrice keeps the price fixed at open through a rise, follows a cut, and falls back to the current price', () => {
  assert.equal(leaseTickPrice({ tickPrice: '7000' }, 11000n), 7000n);
  assert.equal(leaseTickPrice({ tickPrice: '7000' }, 5000n), 5000n);
  assert.equal(leaseTickPrice({ tickPrice: '7000' }, 7000n), 7000n);
  assert.equal(leaseTickPrice({}, 11000n), 11000n);
  assert.equal(leaseTickPrice({ tickPrice: 'x' }, 11000n), 11000n);
  assert.equal(leaseTickPrice({ tickPrice: '-1' }, 11000n), 11000n);
});

test('onBooted moves to awaiting_first_tick and records bootedAt', () => {
  const l = awaiting();
  assert.equal(l.state, 'awaiting_first_tick');
  assert.equal(l.bootedAt, t0 + 5000);
});

test('F-C3: due waits 90 s after the container is created for the first tick, then reports missed_tick', () => {
  const l = awaiting();
  assert.equal(due(l, t0 + 5000 + 10_001), null, 'a wallet prompt takes longer than ten seconds');
  assert.equal(due(l, t0 + 5000 + 90_000), null);
  assert.equal(due(l, t0 + 5000 + 90_001), 'missed_tick');
});

test('first tick starts the lease running and pays one interval from now', () => {
  const { lease, duplicate } = onTick(awaiting(), 0, t0 + 6000, intervalMs);
  assert.equal(duplicate, false);
  assert.equal(lease.state, 'running');
  assert.equal(lease.paidIntervals, 1);
  assert.equal(lease.paidThrough, t0 + 36_000);
});

test('later ticks extend from paidThrough, not from now', () => {
  const { lease, duplicate } = onTick(running(), 1, t0 + 30_000, intervalMs);
  assert.equal(duplicate, false);
  assert.equal(lease.paidIntervals, 2);
  assert.equal(lease.paidThrough, t0 + 66_000);
});

test('a repeated tick index is a duplicate and changes nothing', () => {
  const two = onTick(running(), 1, t0 + 30_000, intervalMs).lease;
  const { lease, duplicate } = onTick(two, 0, t0 + 31_000, intervalMs);
  assert.equal(duplicate, true);
  assert.equal(lease.paidIntervals, 2);
  assert.equal(lease.paidThrough, t0 + 66_000);
});

test('a tick index ahead of the next one throws out_of_order', () => {
  assert.throws(
    () => onTick(running(), 5, t0 + 7000, intervalMs),
    (e: unknown) => e instanceof LeaseError && e.code === 'out_of_order',
  );
});

test('a running lease is due missed_tick once paidThrough plus grace has passed', () => {
  const l = running();
  const paidThrough = l.paidThrough!;
  assert.equal(due(l, paidThrough + 10_001), 'missed_tick', 'later ticks keep the 10 s grace');
  assert.equal(due(l, paidThrough + 9_999), null);
});

test('onTick on a closed lease throws not_running', () => {
  const closed = onBootFailed(newLease('lease-1', offer, job, t0));
  assert.throws(
    () => onTick(closed, 0, t0 + 1000, intervalMs),
    (e: unknown) => e instanceof LeaseError && e.code === 'not_running',
  );
});

test('onTick before boot finishes throws not_running', () => {
  assert.throws(
    () => onTick(newLease('lease-1', offer, job, t0), 0, t0 + 1000, intervalMs),
    (e: unknown) => e instanceof LeaseError && e.code === 'not_running',
  );
});

test('onBootFailed closes the lease with boot_failed and no paid intervals', () => {
  const l = onBootFailed(newLease('lease-1', offer, job, t0));
  assert.equal(l.state, 'closed');
  assert.equal(l.closedReason, 'boot_failed');
  assert.equal(l.paidIntervals, 0);
});

test('onJobExit marks a running lease done and records the output part count', () => {
  const l = onJobExit(running(), 3);
  assert.equal(l.state, 'done');
  assert.equal(l.outputParts, 3);
  assert.equal(due(l, t0 + 10_000_000), null);
});

test('transitions do not mutate their input', () => {
  const before = newLease('lease-1', offer, job, t0);
  const snapshot = structuredClone(before);
  onBooted(before, t0 + 5000);
  onBootFailed(before);
  assert.deepEqual(before, snapshot);
});

test('tickLeadMs: half the interval, never under the 10 s grace', () => {
  assert.equal(tickLeadMs(30), 15_000);
  assert.equal(tickLeadMs(120), 60_000);
  assert.equal(tickLeadMs(16), 10_000);
  assert.equal(tickLeadMs(1), 10_000);
});

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 edison@air';

test('a home lease is born with its homeId and never becomes done on exit', () => {
  const job = homeJob(normalizeSshKeys([KEY])!);
  const l = newLease('a'.repeat(32), offer, job, 1000, homeIdOf(normalizeSshKeys([KEY])!));
  assert.equal(isHome(l), true);
  assert.equal(l.homeId, homeIdOf(normalizeSshKeys([KEY])!));
  assert.equal(l.restarts, 0);
  assert.equal(l.access, null);
  const running = onTick(onBooted(l, 1000), 0, 1000, 60_000).lease;
  assert.equal(onJobExit(running, 0), running);
  assert.equal(onHomeRestarted(running, 2000).restarts, 1);
  assert.equal(isHome(newLease('b'.repeat(32), offer, { image: 'charter-job-python', args: { SCRIPT: 'x' } }, 1000)), false);
});

test('onContainerRunning stamps a missing startedAt on a running lease only, and keeps an existing stamp', () => {
  const running = onTick(onBooted(newLease('lease-1', offer, job, t0), t0), 0, t0, 60_000).lease;
  assert.equal(running.startedAt, undefined, 'tick 0 alone does not stamp: the host stamps once the container starts');
  const stamped = onContainerRunning(running, t0 + 5000);
  assert.equal(stamped.startedAt, t0 + 5000);
  assert.equal(running.startedAt, undefined, 'the input is not mutated');
  assert.equal(onContainerRunning(stamped, t0 + 9000), stamped, 'an existing stamp is the original start and is kept');
  // A container that is only created, or a lease that already ended, has not started.
  for (const state of ['booting', 'awaiting_first_tick', 'done', 'closed'] as const) {
    const l = { ...running, state };
    assert.equal(onContainerRunning(l, t0 + 5000), l, state);
  }
  // A restarted home is running again: it leaves with the stamp even if it never had one,
  // and a home that had one keeps its original start.
  const home = onTick(onBooted(newLease('a'.repeat(32), offer, homeJob(normalizeSshKeys([KEY])!), t0, homeIdOf(normalizeSshKeys([KEY])!)), t0), 0, t0, 60_000).lease;
  const restarted = onHomeRestarted(home, t0 + 5000);
  assert.equal(restarted.restarts, 1);
  assert.equal(restarted.startedAt, t0 + 5000);
  assert.equal(onHomeRestarted(restarted, t0 + 9000).startedAt, t0 + 5000);
});

test('a home lease without a homeId is refused', () => {
  assert.throws(() => newLease('a'.repeat(32), offer, homeJob(normalizeSshKeys([KEY])!), 1000), /homeId required for a home/);
});

test('lease.ts stays browser-safe: no node: import and no jobs.js import', () => {
  const src = readFileSync(new URL('./lease.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]node:/);
  assert.doesNotMatch(src, /from\s+['"]\.\/jobs\.js['"]/);
});

test('a hermes home is a home: same homeId rules, never done on exit', () => {
  const keys = normalizeSshKeys([KEY])!;
  const l = newLease('c'.repeat(32), offer, homeJob(keys, 'charter-hermes'), 1000, homeIdOf(keys));
  assert.equal(isHome(l), true);
  assert.equal(l.homeId, newLease('d'.repeat(32), offer, homeJob(keys), 1000, homeIdOf(keys)).homeId);
  const running = onTick(onBooted(l, 1000), 0, 1000, 60_000).lease;
  assert.equal(onJobExit(running, 0), running);
});
