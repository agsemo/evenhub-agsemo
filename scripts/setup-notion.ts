import { notImplemented } from '../src/agsemo/core/errors.ts';

/** Creates the synthetic test database with the required properties. */
export async function setupNotion(_env: Record<string, string | undefined>): Promise<void> {
  throw notImplemented('setup-notion');
}

if (import.meta.main) {
  setupNotion(process.env).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
