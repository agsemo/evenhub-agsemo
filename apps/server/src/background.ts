import { isApiError } from '../../../src/agsemo/core/errors.ts';
import type { Logger } from '../../../src/agsemo/core/ports.ts';

export interface Loop {
  stop(): Promise<void>;
}

export interface LoopOptions {
  name: string;
  intervalMs: number;
  run: () => Promise<unknown> | unknown;
  logger: Logger;
}

/**
 * Runs `run` repeatedly, never overlapping itself. A NOT_IMPLEMENTED error ends the loop quietly
 * after one warning, any other error is logged and the loop continues.
 */
export function startLoop(options: LoopOptions): Loop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      current = tick();
    }, delay);
    timer.unref();
  };

  const tick = async (): Promise<void> => {
    try {
      await options.run();
    } catch (error) {
      if (isApiError(error) && error.code === 'NOT_IMPLEMENTED') {
        options.logger.warn('loop.disabled', { loop: options.name, reason: 'not implemented' });
        stopped = true;
        return;
      }
      options.logger.error('loop.error', { loop: options.name, error });
    }
    schedule(options.intervalMs);
  };

  schedule(0);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
