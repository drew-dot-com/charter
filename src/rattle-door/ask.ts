import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { askProgram, type Answer, type Question } from '../rattle-base/check.js';
import { DOOR_PROGRAM } from './programs.js';

/** Asks one `charter-door ask` every question in turn. Its operations are in rattle/door/src/ask.rt. */
export const askDoor = (questions: Question[], args: string[] = [], limitMs?: number): Promise<Answer[]> => askProgram(DOOR_PROGRAM, ['ask', ...args], questions, limitMs);

/** One question as JSON, and its answer: what it says, or `{ bad }` with the name of the refusal. */
export async function askJson(op: string, question: unknown, args: string[] = [], limitMs?: number): Promise<unknown> {
  const [it] = await askDoor([{ op, bytes: Buffer.from(JSON.stringify(question)) }], args, limitMs);
  return it!.ok ? JSON.parse(it!.bytes.toString()) : { bad: it!.bytes.toString() };
}

/** A `charter-door ask` that stays, for a test that does something between two questions. It is killed after `limitMs`. */
export class Asker {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private got = Buffer.alloc(0);
  private wake: () => void = () => {};
  private hasEnded = false;
  private readonly timer: NodeJS.Timeout;

  /** `before`: a program that starts it, such as strace, with its arguments. `after`: its own arguments, for calls to others. */
  constructor(limitMs = 60_000, before: string[] = [], after: string[] = []) {
    const [program, ...args] = [...before, DOOR_PROGRAM, 'ask', ...after];
    this.child = spawn(program!, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    this.timer = setTimeout(() => this.child.kill('SIGKILL'), limitMs);
    this.child.stdout.on('data', (part: Buffer) => { this.got = Buffer.concat([this.got, part]); this.wake(); });
    this.child.stdin.on('error', () => {});
    this.child.on('close', () => { this.hasEnded = true; clearTimeout(this.timer); this.wake(); });
  }

  get pid(): number {
    return this.child.pid!;
  }

  /** One question at a time: what it says, or `{ bad }`. */
  async ask(op: string, question: unknown): Promise<any> {
    const bytes = Buffer.from(JSON.stringify(question));
    const head = Buffer.alloc(5);
    head.write(op, 'latin1');
    head.writeUInt32LE(bytes.length, 1);
    this.child.stdin.write(Buffer.concat([head, bytes]));
    while (this.got.length < 5 || this.got.length < 5 + this.got.readUInt32LE(1)) {
      if (this.hasEnded) throw new Error('charter-door ask ended');
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    const end = 5 + this.got.readUInt32LE(1);
    const [isGood, text] = [this.got[0] === 0, this.got.subarray(5, end).toString()];
    this.got = this.got.subarray(end);
    return isGood ? JSON.parse(text) : { bad: text };
  }

  /** Lets it end by itself, and waits for that. */
  async end(): Promise<void> {
    this.child.stdin.end();
    while (!this.hasEnded) await new Promise<void>((resolve) => { this.wake = resolve; });
  }

  stop(): void {
    this.child.kill('SIGKILL');
  }
}
