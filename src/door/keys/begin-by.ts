// The queue of a host for a tick that has to begin by a time: the door that asks for it does not wait for longer.
import { DeadlinePassedError } from '../../errors.js';
import { HostQueue } from '../host-queue.js';

/** The longest that a timer waits. One set for longer fires at once. */
const MOST_MS = 2 ** 31 - 1;

/** `queue`, but a call whose turn has not come at `by` (epoch ms) is refused then with DeadlinePassedError, and does not run when its turn comes. */
export class BeginBy extends HostQueue {
  constructor(private readonly queue: HostQueue, private readonly by: number) {
    super();
  }

  override run<T>(hostId: string, deadline: number | undefined, fn: () => Promise<T>, now: () => number = Date.now): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let is: 'waiting' | 'begun' | 'refused' = 'waiting';
      const left = Math.max(0, this.by - now());
      const timer = left > MOST_MS ? undefined : setTimeout(() => {
        if (is !== 'waiting') return;
        is = 'refused';
        reject(new DeadlinePassedError());
      }, left);
      const begin = (): Promise<T> => {
        if (is === 'refused' || now() > this.by) throw new DeadlinePassedError();
        is = 'begun';
        return fn();
      };
      this.queue.run(hostId, deadline, begin, now).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
}
