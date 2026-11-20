import type { Clock } from './ports.ts';

export const systemClock: Clock = {
  now: () => new Date(),
  nowMs: () => Date.now(),
};

export interface TestClock extends Clock {
  /** Moves time forward by the given number of milliseconds. */
  advance(ms: number): void;
  /** Jumps to an absolute instant. */
  set(at: Date | string | number): void;
}

/** A clock that only moves when told to. Default start: 2026-11-25T10:00:00.000Z. */
export function createTestClock(start: Date | string | number = '2026-11-25T10:00:00.000Z'): TestClock {
  let current = new Date(start).getTime();
  if (Number.isNaN(current)) throw new TypeError('invalid test clock start');
  return {
    now: () => new Date(current),
    nowMs: () => current,
    advance(ms) {
      current += ms;
    },
    set(at) {
      const next = new Date(at).getTime();
      if (Number.isNaN(next)) throw new TypeError('invalid test clock time');
      current = next;
    },
  };
}
