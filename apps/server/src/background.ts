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
 * Runs `run` repeatedly, never overlapping itself. An error is logged and the loop continues.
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
