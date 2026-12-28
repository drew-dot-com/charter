import { readFileSync } from 'node:fs';

/** `false` where charter-core runs, else why not (a test's `skip`): Rattle builds for x86-64 Linux with AVX2 only. */
export function coreRunsHere(): false | string {
  if (process.platform !== 'linux' || process.arch !== 'x64') return 'charter-core runs on x86-64 Linux only';
  return / avx2 /.test(readFileSync('/proc/cpuinfo', 'utf8')) ? false : 'charter-core needs AVX2';
}

/**
 * charter-core's rules (kinds 1 to 13) in a few lines of JavaScript, by kind, for tests of what a service does with its answers. A kind
 * it does not have is answered `1 0 no unreadable`, as the program does. Not the program: that runs on Linux only.
 */
export const FAKE_CORE = `require('readline').createInterface({ input: process.stdin }).on('line', (l) => { /*heard*/
  const top = (1n << 64n) - 1n;
  if (l.startsWith('11 ')) {
    const [, id, before, ...hosts] = l.split(' ').map((x) => BigInt(x));
    if (before === undefined || hosts.length % 2) return process.stdout.write('1 0 no unreadable\\n');
    let risk = before;
    for (let i = 0; i < hosts.length; i += 2) if (hosts[i] > hosts[i + 1]) risk += hosts[i] - hosts[i + 1];
    return process.stdout.write('11 ' + id + (risk > top ? ' no too_big' : ' risk ' + risk) + '\\n');
  }
  if (l.startsWith('13 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 13) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, opened, interval, ticks, slept, since, wake, every, awake, now, resting, said] = n;
    const plus = (x) => (x > 0n ? x : 0n);
    let run = 0n;
    if (since && now > since) {
      if (!wake || now <= wake) run = now - since;
      else if (wake >= since) run = wake - since + (every > awake ? ((now - wake) / every) * (every - awake) + plus(((now - wake) % every) - awake) : 0n);
    }
    const saved = (slept + run) * 11n;
    const end = opened + interval * ticks + saved / 12n;
    const floor = resting && end > now ? now + (end - now) * 12n : end;
    const big = saved > top || floor > top || end > top;
    return process.stdout.write('13 ' + id + (big ? ' no too_big' : ' show ' + (said > floor ? said : floor)) + '\\n');
  }
  if (l.startsWith('12 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 5) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, credit, closed, sent] = n;
    const no = closed !== 1n ? 'open' : sent !== 0n ? 'sent' : credit === 0n ? 'nothing' : '';
    return process.stdout.write('12 ' + id + (no ? ' no ' + no : ' refund ' + credit) + '\\n');
  }
  if (l.startsWith('10 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 5) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, from, interval, rate] = n;
    const no = rate === 0n ? 'rate' : interval * rate > top || from + interval * rate > top ? 'too_big' : '';
    return process.stdout.write('10 ' + id + (no ? ' no ' + no : ' until ' + (from + interval * rate)) + '\\n');
  }
  if (l.startsWith('3 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 6) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, deposit, cap, tier, locked] = n;
    const no = locked >= deposit ? 'host' : tier + deposit > top ? 'too_big' : tier + deposit > cap ? 'cap' : '';
    return process.stdout.write('3 ' + id + (no ? ' no ' + no : ' give ' + deposit) + '\\n');
  }
  if (l.startsWith('4 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 5) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, spent, lost, cap] = n;
    return process.stdout.write('4 ' + id + (spent + lost > top ? ' no too_big' : spent + lost > cap ? ' no cap' : ' ok') + '\\n');
  }
  if (l.startsWith('9 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 5) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, balance, keep, reserve] = n;
    const held = keep + reserve;
    return process.stdout.write('9 ' + id + (held > top ? ' no too_big' : balance <= held ? ' no nothing' : ' send ' + (balance - held)) + '\\n');
  }
  if (l.startsWith('8 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 7) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, owed, left, min, balance, keep] = n;
    const amount = owed < left ? owed : left;
    const no = amount === 0n || amount < min ? 'min' : balance < keep || balance - keep < amount ? 'short' : '';
    return process.stdout.write('8 ' + id + (no ? ' no ' + no : ' pay ' + amount) + '\\n');
  }
  if (l.startsWith('7 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    if (n.length !== 5) return process.stdout.write('1 0 no unreadable\\n');
    const [, id, credit, tick, remaining] = n;
    if (tick * 24n > top) return process.stdout.write('7 ' + id + ' no too_big\\n');
    const want = tick * 24n - credit;
    const pull = credit >= tick ? 0n : remaining >= want ? want : remaining < tick - credit ? 0n : remaining;
    return process.stdout.write('7 ' + id + ' pull ' + pull + '\\n');
  }
  if (l.startsWith('5 ') || l.startsWith('6 ')) {
    const n = l.split(' ').map((x) => BigInt(x));
    const five = l.startsWith('5 ');
    if (n.length !== (five ? 6 : 5)) return process.stdout.write('1 0 no unreadable\\n');
    const steps = (...xs) => xs.reduce((p, x) => (p === undefined || p * x > top ? undefined : p * x), 1n);
    let no;
    if (five) {
      const [, , spent, live, tick, cost] = n;
      const day = steps(live, 24n, tick, 3n);
      const twice = spent + cost > top ? undefined : steps(spent + cost, 2n);
      no = live === 0n || tick === 0n ? 'input' : day === undefined || twice === undefined ? 'too_big' : twice > day ? 'cap' : '';
    } else {
      const [, , balance, hours, tick] = n;
      const have = steps(balance, 10n);
      const owe = steps(hours, tick, 11n);
      no = tick === 0n ? 'input' : have === undefined || owe === undefined ? 'too_big' : have < owe ? 'cap' : '';
    }
    return process.stdout.write(n[0] + ' ' + n[1] + (no ? ' no ' + no : ' ok') + '\\n');
  }
  if (l.startsWith('2 ')) {
    const [, id, price, elsewhere, floor, voucher, late, n, ...ends] = l.split(' ').map((x) => BigInt(x));
    if (ends.length !== Number(n) * 2) return process.stdout.write('1 0 no unreadable\\n');
    let no = late !== 0n ? 'late' : n > 8n ? 'many' : '';
    let owned = voucher > floor ? voucher - floor : 0n;
    for (let i = 0; !no && i < ends.length; i += 2) {
      const [a, b] = [ends[i], ends[i + 1]];
      if (a >= b || (i > 0 && a < ends[i - 1])) no = 'order';
      const [low, high] = [a > floor ? a : floor, b < voucher ? b : voucher];
      owned += b - a - (high > low ? high - low : 0n);
    }
    if (!no) no = elsewhere + owned >= 1n << 64n ? 'too_big' : elsewhere + owned > price ? 'price' : '';
    return process.stdout.write('2 ' + id + (no ? ' no ' + no : ' take ' + owned) + '\\n');
  }
  if (!l.startsWith('1 ')) return process.stdout.write('1 0 no unreadable\\n');
  const [, id, price, amount, start, now, unanswered] = l.split(' ').map((x) => BigInt(x));
  const no = amount <= 0n || amount > price ? 'amount' : now > (start > unanswered ? start : unanswered) ? 'charged' : now + amount >= 1n << 64n ? 'too_big' : '';
  process.stdout.write('1 ' + id + (no ? ' no ' + no : ' sign ' + (now + amount)) + '\\n');
})`;

/** A small seeded generator (mulberry32): `below(n)` is 0 to n - 1, and a failing run is replayed from its seed. */
export function seeded(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n);
  };
}

export const nodeProgram = (script: string): { program: string; args: string[] } => ({ program: process.execPath, args: ['-e', script] });
