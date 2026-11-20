// Persistent values kept with the bridge storage: the 24 h device token and the item to reopen.
// The token is a bearer credential. It is read and written here only, never logged, never put in a URL.

import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';

export type StorageBridge = Pick<EvenAppBridge, 'setLocalStorage' | 'getLocalStorage'>;

const SESSION_KEY = 'agsemo.session';
const RESUME_KEY = 'agsemo.resume';

export interface StoredSession {
  token: string;
  /** Local expiry in epoch milliseconds, or null when the server gave none. */
  expiresAtMs: number | null;
}

export interface SessionStore {
  load(): Promise<StoredSession | null>;
  save(token: string, expiresAt: string | null): Promise<void>;
  clear(): Promise<void>;
  loadResume(): Promise<string | null>;
  saveResume(itemId: string | null): Promise<void>;
}

async function read(bridge: StorageBridge, key: string): Promise<string> {
  try {
    return (await bridge.getLocalStorage(key)) ?? '';
  } catch {
    return '';
  }
}

async function write(bridge: StorageBridge, key: string, value: string): Promise<void> {
  try {
    await bridge.setLocalStorage(key, value);
  } catch {
    /* storage is a convenience: the app works without it */
  }
}

export function createSessionStore(bridge: StorageBridge, nowMs: () => number): SessionStore {
  return {
    async load() {
      const raw = await read(bridge, SESSION_KEY);
      if (raw === '') return null;
      try {
        const parsed = JSON.parse(raw) as { t?: unknown; e?: unknown };
        if (typeof parsed.t !== 'string' || parsed.t === '') return null;
        const expiresAtMs = typeof parsed.e === 'number' ? parsed.e : null;
        if (expiresAtMs !== null && expiresAtMs <= nowMs()) {
          await write(bridge, SESSION_KEY, '');
          return null;
        }
        return { token: parsed.t, expiresAtMs };
      } catch {
        return null;
      }
    },
    async save(token, expiresAt) {
      const parsed = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
      await write(bridge, SESSION_KEY, JSON.stringify({ t: token, e: Number.isNaN(parsed) ? null : parsed }));
    },
    async clear() {
      await write(bridge, SESSION_KEY, '');
    },
    async loadResume() {
      const raw = await read(bridge, RESUME_KEY);
      return raw === '' ? null : raw;
    },
    async saveResume(itemId) {
      await write(bridge, RESUME_KEY, itemId ?? '');
    },
  };
}
