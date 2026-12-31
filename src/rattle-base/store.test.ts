import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantStore } from '../door/grants.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { LeaseStore } from '../host/store.js';
import type { Lease } from '../types.js';
import { ask, CHECK_PROGRAM } from './check.js';

const skip = coreRunsHere();
/** The folder of a tmpfs of 64 KiB with nothing in it. */
const SMALL_DISK = process.env.RATTLE_SMALL_DISK;
/** The most bytes in a file. */
const LONGEST = 67_108_864;

function folder(t: TestContext): string {
  const it = mkdtempSync(join(tmpdir(), 'rattle-store-'));
  t.after(() => { for (const name of readdirSync(it, { withFileTypes: true })) if (name.isDirectory()) chmodSync(join(it, name.name), 0o700); });
  t.after(() => rmSync(it, { recursive: true, force: true }));
  return it;
}

type Asked = [op: 'r' | 'l' | 'a' | 'd', path: string, content?: string | Buffer];
const question = ([op, path, content]: Asked): { op: string; bytes: Buffer } =>
  ({ op, bytes: Buffer.concat(content === undefined ? [Buffer.from(path)] : [Buffer.from(`${path}\n`), Buffer.from(content)]) });

/** What one base-check answers, as text, with a `!` before the name of a refusal. */
async function answers(dir: string, ...asked: Asked[]): Promise<string[]> {
  return (await ask(asked.map(question), [dir])).map((a) => (a.ok ? '' : '!') + a.bytes.toString());
}
const answer = async (dir: string, ...asked: Asked): Promise<string> => (await answers(dir, asked))[0]!;
const mode = (file: string): number => statSync(file).mode & 0o777;

const lease = (id: string): Lease => ({ id, offerId: 'o', job: { image: 'i', args: { note: 'line\nfeed \u2028 "\u{1f600}' } }, state: 'running', createdAt: 1_766_000_000_000, paidIntervals: 2, tickPrice: '7000', access: null });
const pitch = (name: string) => ({ name, pitch: `it\ntells "why" \u{1f600}`, sshKeys: [`ssh-ed25519 ${name}`], image: 'charter-home' as const });

test('a file LeaseStore wrote loads the same, and LeaseStore reads what Rattle replaced', { skip }, async (t) => {
  const dir = folder(t);
  const file = join(dir, 'leases.json');
  const store = new LeaseStore(file);
  store.put(lease('a'));
  store.put(lease('b'));
  assert.equal(await answer(dir, 'l', 'leases.json'), readFileSync(file, 'utf8'));

  const next = [lease('b'), { ...lease('c'), paidIntervals: 3 }];
  assert.equal(await answer(dir, 'r', 'leases.json', JSON.stringify(next)), '');
  assert.deepEqual(store.all(), next);
  store.put(lease('d'));
  assert.deepEqual(JSON.parse(await answer(dir, 'l', 'leases.json')), [...next, lease('d')]);
  assert.deepEqual(readdirSync(dir), ['leases.json']);
});

test('GrantStore and Rattle take turns appending, with a torn line put in between: only the torn line is lost', { skip }, async (t) => {
  const dir = folder(t);
  const file = join(dir, 'grants.jsonl');
  const below = seeded(20261226);
  const grants = () => new GrantStore(file, () => 1_766_000_000_000);
  const ids: string[] = [];
  let torn = 0;
  let endedByRattle = 0;
  const sample = JSON.stringify(new GrantStore(join(dir, 'other.jsonl'), () => 1).add(pitch('other'), 'token'));
  for (let i = 0; i < 300; i++) {
    if (below(2) === 0) {
      ids.push(grants().add(pitch(`g${i}`), 'token').grantId);
    } else {
      const wasTorn = existsSync(file) && !readFileSync(file, 'utf8').endsWith('\n');
      const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const record = JSON.stringify({ ...JSON.parse(sample), grantId: `rattle-${i}` });
      assert.equal(await answer(dir, 'a', 'grants.jsonl', record), '');
      assert.equal(readFileSync(file, 'utf8'), `${before}${wasTorn ? '\n' : ''}${record}\n`);
      if (wasTorn) endedByRattle++;
      ids.push(`rattle-${i}`);
    }
    if (below(3) === 0) {
      appendFileSync(file, sample.slice(0, 1 + below(sample.length - 1)));
      torn++;
    }
  }
  assert.ok(torn > 50 && endedByRattle > 20, `${torn} torn, ${endedByRattle} ended by Rattle's append`);
  const [records, lost] = JSON.parse(await answer(dir, 'd', 'grants.jsonl')) as [Array<{ grantId: string }>, number];
  assert.deepEqual(records.map((r) => r.grantId), ids);
  assert.equal(lost, torn);
  assert.deepEqual(grants().all(), records);
});

test('records: a torn end is ended in the file, a record that lacks only its line feed is kept, and blank lines are passed over', { skip }, async (t) => {
  const dir = folder(t);
  const file = join(dir, 'f');
  const cases: Array<[text: string, records: unknown[], lost: number]> = [
    ['', [], 0],
    ['{"a":1}\n', [{ a: 1 }], 0],
    ['{"a":1}\n{"a":2}', [{ a: 1 }, { a: 2 }], 0],
    ['{"a":1}\n{"a":2', [{ a: 1 }], 1],
    ['\n{"a":1}\n\n \t\r\v\f\n[2]\r\n', [{ a: 1 }, [2]], 0],
    ['{"a":1}{"a":2}\n[3]\n', [[3]], 1],
    ['x\n[1]\ny\n', [[1]], 2],
    ['\0\0\0\n[1]\n', [[1]], 1],
  ];
  for (const [text, records, lost] of cases) {
    writeFileSync(file, text);
    assert.deepEqual(JSON.parse(await answer(dir, 'd', 'f')), [records, lost], JSON.stringify(text));
    assert.equal(readFileSync(file, 'utf8'), text === '' || text.endsWith('\n') ? text : `${text}\n`);
  }
  assert.equal(await answer(dir, 'd', 'none'), '[[],0]');
  assert.ok(!existsSync(join(dir, 'none')));
});

test('each listed difference from the stores in TypeScript', { skip }, async (t) => {
  const dir = folder(t);
  const file = join(dir, 'f');
  const grant = (name: string) => ({ grantId: name });
  const store = () => new GrantStore(file, () => 1).all();
  // A line that is not UTF-8, which JavaScript reads with U+FFFD in it.
  writeFileSync(file, Buffer.concat([Buffer.from('{"grantId":"'), Buffer.from([0xff]), Buffer.from('"}\n{"grantId":"b"}\n')]));
  assert.deepEqual(store(), [grant('\ufffd'), grant('b')]);
  assert.equal(await answer(dir, 'd', 'f'), '[[{"grantId":"b"}],1]');
  // Half of a surrogate pair, and 65 arrays.
  const deep = `{"grantId":"d","x":${'['.repeat(64)}${']'.repeat(64)}}`;
  writeFileSync(file, `{"grantId":"\\ud800"}\n${deep}\n`);
  assert.equal(store().length, 2);
  assert.equal(await answer(dir, 'd', 'f'), '[[],2]');
  // Space that is not ASCII is passed over in both, but counted here.
  writeFileSync(file, '\u00a0\n');
  assert.deepEqual(store(), []);
  assert.equal(await answer(dir, 'd', 'f'), '[[],1]');
  // A value that is no grant is a record here. Its reader has to look at its shape.
  writeFileSync(file, '5\n{"a":1}\n');
  assert.deepEqual(store(), []);
  assert.equal(await answer(dir, 'd', 'f'), '[[5,{"a":1}],0]');
  // The folder is not made.
  new LeaseStore(join(dir, 'made/leases.json')).put(lease('a'));
  assert.deepEqual(await answers(dir, ['r', 'not/f', '[]'], ['a', 'not/f', '[]']), ['!NotFound', '!NotFound']);
  assert.ok(!existsSync(join(dir, 'not')));
});

test('not there is None; a folder and damaged JSON are errors', { skip }, async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'folder'));
  writeFileSync(join(dir, 'empty'), '');
  writeFileSync(join(dir, 'half'), '[{"id":"a"},{"id"');
  writeFileSync(join(dir, 'plain'), 'null');
  symlinkSync(join(dir, 'nowhere'), join(dir, 'link'));
  assert.deepEqual(await answers(dir, ['l', 'none'], ['l', 'none/none'], ['l', 'link'], ['l', 'plain']), ['', '', '', 'null']);
  assert.deepEqual(await answers(dir, ['l', 'folder'], ['l', 'empty'], ['l', 'half'], ['l', 'plain/x'], ['d', 'folder'], ['d', 'plain/x']),
    ['!IsADirectory', '!InvalidData', '!InvalidData', '!io', '!IsADirectory', '!io']);
  assert.deepEqual(await answers(dir, ['r', 'folder', '[]'], ['a', 'folder', '[]']), ['!IsADirectory', '!IsADirectory']);
  assert.deepEqual(readdirSync(dir).sort(), ['empty', 'folder', 'half', 'link', 'plain']);
});

test('no permission is an error', { skip: skip || (process.getuid!() === 0 && 'root may read and write everything') }, async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'shut'));
  for (const name of ['unread', 'shut/f', 'read-only']) writeFileSync(join(dir, name), '[1]');
  writeFileSync(join(dir, 'whole'), '[1]\n', { mode: 0o400 });
  chmodSync(join(dir, 'unread'), 0o000);
  chmodSync(join(dir, 'read-only'), 0o400);
  chmodSync(join(dir, 'shut'), 0o000);
  for (const name of ['unread', 'shut/f', 'shut/none']) {
    assert.deepEqual(await answers(dir, ['l', name], ['d', name], ['a', name, '[]']), Array(3).fill('!PermissionDenied'), name);
  }
  assert.equal(await answer(dir, 'r', 'shut/f', '[2]'), '!PermissionDenied');
  // A listed difference: GrantStore takes a file in a shut folder for no file.
  assert.deepEqual(new GrantStore(join(dir, 'shut/f'), () => 1).all(), []);
  assert.throws(() => new GrantStore(join(dir, 'unread'), () => 1), /EACCES/);
  // One that ends well needs no right to write.
  assert.equal(await answer(dir, 'd', 'whole'), '[[[1]],0]');
  // It can be read, but its torn end can't be ended.
  assert.deepEqual(await answers(dir, ['l', 'read-only'], ['d', 'read-only'], ['a', 'read-only', '[]']), ['[1]', '!PermissionDenied', '!PermissionDenied']);
  // A folder that takes no new file.
  chmodSync(join(dir, 'shut'), 0o500);
  assert.equal(await answer(dir, 'r', 'shut/f', '[2]'), '!PermissionDenied');
  assert.equal(readFileSync(join(dir, 'shut/f'), 'utf8'), '[1]');
});

test('killed 500 times while it replaces a file: every load gives the old value or the new one', { skip }, async (t) => {
  const dir = folder(t);
  const temporary = join(dir, 'f.tmp-rt');
  const below = seeded(20261227);
  // About 4 MB, near the most that a question may bring, each of another length.
  const value = (n: number): string => JSON.stringify({ n, pad: String.fromCharCode(97 + (n % 26)).repeat(4_000_000 + n) });

  /** A base-check that has all of a question to replace the file but its last byte, so that only the replacement is timed. */
  const start = async (content: string) => {
    const { op, bytes } = question(['r', 'f', content]);
    const head = Buffer.alloc(5);
    head.writeUInt8(op.charCodeAt(0), 0);
    head.writeUInt32LE(bytes.length, 1);
    const child = spawn(CHECK_PROGRAM, [dir], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise((done) => child.stdin.write(Buffer.concat([head, bytes.subarray(0, -1)]), done));
    return { child, last: bytes.subarray(-1) };
  };

  const times: number[] = [];
  for (let i = 0; i < 9; i++) {
    const { child, last } = await start(value(0));
    const started = performance.now();
    child.stdin.write(last);
    await once(child.stdout, 'data');
    times.push(performance.now() - started);
    child.stdin.end();
    await once(child, 'close');
  }
  const usual = times.sort((a, b) => a - b)[4]!;

  const seen = { old: 0, new: 0, left: 0, cut: 0 };
  let held = value(0);
  for (let i = 1; i <= 500; i++) {
    const next = value(i);
    const { child, last } = await start(next);
    const closed = once(child, 'close');
    const until = performance.now() + (usual * 1.3 * below(1_000)) / 1_000;
    child.stdin.write(last);
    while (performance.now() < until) { /* a timer is too coarse */ }
    child.kill('SIGKILL');
    await closed;
    if (existsSync(temporary)) {
      // One that was left in an earlier round and not removed yet is not counted again.
      const left = readFileSync(temporary, 'utf8');
      if (left.startsWith(`{"n":${i},`)) {
        seen.left++;
        if (left.length < next.length) seen.cut++;
      }
    }
    const got = await answer(dir, 'l', 'f');
    assert.ok(got === held || got === next, `round ${i}: ${got.length} bytes, ${got.slice(0, 40)}`);
    seen[got === next ? 'new' : 'old']++;
    held = got;
  }
  t.diagnostic(`one takes ${usual.toFixed(1)} ms; old ${seen.old}, new ${seen.new}, a temporary file left ${seen.left}, of those cut short ${seen.cut}`);
  assert.ok(seen.old > 0 && seen.new > 0 && seen.left > 0 && seen.cut > 0, JSON.stringify(seen));
  // And what was left stops no later one.
  assert.equal(await answer(dir, 'r', 'f', '[]'), '');
  assert.deepEqual(readdirSync(dir), ['f']);
});

test('a full disk: the error is reported and the old file is whole, and what an append half wrote is ended as a torn line', { skip: skip || (!SMALL_DISK && 'needs RATTLE_SMALL_DISK, the folder of a tmpfs of 64 KiB') }, async (t) => {
  const dir = mkdtempSync(join(SMALL_DISK!, 'full-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const long = (letter: string): string => JSON.stringify([letter.repeat(100_000)]);

  // A listed difference: what LeaseStore could not finish stays, under a name that only the same process uses again.
  assert.throws(() => new LeaseStore(join(dir, 'leases.json')).put(lease('x'.repeat(100_000))), /ENOSPC/);
  assert.deepEqual(readdirSync(dir), [`leases.json.tmp-${process.pid}`]);
  rmSync(join(dir, `leases.json.tmp-${process.pid}`));

  assert.equal(await answer(dir, 'r', 'f', '{"old":1}'), '');
  assert.equal(await answer(dir, 'r', 'f', long('x')), '!StorageFull');
  assert.deepEqual(readdirSync(dir), ['f']);
  assert.equal(await answer(dir, 'l', 'f'), '{"old":1}');
  assert.equal(await answer(dir, 'r', 'f', '{"new":1}'), '');
  assert.equal(await answer(dir, 'l', 'f'), '{"new":1}');

  // The disk has room for a part of the second record. No filler is needed: the record alone is over 64 KiB.
  const file = join(dir, 'lines');
  assert.equal(await answer(dir, 'a', 'lines', '[1]'), '');
  assert.equal(await answer(dir, 'a', 'lines', long('y')), '!WriteZero');
  const half = readFileSync(file, 'utf8');
  assert.ok(half.startsWith('[1]\n["yyy') && !half.endsWith('\n') && half.length < 65_536, `${half.length} bytes`);
  // Full: nothing more goes in, and nothing that is there is lost.
  assert.equal(await answer(dir, 'a', 'lines', '[2]'), '!StorageFull');
  // They read, and the torn line is ended once there is room.
  assert.equal(await answer(dir, 'd', 'lines'), '[[[1]],1]');
  assert.equal(readFileSync(file, 'utf8'), half);
  // Room again.
  rmSync(join(dir, 'f'));
  assert.equal(await answer(dir, 'a', 'lines', '[3]'), '');
  assert.equal(readFileSync(file, 'utf8'), `${half}\n[3]\n`);
  assert.equal(await answer(dir, 'd', 'lines'), '[[[1],[3]],1]');
});

test('modes are 0600', { skip }, async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'f'), '[1]', { mode: 0o644 });
  // One that was left with another mode, and longer than what is written.
  writeFileSync(join(dir, 'f.tmp-rt'), 'x'.repeat(100), { mode: 0o644 });
  assert.deepEqual(await answers(dir, ['r', 'f', '[2]'], ['r', 'new', '[]'], ['a', 'lines', '[]']), ['', '', '']);
  assert.deepEqual([mode(join(dir, 'f')), mode(join(dir, 'new')), mode(join(dir, 'lines'))], [0o600, 0o600, 0o600]);
  assert.equal(readFileSync(join(dir, 'f'), 'utf8'), '[2]');
  assert.deepEqual(readdirSync(dir).sort(), ['f', 'lines', 'new']);
  // One that is there keeps its own.
  chmodSync(join(dir, 'lines'), 0o640);
  assert.equal(await answer(dir, 'a', 'lines', '[]'), '');
  assert.equal(mode(join(dir, 'lines')), 0o640);
});

test('a file over 64 MiB is refused, and no append makes one', { skip }, async (t) => {
  const dir = folder(t);
  const file = join(dir, 'f');
  // Sparse, so it takes no room.
  writeFileSync(file, '');
  truncateSync(file, LONGEST + 1);
  assert.deepEqual(await answers(dir, ['l', 'f'], ['d', 'f'], ['a', 'f', '[]']), Array(3).fill('!FileTooLarge'));
  assert.equal(statSync(file).size, LONGEST + 1);
  // As long as may be, and torn: there is no room for the line feed.
  truncateSync(file, LONGEST);
  assert.equal(await answer(dir, 'd', 'f'), '!FileTooLarge');
  assert.equal(statSync(file).size, LONGEST);

  const text = JSON.stringify('x'.repeat(LONGEST - 2));
  writeFileSync(file, text);
  assert.ok((await answer(dir, 'l', 'f')) === text);
  // One blank line, and room for `[1]` and its line feed, but for no byte more.
  writeFileSync(file, `${' '.repeat(LONGEST - 5)}\n`);
  assert.equal(await answer(dir, 'a', 'f', '[12]'), '!FileTooLarge');
  assert.equal(await answer(dir, 'a', 'f', '[1]'), '');
  assert.equal(statSync(file).size, LONGEST);
  assert.equal(await answer(dir, 'd', 'f'), '[[[1]],0]');
});

test('a path outside the folder is refused, and so is every path without a folder', { skip }, async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'in/..x'), { recursive: true });
  writeFileSync(join(dir, 'secret'), '[1]');
  for (const path of ['', '/', join(dir, 'secret'), '..', '../secret', 'x/..', 'x/../../secret', './../secret']) {
    assert.deepEqual(await answers(join(dir, 'in'), ['l', path], ['d', path], ['r', path, '[]'], ['a', path, '[]']), Array(4).fill('!path'), path);
  }
  assert.equal(await answer(join(dir, 'in'), 'r', '..x/f', '[]'), '');
  assert.deepEqual(await answers(dir, ['r', 'f'], ['a', 'f'], ['a', 'f', '[']), ['!shape', '!shape', '!Syntax']);
  assert.deepEqual((await ask([question(['l', 'f']), question(['d', 'f']), question(['r', 'f', '[]']), question(['a', 'f', '[]'])])).map((a) => [a.ok, a.bytes.toString()]),
    Array(4).fill([false, 'folder']));
  await assert.rejects(ask([], [dir, dir]), /status 2/);
});
