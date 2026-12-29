// A request that names Host twice is refused by both hosts (drew-dot-com/charter#3171): the Rattle host answers
// 400, as RFC 9110 asks, while Node keeps the first Host and passes over the rest, so the TypeScript host
// answered the request -- on the web names, for the home the first Host named. Not listed in rattle/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreRunsHere } from '../door/test-core.js';
import { raw, rawHome, up, webHost } from './webs.js';
import { KINDS } from './world.js';

const skip = coreRunsHere();
const statusOf = (text: string): number => Number(text.split(' ')[1]);
const bodyOf = (text: string): string => text.slice(text.indexOf('\r\n\r\n') + 4).replace(/^[0-9a-f]+\r\n/, '').replace(/\r\n0\r\n\r\n$/, '');

test('a request with two Host headers is refused by both hosts', { skip, timeout: 60_000 }, async (t) => {
  for (const kind of KINDS) {
    const { w, port } = await webHost(t, kind);
    const a = await up(w, 0);
    const home = await rawHome(t, a.port, (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    // The main listener: the same Host twice, and two different ones.
    for (const hosts of [['a.example', 'a.example'], ['a.example', 'b.example']]) {
      const bytes = `GET /v1/health HTTP/1.1\r\n${hosts.map((h) => `Host: ${h}`).join('\r\n')}\r\nConnection: close\r\n\r\n`;
      const { text } = await raw(w.port, bytes);
      assert.deepEqual([statusOf(text), bodyOf(text)], [400, '{"error":"bad_request"}'], `${kind}: ${hosts.join(', ')}`);
    }
    assert.equal(statusOf((await raw(w.port, 'GET /v1/health HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n')).text), 200, `${kind}: one Host`);
    // The web names: the first Host is a home that runs, so nothing may reach it.
    for (const hosts of [[a.name, a.name], [a.name, 'x.example']]) {
      const bytes = `GET / HTTP/1.1\r\n${hosts.map((h) => `Host: ${h}`).join('\r\n')}\r\nConnection: close\r\n\r\n`;
      const { text } = await raw(port, bytes);
      assert.deepEqual([statusOf(text), bodyOf(text)], [400, 'Bad request.\n'], `${kind}: ${hosts.join(', ')}`);
    }
    assert.deepEqual(home.got, [], `${kind}: the home was not asked`);
    assert.equal(statusOf((await raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`)).text), 200, `${kind}: one Host, web`);
    await w.kill();
    await home.stop();
  }
});
