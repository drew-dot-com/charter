import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOSTS_FILE, HostRegistry } from './hosts.js';
import { hostsCommand } from './hosts-command.js';

test('charter-door hosts drop <hostId> drops a host in the data dir registry; a running door sees it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hosts-cmd-'));
  const reg = new HostRegistry(join(dir, HOSTS_FILE));
  const { hostId } = reg.register('https://a.example', 1) as { hostId: string };
  reg.probeResult(hostId, true, 2);
  const lines: string[] = [];
  assert.equal(hostsCommand(['drop', hostId], { CHARTER_DATA_DIR: dir }, () => 3, (m) => lines.push(m)), 0);
  assert.match(lines.join('\n'), /dropped/);
  assert.equal(reg.get(hostId)!.state, 'dropped');
  assert.equal(new HostRegistry(join(dir, HOSTS_FILE)).get(hostId)!.state, 'dropped');
});

test('hosts drop refuses bad input and an unknown host, and creates nothing without a registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hosts-cmd-'));
  const lines: string[] = [];
  const out = (m: string) => void lines.push(m);
  assert.equal(hostsCommand(['drop', 'nope'], { CHARTER_DATA_DIR: dir }, () => 1, out), 2);
  assert.equal(hostsCommand(['list'], { CHARTER_DATA_DIR: dir }, () => 1, out), 2);
  assert.equal(hostsCommand(['drop', 'ab'.repeat(32)], {}, () => 1, out), 2);
  assert.equal(hostsCommand(['drop', 'ab'.repeat(32)], { CHARTER_DATA_DIR: dir }, () => 1, out), 1);
  assert.deepEqual(readdirSync(dir), []);
  new HostRegistry(join(dir, HOSTS_FILE)).register('https://a.example', 1);
  assert.equal(hostsCommand(['drop', 'ab'.repeat(32)], { CHARTER_DATA_DIR: dir }, () => 1, out), 1);
  assert.match(lines.join('\n'), /no host/);
});

test('hosts drop on a registry with a malformed host entry reports it and drops nothing', () => {
  // A null entry, an entry without a hostId, or a non-string hostId before the requested host used to
  // be skipped by the lookup, so the drop went ahead from a corrupt registry; the command now
  // refuses the whole registry instead.
  for (const entry of [null, {}, { hostId: 123 }]) {
    const dir = mkdtempSync(join(tmpdir(), 'hosts-cmd-'));
    const reg = new HostRegistry(join(dir, HOSTS_FILE));
    const { hostId } = reg.register('https://a.example', 1) as { hostId: string };
    const stored = JSON.parse(readFileSync(join(dir, HOSTS_FILE), 'utf8')) as { hosts: unknown[] };
    stored.hosts.unshift(entry);
    writeFileSync(join(dir, HOSTS_FILE), JSON.stringify(stored));
    const lines: string[] = [];
    assert.equal(
      hostsCommand(['drop', ` ${hostId.toUpperCase()} `], { CHARTER_DATA_DIR: dir }, () => 2, (m) => lines.push(m)),
      1,
    );
    assert.match(lines.join('\n'), /does not read/);
    assert.deepEqual(readdirSync(dir), [HOSTS_FILE], 'no drops file is written');
    // The registry is left untouched: the requested host has no drop recorded on it.
    const after = JSON.parse(readFileSync(join(dir, HOSTS_FILE), 'utf8')) as { hosts: unknown[] };
    const kept = after.hosts.find((h) => typeof h === 'object' && h !== null && (h as { hostId?: unknown }).hostId === hostId) as Record<string, unknown> | undefined;
    assert.equal(kept?.operatorDroppedAt, undefined);
  }
});

test('hosts drop on a corrupt registry reports it and drops nothing instead of crashing', () => {
  // A corrupt hosts.json (unparseable, top-level null, hosts not an array) used to throw out of the
  // command with a stack trace; the registry is the door's, so the command reports it and leaves the
  // file exactly where it is.
  const dir = mkdtempSync(join(tmpdir(), 'hosts-cmd-'));
  const lines: string[] = [];
  const out = (m: string) => void lines.push(m);
  for (const content of ['{', 'null', '{"hosts":{},"homes":{},"firstProbes":{"day":"","count":0}}']) {
    writeFileSync(join(dir, HOSTS_FILE), content);
    assert.equal(hostsCommand(['drop', 'ab'.repeat(32)], { CHARTER_DATA_DIR: dir }, () => 1, out), 1);
    assert.equal(readFileSync(join(dir, HOSTS_FILE), 'utf8'), content, 'the corrupt registry is left in place');
  }
  assert.match(lines.join('\n'), /does not read/);
  assert.deepEqual(readdirSync(dir), [HOSTS_FILE], 'no drops file is written');
});
