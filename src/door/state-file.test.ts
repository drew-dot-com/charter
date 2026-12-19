import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyAsideCorrupt, CorruptStateFile, parseStateJson, readStateText, setAsideCorrupt } from './state-file.js';

test('readStateText: absent is undefined, present is its text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-'));
  assert.equal(readStateText(join(dir, 'nope.json')), undefined);
  writeFileSync(join(dir, 'a.json'), '[]');
  assert.equal(readStateText(join(dir, 'a.json')), '[]');
});

test('parseStateJson: a parse failure names the file instead of surfacing a raw SyntaxError', () => {
  assert.deepEqual(parseStateJson('/data/x.json', '{"a":1}'), { a: 1 });
  assert.throws(
    () => parseStateJson('/data/x.json', '{nope'),
    (e: unknown) => e instanceof CorruptStateFile && e.file === '/data/x.json' && /\/data\/x\.json is corrupt/.test(e.message),
  );
});

test('setAsideCorrupt moves the file aside; copyAsideCorrupt copies it and leaves it in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statefile-'));
  const moved = join(dir, 'moved.json');
  writeFileSync(moved, '{bad');
  assert.equal(setAsideCorrupt(moved, 123), `${moved}.corrupt-123`);
  assert.equal(existsSync(moved), false);
  assert.equal(readFileSync(`${moved}.corrupt-123`, 'utf8'), '{bad');

  const copied = join(dir, 'copied.json');
  writeFileSync(copied, '{bad');
  assert.equal(copyAsideCorrupt(copied, 456), `${copied}.corrupt-456`);
  assert.equal(readFileSync(copied, 'utf8'), '{bad', 'the original stays, so a restart re-detects it');
  assert.equal(readFileSync(`${copied}.corrupt-456`, 'utf8'), '{bad');
});
