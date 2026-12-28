// A home's web name with a port of more digits than a u64 holds is a difference between the hosts
// (drew-dot-com/charter#3171): homeIdOfWebName takes any digits after the colon for a port, so the
// TypeScript host finds the home and answers Caddy's question yes; the Rattle host reads the port with
// digits(), which gives up over 2^64 - 1, so the name is no home there. A port of 65536, which no socket
// has either, is taken by both. Not listed in rattle/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreRunsHere } from '../door/test-core.js';
import { raw, rawHome, up, webHost } from './webs.js';
import { KINDS } from './world.js';

const skip = coreRunsHere();
const statusOf = (text: string): number => Number(text.split(' ')[1]);

test('a web name with a port over 2^64 - 1 is read by the TypeScript host and not by the Rattle host', { skip, timeout: 60_000 }, async (t) => {
  const got: Record<string, number[]> = {};
  for (const kind of KINDS) {
    const { w, port } = await webHost(t, kind);
    const a = await up(w, 0);
    const home = await rawHome(t, a.port, (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    const ask = async (name: string): Promise<number> =>
      statusOf((await raw(port, `GET /ask?domain=${name} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).text);
    const visit = async (name: string): Promise<number> =>
      statusOf((await raw(port, `GET / HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`)).text);
    got[kind] = [
      await visit(`${a.name}:65536`),
      await visit(`${a.name}:99999999999999999999999`),
      await ask(`${a.name}:99999999999999999999999`),
    ];
    await w.kill();
    await home.stop();
  }
  assert.deepEqual(got, { theirs: [200, 200, 200], ours: [200, 404, 404] });
});
