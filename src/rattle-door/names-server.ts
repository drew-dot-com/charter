import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import type { TestContext } from 'node:test';

const TYPES = { A: 1, CNAME: 5, AAAA: 28 } as const;

export interface Asked {
  name: string;
  type: 'A' | 'AAAA' | string;
  id: number;
  /** The port that it came from. */
  from: number;
  isTcp: boolean;
  /** The question's own bytes, for an answer that is not in form. */
  message: Buffer;
}
/** The addresses of the type that was asked for, an alias before them, a code of the DNS, the bytes of a whole answer, or nothing at all. */
export type Said = { addresses?: string[]; aliases?: [name: string, to: string][]; owner?: string; code?: number; isCut?: boolean; raw?: Buffer[] } | 'silent';

const labels = (name: string): Buffer => Buffer.concat([...name.split('.').filter((it) => it).map((it) => Buffer.concat([Buffer.from([it.length]), Buffer.from(it, 'latin1')])), Buffer.from([0])]);

function address(text: string): Buffer {
  if (!text.includes(':')) return Buffer.from(text.split('.').map(Number));
  const [first = '', last] = text.split('::');
  const words = (part: string | undefined): number[] => (part ? part.split(':').map((it) => parseInt(it, 16)) : []);
  const [a, b] = [words(first), words(last)];
  return Buffer.concat([...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b].map((it) => Buffer.from([it >> 8, it & 255])));
}

function record(name: string, type: number, data: Buffer): Buffer {
  const fields = Buffer.alloc(10);
  fields.writeUInt16BE(type, 0);
  fields.writeUInt16BE(1, 2);
  fields.writeUInt32BE(0, 4);
  fields.writeUInt16BE(data.length, 8);
  return Buffer.concat([labels(name), fields, data]);
}

/** The answer to a question. */
export function answer(asked: Asked, said: Exclude<Said, 'silent'>): Buffer {
  const { addresses = [], aliases = [], owner = asked.name, code = 0, isCut = false } = said;
  const type = TYPES[asked.type as 'A'];
  const records = [
    ...aliases.map(([name, to]) => record(name, TYPES.CNAME, labels(to))),
    ...addresses.filter((it) => it.includes(':') === (asked.type === 'AAAA')).map((it) => record(owner, type, address(it))),
  ];
  const head = Buffer.from(asked.message.subarray(0, 12));
  head.writeUInt16BE(0x8180 | (isCut ? 0x200 : 0) | code, 2);
  head.writeUInt16BE(isCut ? 0 : records.length, 6);
  return Buffer.concat([head, asked.message.subarray(12), ...(isCut ? [] : records)]);
}

function read(message: Buffer, from: number, isTcp: boolean): Asked {
  const parts: string[] = [];
  let at = 12;
  for (let size = message[at]!; size > 0; size = message[at]!) {
    parts.push(message.toString('latin1', at + 1, at + 1 + size));
    at += size + 1;
  }
  const type = message.readUInt16BE(at + 1);
  return { name: parts.join('.'), type: type === 1 ? 'A' : type === 28 ? 'AAAA' : String(type), id: message.readUInt16BE(0), from, isTcp, message };
}

/** A name service on 127.0.0.1, over UDP and TCP, that says to each question what `say` does. */
export async function nameServer(t: Pick<TestContext, 'after'>, say: (asked: Asked) => Said): Promise<{ at: string; asked: Asked[] }> {
  const asked: Asked[] = [];
  const said = (message: Buffer, from: number, isTcp: boolean): Buffer[] => {
    const it = read(message, from, isTcp);
    asked.push(it);
    const what = say(it);
    return what === 'silent' ? [] : (what.raw ?? [answer(it, what)]);
  };
  const talk = (socket: Socket): void => {
    socket.on('error', () => {});
    let came = Buffer.alloc(0);
    socket.on('data', (part: Buffer) => {
      came = Buffer.concat([came, part]);
      if (came.length < 2 || came.length < 2 + came.readUInt16BE(0)) return;
      for (const it of said(came.subarray(2), socket.remotePort!, true)) socket.write(Buffer.concat([Buffer.from([it.length >> 8, it.length & 255]), it]));
    });
  };
  for (let tries = 0; ; tries++) {
    const tcp = createServer(talk).listen(0, '127.0.0.1');
    await once(tcp, 'listening');
    const { port } = tcp.address() as AddressInfo;
    const udp = createSocket('udp4', (message, { port: from }) => { for (const it of said(message, from, false)) udp.send(it, from, '127.0.0.1'); });
    try {
      udp.bind(port, '127.0.0.1');
      await once(udp, 'listening');
      t.after(() => { udp.close(); tcp.close(); });
      return { at: `127.0.0.1:${port}`, asked };
    } catch (e) {
      // A port that is free for TCP may be taken for UDP. Neither stays open: a test file does not end while one is.
      udp.close();
      tcp.close();
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || tries === 5) throw e;
    }
  }
}
