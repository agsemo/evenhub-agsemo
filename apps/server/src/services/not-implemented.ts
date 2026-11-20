import { notImplemented } from '../../../../src/agsemo/core/errors.ts';

/**
 * A placeholder service whose every method throws ApiError NOT_IMPLEMENTED (HTTP 501).
 * Replace the factory body with the real implementation.
 */
export function notImplementedService<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      // Keep the object safe to await and to inspect.
      if (typeof property === 'symbol' || property === 'then') return undefined;
      return () => {
        throw notImplemented(`${name}.${property}`);
      };
    },
  });
}
