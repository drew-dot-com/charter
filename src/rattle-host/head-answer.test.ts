// Bytes after a home's answer has ended are not the visitor's (drew-dot-com/charter#3171): a home that
// sends a body after the head of a HEAD answer, or more bytes after a whole answer, is answered whole by
// the Rattle host. Node reads those bytes as another answer and fails, and the TypeScript host destroyed
// the visitor's connection with no answer at all. Not listed in rattle/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coreRunsHere } from '../door/test-core.js';
import { raw, rawHome, up, webHost } from './webs.js';
import { KINDS } from './world.js';

const skip = coreRunsHere();
const statusOf = (text: string): number => Number(text.split(' ')[1]);
const bodyOf = (text: string): string => text.slice(text.indexOf('\r\n\r\n') + 4).replace(/^[0-9a-f]+\r\n/, '').replace(/\r\n0\r\n\r\n$/, '');

test('a HEAD answer with a body, and bytes after a whole answer, are answered whole by both hosts', { skip, timeout: 60_000 }, async (t) => {
  for (const kind of KINDS) {
    const { w, port } = await webHost(t, kind);
    const a = await up(w, 0);
    let answer = '';
    const home = await rawHome(t, a.port, (socket) => socket.end(answer, 'latin1'));
    const ask = async (method: string, bytes: string): Promise<string> => {
      answer = bytes;
      return (await raw(port, `${method} / HTTP/1.1\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`)).text;
    };
    // The head alone, with its length, and no body: with a length said, in chunks, and with neither.
    for (const bytes of [
      'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab',
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n',
      'HTTP/1.1 200 OK\r\n\r\nab',
    ]) {
      const text = await ask('HEAD', bytes);
      assert.deepEqual([statusOf(text), bodyOf(text)], [200, ''], `${kind}: HEAD ${JSON.stringify(bytes)}`);
    }
    const headed = await ask('HEAD', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab');
    assert.match(headed, /content-length: 2/i, `${kind}: HEAD keeps its length`);
    // A whole answer, then bytes that are no answer: the visitor still gets the whole answer.
    const extra = await ask('GET', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nabGET');
    assert.deepEqual([statusOf(extra), bodyOf(extra)], [200, 'ab'], `${kind}: bytes after a whole answer`);
    await w.kill();
    await home.stop();
  }
});
