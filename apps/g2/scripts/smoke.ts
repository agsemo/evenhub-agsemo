import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRgbaPng, litPixels } from '../src/png.ts';

// Simulator smoke for the scaffold: startup page, one text change, one input.
// Starts a dev server and the simulator, drives them over the automation API,
// writes evidence to .smoke/ and always stops both processes.
//
// The app is pointed at a small local stand-in for the pairing endpoint. It refuses the first request,
// so the glasses show the offline text. After it is switched to answer, one click on the glasses ("Click:
// try again") makes the app ask again and the text changes to the pairing code. That is the one-line text
// change of S2 and the input of S3. No real server and no external service is involved, and the
// microphone is never opened.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, '.smoke');
mkdirSync(outDir, { recursive: true });

let automationApi: string | null = null;
const children: ChildProcess[] = [];
const simulatorLog: string[] = [];
const stubs: Server[] = [];

function stopAll(): void {
  for (const child of children) {
    if (child.pid === undefined || child.exitCode !== null) continue;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}
process.on('exit', stopAll);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopAll();
    process.exit(130);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function start(command: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn(command, args, {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RUST_LOG: 'info', ...env },
  });
  children.push(child);
  const sink = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split('\n')) if (line.trim() !== '') simulatorLog.push(line);
  };
  child.stdout?.on('data', sink);
  child.stderr?.on('data', sink);
  return child;
}

interface PairingStub {
  base: string;
  /** From now on the stub answers pairing requests. */
  open(): void;
  requests(): number;
}

async function startPairingStub(): Promise<PairingStub> {
  let answering = false;
  let requests = 0;
  const server = createHttpServer((req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type, if-none-match',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    req.resume();
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && path === '/v1/pairing/sessions') {
      requests += 1;
      if (!answering) {
        send(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'not ready' } });
        return;
      }
      send(201, {
        sessionId: 'smoke-session',
        code: 'SMOKE234',
        pollSecret: 'smoke-poll-secret-not-real',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        pollIntervalMs: 2000,
      });
      return;
    }
    if (req.method === 'GET' && path.startsWith('/v1/pairing/sessions/')) {
      send(200, { status: 'PENDING', token: null, tokenExpiresAt: null });
      return;
    }
    send(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  });
  stubs.push(server);
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, open: () => void (answering = true), requests: () => requests };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(label: string, probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {
      /* not ready yet */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface ConsoleEntry {
  id: number;
  level: string;
  message: string;
}

async function consoleEntries(api: string): Promise<ConsoleEntry[]> {
  const res = await fetch(`${api}/api/console`);
  return ((await res.json()) as { entries: ConsoleEntry[] }).entries;
}

interface Shot {
  lit: number;
  pixels: Uint8Array;
}

async function screenshot(api: string, file: string): Promise<Shot> {
  const res = await fetch(`${api}/api/screenshot/glasses`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  writeFileSync(resolve(outDir, file), bytes);
  const decoded = decodeRgbaPng(bytes);
  return { lit: litPixels(decoded), pixels: decoded.data };
}

function differingPixels(a: Shot, b: Shot): number {
  let count = 0;
  for (let i = 0; i + 3 < Math.max(a.pixels.length, b.pixels.length); i += 4) {
    for (let k = 0; k < 4; k += 1) {
      if (a.pixels[i + k] !== b.pixels[i + k]) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

async function input(api: string, action: string): Promise<void> {
  const res = await fetch(`${api}/api/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(`input ${action} failed with ${res.status}`);
}

const checks: Record<string, { ok: boolean; detail: string }> = {};
function record(id: string, ok: boolean, detail: string): void {
  checks[id] = { ok, detail };
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
}

async function main(): Promise<void> {
  const devPort = await freePort();
  const autoPort = await freePort();
  const api = `http://127.0.0.1:${autoPort}`;
  automationApi = api;

  const stub = await startPairingStub();

  start('./node_modules/.bin/vite', ['--port', String(devPort), '--strictPort'], { AGSEMO_API_BASE: stub.base });
  await waitFor('dev server', async () => ((await fetch(`http://localhost:${devPort}/`)).ok ? true : undefined), 20000);

  start('./node_modules/.bin/evenhub-simulator', [`http://localhost:${devPort}`, '--automation-port', String(autoPort)]);
  await waitFor('automation server', async () => ((await (await fetch(`${api}/api/ping`)).text()).trim() === 'pong' ? true : undefined), 30000);

  const ready = await waitFor(
    'app ready',
    async () => {
      const entries = await consoleEntries(api);
      return entries.some((e) => e.message.includes('[agsemo] app ready')) ? entries : undefined;
    },
    30000,
  );
  writeFileSync(resolve(outDir, 'console-boot.json'), `${JSON.stringify(ready, null, 2)}\n`);

  record(
    'S1 createStartUpPageContainer returns 0',
    ready.some((e) => e.message.includes('createStartUpPageContainer result=0')),
    'console line "createStartUpPageContainer result=0"',
  );

  // The app is offline: its first pairing request was refused by the stand-in.
  await waitFor('first pairing request', async () => (stub.requests() >= 1 ? true : undefined), 10000);
  await sleep(1000);
  const before = await screenshot(api, 's2-before-input.png');
  const requestsBefore = stub.requests();
  stub.open();
  await input(api, 'click');
  const afterEntries = await waitFor(
    'click handler',
    async () => {
      const entries = await consoleEntries(api);
      return entries.some((e) => /\[agsemo\] input click via .+ view=\d+ state=\d+/.test(e.message)) ? entries : undefined;
    },
    10000,
  );
  // The text changes when the pairing code arrives.
  const after = await waitFor(
    'text change after the click',
    async () => {
      const shot = await screenshot(api, 's2-after-input.png');
      return differingPixels(before, shot) > 0 ? shot : undefined;
    },
    10000,
  );
  writeFileSync(resolve(outDir, 'console-after-click.json'), `${JSON.stringify(afterEntries, null, 2)}\n`);

  record('S2 glasses screenshot shows text', before.lit > 0 && stub.requests() >= 1, `${before.lit} lit pixels on the offline pairing screen (the first pairing request was refused)`);
  record(
    'S2 text change visible in screenshot',
    after.lit > 0 && differingPixels(before, after) > 0,
    `${before.lit} -> ${after.lit} lit pixels, ${differingPixels(before, after)} pixels differ after the text change`,
  );
  const clickLine = afterEntries.find((e) => /\[agsemo\] input click via /.test(e.message));
  record(
    'S3 input reaches the handler',
    clickLine !== undefined && stub.requests() > requestsBefore,
    `app logged "${clickLine?.message.replace('[agsemo] ', '') ?? 'nothing'}" and asked for a new pairing code`,
  );

  await input(api, 'double_click');
  const exited = await waitFor(
    'double click handler',
    async () => ((await consoleEntries(api)).some((e) => e.message.includes('[agsemo] effect shutdown')) ? true : undefined),
    10000,
  );
  await sleep(500);
  record('double click on the pairing screen asks the host to exit', exited, 'app logged "effect shutdown" (shutDownPageContainer(1))');
  record(
    'simulator received ShutDownPageContainer',
    simulatorLog.some((line) => line.includes('ShutDownPageContainer')),
    'simulator stdout',
  );
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`smoke aborted: ${error instanceof Error ? error.message : String(error)}`);
  if (automationApi !== null) {
    try {
      writeFileSync(resolve(outDir, 'console-failure.json'), `${JSON.stringify(await consoleEntries(automationApi), null, 2)}\n`);
    } catch {
      /* the simulator is gone */
    }
  }
} finally {
  stopAll();
  await sleep(500);
  for (const server of stubs) {
    server.closeAllConnections();
    server.close();
  }
  writeFileSync(resolve(outDir, 'smoke-result.json'), `${JSON.stringify({ checks }, null, 2)}\n`);
  writeFileSync(resolve(outDir, 'process-log.txt'), `${simulatorLog.join('\n')}\n`);
}
if (failed || Object.values(checks).some((c) => !c.ok) || Object.keys(checks).length === 0) process.exit(1);
