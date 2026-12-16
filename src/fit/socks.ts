// An ssh ProxyCommand: joins stdin and stdout to host:port through a SOCKS5 proxy. A home has no direct way
// out, and no nc; this is the one way its ssh client reaches another home.
import { connect } from 'node:net';

/** `socks5h://host:port` or `socks5://host:port`, as ALL_PROXY holds it in a home. */
export function parseSocks(url: string | undefined): { host: string; port: number } | undefined {
  const m = /^socks5h?:\/\/([A-Za-z0-9.-]+):(\d{1,5})\/?$/.exec(url?.trim() ?? '');
  if (!m) return undefined;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { host: m[1]!, port } : undefined;
}

/** The SOCKS5 connect request for a host name (the proxy resolves it) and port. */
export function connectRequest(host: string, port: number): Buffer {
  const h = Buffer.from(host, 'utf8');
  if (h.length < 1 || h.length > 255) throw new Error('host name length');
  // The port is two bytes on the wire: anything outside 1..65535 would wrap to a
  // different port (70000 -> 4464, -1 -> 65535) and connect somewhere else.
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port range');
  return Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]);
}

/** The length of a SOCKS5 reply whose first bytes are `b`, or undefined while too few have arrived. */
export function replyLength(b: Buffer): number | undefined {
  if (b.length < 5) return undefined;
  const addr = b[3] === 1 ? 4 : b[3] === 4 ? 16 : b[3] === 3 ? 1 + b[4]! : -1;
  if (addr < 0) throw new Error('socks reply address type');
  return 4 + addr + 2;
}

export function socksPipe(proxy: { host: string; port: number }, host: string, port: number): Promise<number> {
  return new Promise((resolve) => {
    const s = connect(proxy.port, proxy.host);
    let stage: 'greet' | 'reply' | 'open' = 'greet';
    let buf = Buffer.alloc(0);
    const fail = (m: string): void => {
      process.stderr.write(`charter-fit socks: ${m}\n`);
      s.destroy();
      resolve(1);
    };
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('error', (e) => fail(e.message));
    s.on('close', () => resolve(stage === 'open' ? 0 : 1));
    s.on('data', (d: Buffer) => {
      if (stage === 'open') return void process.stdout.write(d);
      buf = Buffer.concat([buf, d]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail('the proxy refused the greeting');
        buf = buf.subarray(2);
        stage = 'reply';
        s.write(connectRequest(host, port));
      }
      if (stage === 'reply') {
        let len: number | undefined;
        try {
          len = replyLength(buf);
        } catch (e) {
          return fail(e instanceof Error ? e.message : 'bad reply');
        }
        if (len === undefined || buf.length < len) return;
        if (buf[1] !== 0) return fail(`the proxy could not connect (code ${buf[1]})`);
        const rest = buf.subarray(len);
        stage = 'open';
        if (rest.length) process.stdout.write(rest);
        process.stdin.on('data', (c: Buffer) => s.write(c));
        process.stdin.on('end', () => s.end());
      }
    });
  });
}
