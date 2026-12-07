import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { utimesSync } from 'node:fs';
import { mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Lease } from '../types.js';
import { fixTickPrices, LeaseStore, leasePrices } from './store.js';

const L: Lease = { id: 'a', offerId: 'o', job: { image: 'i', args: {} }, state: 'running', createdAt: 1, paidIntervals: 2 };

test('a file-backed store persists, leaves no temp file, and is shared by two instances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-store-'));
  const file = join(dir, 'leases.json');
  const a = new LeaseStore(file);
  const b = new LeaseStore(file);
  assert.deepEqual(a.all(), []);
  a.put(L);
  assert.deepEqual(b.get('a'), L);
  b.put({ ...L, id: 'b' });
  assert.equal(a.all().length, 2);
  assert.deepEqual(await readdir(dir), ['leases.json']);
});

test('a memory store works with no path', () => {
  const s = new LeaseStore();
  s.put(L);
  assert.deepEqual(s.get('a'), L);
  assert.equal(s.get('z'), undefined);
});

test('fixTickPrices fixes live leases with no price at the current one and touches nothing else', () => {
  const s = new LeaseStore();
  s.put(L);
  s.put({ ...L, id: 'priced', tickPrice: '5000' });
  s.put({ ...L, id: 'closed', state: 'closed', closedReason: 'missed_tick' });
  s.put({ ...L, id: 'booting', state: 'awaiting_first_tick' });
  fixTickPrices(s, 7000n);
  assert.equal(s.get('a')!.tickPrice, '7000');
  assert.equal(s.get('priced')!.tickPrice, '5000');
  assert.equal(s.get('closed')!.tickPrice, undefined);
  assert.equal(s.get('booting')!.tickPrice, '7000');
});

test('leasePrices: a raised host price never reaches a lease fixed lower; an unknown lease pays the current price', () => {
  const s = new LeaseStore();
  s.put(L);
  fixTickPrices(s, 7000n);
  let current = 11000n;
  const price = leasePrices(s, () => current);
  assert.equal(price('a'), 7000n);
  assert.equal(price('nope'), 11000n);
  current = 6000n;
  assert.equal(price('a'), 6000n);
});

test('concurrent cross-process LeaseStore.put preserves every lease and leaves no lock or temp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-store-race-'));
  const file = join(dir, 'leases.json');
  const storePath = fileURLToPath(new URL('./store.ts', import.meta.url));
  const workers = 4;
  const perWorker = 10;
  const script = `
    import { LeaseStore } from ${JSON.stringify(storePath)};
    const [file, workerId, count] = process.argv.slice(1);
    const store = new LeaseStore(file);
    for (let i = 0; i < Number(count); i++) {
      store.put({
        id: workerId + '-' + i,
        offerId: 'o',
        job: { image: 'i', args: {} },
        state: 'running',
        createdAt: 1,
        paidIntervals: 2,
      });
    }
  `;
  const runWorker = (w: number) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, file, `w${w}`, String(perWorker)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += String(d);
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${w} exited ${code}: ${stderr}`));
      });
    });

  await Promise.all(Array.from({ length: workers }, (_, w) => runWorker(w)));

  const store = new LeaseStore(file);
  const ids = new Set(store.all().map((l) => l.id));
  assert.equal(ids.size, workers * perWorker);
  for (let w = 0; w < workers; w++) {
    for (let i = 0; i < perWorker; i++) {
      assert.ok(ids.has(`w${w}-${i}`), `missing lease w${w}-${i}`);
    }
  }
  assert.deepEqual(await readdir(dir), ['leases.json']);
});

test('LeaseStore.put recovers from a stale lock file left by a crashed process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-store-stale-'));
  const file = join(dir, 'leases.json');
  const lockFile = `${file}.lock`;
  await writeFile(lockFile, '99999999\n', { mode: 0o600 });
  const past = new Date(Date.now() - 60_000);
  await utimes(lockFile, past, past);

  const store = new LeaseStore(file);
  store.put(L);
  assert.deepEqual(store.get('a'), L);
  assert.deepEqual(await readdir(dir), ['leases.json']);
});

test('an aged lock held by a live writer still excludes a second writer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-store-aged-'));
  const file = join(dir, 'leases.json');
  const storePath = fileURLToPath(new URL('./store.ts', import.meta.url));
  const store = new LeaseStore(file);
  const lease: Lease = { id: 'first', offerId: 'o', job: { image: 'i', args: {} }, state: 'running', createdAt: 1, paidIntervals: 2 };

  let secondCommitted = false;
  store.put({
    ...lease,
    ...{
      toJSON() {
        // Model a live writer paused after reading the snapshot for over 30 seconds.
        const past = new Date(Date.now() - 31_000);
        utimesSync(`${file}.lock`, past, past);
        const script = `
          import { LeaseStore } from ${JSON.stringify(storePath)};
          try {
            new LeaseStore(process.argv[1]).put(${JSON.stringify({ ...lease, id: 'second' })});
          } catch (err) {
            if (!String(err).includes('timed out waiting for lock')) throw err;
          }
        `;
        const child = spawnSync(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', script, file],
          { encoding: 'utf8', timeout: 8000 },
        );
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr);
        secondCommitted = store.get('second') !== undefined;
        return lease;
      },
    },
  } as Lease);

  assert.equal(secondCommitted, false, 'second writer should not steal a live writer\'s aged lock');
  assert.equal(store.get('first')?.id, 'first');
  assert.deepEqual(await readdir(dir), ['leases.json']);
});

test('competing processes recovering a stale lock stay serialized and preserve every lease', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-store-stale-race-'));
  const file = join(dir, 'leases.json');
  const lockFile = `${file}.lock`;
  const storePath = fileURLToPath(new URL('./store.ts', import.meta.url));

  const rounds = 5;
  const workers = 6;
  const script = `
    import { LeaseStore } from ${JSON.stringify(storePath)};
    const [file, startAtStr, leaseId] = process.argv.slice(1);
    const startAt = Number(startAtStr);
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < startAt - 10) Atomics.wait(sleepBuf, 0, 0, 5);
    while (Date.now() < startAt) {}
    const store = new LeaseStore(file);
    const lease = {
      id: leaseId,
      offerId: 'o',
      job: { image: 'i', args: {} },
      state: 'running',
      createdAt: 1,
      paidIntervals: 2,
    };
    store.put({
      ...lease,
      toJSON() {
        Atomics.wait(sleepBuf, 0, 0, 20);
        return lease;
      },
    });
  `;

  for (let r = 0; r < rounds; r++) {
    await writeFile(lockFile, '99999999\n', { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    await utimes(lockFile, past, past);
    const startAt = Date.now() + 350;

    await Promise.all(
      Array.from({ length: workers }, (_, w) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '-e', script, file, String(startAt), `r${r}-w${w}`],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let stderr = '';
          child.stderr.on('data', (d) => {
            stderr += String(d);
          });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`round ${r} worker ${w} exited ${code}: ${stderr}`));
          });
        }),
      ),
    );
  }

  const store = new LeaseStore(file);
  const ids = new Set(store.all().map((l) => l.id));
  assert.equal(ids.size, rounds * workers);
  for (let r = 0; r < rounds; r++) {
    for (let w = 0; w < workers; w++) {
      assert.ok(ids.has(`r${r}-w${w}`), `missing lease r${r}-w${w}`);
    }
  }
  assert.deepEqual(await readdir(dir), ['leases.json']);
});
