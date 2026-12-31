import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const { scripts } = JSON.parse(read('package.json'));
const filesOf = (script) => [...scripts[script].matchAll(/'([^']+)'/g)].flatMap(([, glob]) => globSync(glob, { cwd, exclude: (name) => name === 'node_modules' })).sort();

test('each test file that `npm test` runs is in one of the two jobs of CI, and in one only', () => {
  const [all, door, others] = [filesOf('test'), filesOf('test:rattle-door'), filesOf('test:others')];
  assert.deepEqual([...door, ...others].sort(), all);
  assert.equal(new Set(all).size, all.length);
  assert.ok(door.length > 0 && door.every((name) => name.startsWith('src/rattle-door/')));
  assert.ok(others.length > 0 && !others.some((name) => name.startsWith('src/rattle-door/')));
  const ran = [...read('.github/workflows/ci.yml').matchAll(/^ +- run: npm (?:run )?(test\S*)$/gm)].map((it) => it[1]).sort();
  assert.deepEqual(ran, ['test:e2e', 'test:others', 'test:rattle-door']);
});
