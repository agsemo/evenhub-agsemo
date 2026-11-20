import { mkdirSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server } from 'node:net';
import { dirname } from 'node:path';

export interface InstanceLock {
  /** Releases the lock and removes the socket file. */
  release(): Promise<void>;
}

export class InstanceLockError extends Error {
  constructor(lockPath: string) {
    super(`another agsemo process already uses this database (lock ${lockPath}); stop it first`);
    this.name = 'InstanceLockError';
  }
}

function listen(lockPath: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(lockPath, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

function isHeld(lockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(lockPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Makes sure one server process uses a database file. The lock is a Unix socket next to the file: only
 * a live process can hold it, so a lock left behind by a crash is detected and replaced, which a pid
 * file cannot do reliably. Startup recovery marks every SENDING step UNKNOWN, so a second process must
 * never run it against a database the first one is still writing.
 *
 * Returns null where the lock does not apply: in-memory databases, and platforms without Unix sockets.
 * A path the platform cannot use as a socket address is reported by the caller as a warning.
 */
export async function acquireInstanceLock(databasePath: string): Promise<InstanceLock | null> {
  if (databasePath === ':memory:' || process.platform === 'win32') return null;
  const lockPath = `${databasePath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

  let server: Server;
  try {
    server = await listen(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    if (await isHeld(lockPath)) throw new InstanceLockError(lockPath);
    // Nobody answers: the file is what a crashed process left behind. Taking it over.
    unlinkSync(lockPath);
    try {
      server = await listen(lockPath);
    } catch (retry) {
      if ((retry as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new InstanceLockError(lockPath);
      throw retry;
    }
  }
  server.unref();
  return {
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
