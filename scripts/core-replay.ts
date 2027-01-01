// Every question in a core-shadow.jsonl, asked again of the door's rule and (on x86-64 Linux) of charter-core.
// Fails (exit 1) unless both give what the file says both gave.
//
//   npx tsx scripts/core-replay.ts <core-shadow.jsonl>
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CORE_PROGRAM } from '../src/door/core-shadow.js';
import { coreRunsHere } from '../src/door/test-core.js';
import { answerText, tickVoucher } from '../src/door/tick-voucher.js';

type Line = Record<string, string> & { same?: boolean };
const lines = readFileSync(process.argv[2]!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line);
const asked = lines.filter((l) => l.price !== undefined);
const n = (l: Line, k: string): bigint => BigInt(l[k]!);
const rule = asked.map((l) => answerText(tickVoucher({ price: n(l, 'price'), amount: n(l, 'amount'), start: n(l, 'start'), charged: n(l, 'charged'), unanswered: n(l, 'unanswered') })));
const skip = coreRunsHere();
const input = asked.map((l, i) => `1 ${i} ${l.price} ${l.amount} ${l.start} ${l.charged} ${l.unanswered}\n`).join('');
// One answer line per question asked, so size the buffer to the log: the 1 MiB default
// kills charter-core (ENOBUFS) part-way through a grown log and every remaining
// question is then reported as differing.
const askedCore = skip ? undefined : spawnSync(CORE_PROGRAM, [], { input, env: {}, encoding: 'latin1', maxBuffer: asked.length * 128 + 65536 });
if (askedCore?.error) { console.log(`charter-core could not be run: ${askedCore.error.message}`); process.exit(1); }
const core = askedCore?.stdout.split('\n');
let wrong = 0;
asked.forEach((l, i) => {
  if (rule[i] === l.door && (l.core === undefined || l.core === l.door) && (!core || core[i] === `1 ${i} ${rule[i]}`)) return;
  wrong++;
  console.log(`differs: ${JSON.stringify(l)}; rule now: ${rule[i]}; charter-core now: ${core?.[i] ?? 'not run'}`);
});
const other = lines.filter((l) => ['no_answer', 'other_voucher', 'blocked'].includes(l.kind!)).length;
console.log(`${asked.length} questions, ${rule.filter((r) => r.startsWith('no')).length} refusals, ${wrong} differ, ${other} lines of trouble${skip ? `; charter-core itself not asked: ${skip}` : ''}`);
process.exit(wrong + other === 0 && asked.length > 0 ? 0 : 1);
