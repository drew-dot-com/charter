import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// A mistyped sleep knob must fall back to its default: with CHARTER_BOOT_RENEW_SLEEP_S=0 (or a
// non-number, whose sleep fails at once) the renew loop retried charter renew in a tight spin,
// and a mistyped gateway sleep restarted the gateway the same way.
test('a mistyped boot sleep knob falls back to the default, instead of spinning its loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-boot-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  mkdirSync(bin);
  mkdirSync(join(home, '.hermes'), { recursive: true });
  writeFileSync(join(home, '.hermes', '.env'), 'OPENAI_API_KEY=x\n');
  const renewCount = join(dir, 'renew-count');
  const gatewayCount = join(dir, 'gateway-count');
  writeFileSync(join(bin, 'charter'), `#!/bin/sh\nif [ "$1" = address ]; then echo 0x0000000000000000000000000000000000000001; exit 0; fi\necho x >> "${renewCount}"\nexit 1\n`);
  writeFileSync(join(bin, 'hermes'), `#!/bin/sh\necho x >> "${gatewayCount}"\nexit 1\n`);
  chmodSync(join(bin, 'charter'), 0o755);
  chmodSync(join(bin, 'hermes'), 0o755);
  const child = spawn('sh', [join(here, 'boot-default.sh')], {
    env: {
      ...process.env,
      HOME: home,
      HERMES_HOME: join(home, '.hermes'),
      TMPDIR: dir,
      PATH: `${bin}:${process.env.PATH}`,
      CHARTER_LEASE_ID: 'lease-1',
      CHARTER_BOOT_RENEW_SLEEP_S: '0',
      CHARTER_BOOT_GATEWAY_SLEEP_S: 'soon',
      CHARTER_BOOT_ENV_POLL_S: '-5',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0);
    assert.equal(lines(renewCount), 1, `renew spun instead of sleeping: ${stderr}`);
    assert.equal(lines(gatewayCount), 1, `gateway spun instead of sleeping: ${stderr}`);
  } finally {
    // The whole group at once: the boot's own stop trap waits out the very sleeps under test.
    process.kill(-child.pid, 'SIGKILL');
    await new Promise((r) => child.once('exit', r));
    rmSync(dir, { recursive: true, force: true });
  }
});
