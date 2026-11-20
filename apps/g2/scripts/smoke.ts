import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRgbaPng, litPixels } from '../src/png.ts';

// Simulator smoke for the scaffold: startup page, one text change, one input.
// Starts a dev server and the simulator, drives them over the automation API,
// writes evidence to .smoke/ and always stops both processes.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, '.smoke');
mkdirSync(outDir, { recursive: true });

const children: ChildProcess[] = [];
const simulatorLog: string[] = [];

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

function start(command: string, args: string[]): ChildProcess {
  const child = spawn(command, args, {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RUST_LOG: 'info' },
  });
  children.push(child);
  const sink = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split('\n')) if (line.trim() !== '') simulatorLog.push(line);
  };
  child.stdout?.on('data', sink);
  child.stderr?.on('data', sink);
  return child;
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

async function screenshot(api: string, file: string): Promise<number> {
  const res = await fetch(`${api}/api/screenshot/glasses`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  writeFileSync(resolve(outDir, file), bytes);
  return litPixels(decodeRgbaPng(bytes));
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

  start('./node_modules/.bin/vite', ['--port', String(devPort), '--strictPort']);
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

  const before = await screenshot(api, 's2-before-input.png');
  await input(api, 'click');
  const afterEntries = await waitFor(
    'click handler',
    async () => {
      const entries = await consoleEntries(api);
      return entries.some((e) => e.message.includes('[agsemo] input click #1')) ? entries : undefined;
    },
    10000,
  );
  await sleep(500);
  const after = await screenshot(api, 's2-after-input.png');
  writeFileSync(resolve(outDir, 'console-after-click.json'), `${JSON.stringify(afterEntries, null, 2)}\n`);

  record('S2 glasses screenshot shows text', before > 0, `${before} lit pixels before the text change`);
  record('S2 text change visible in screenshot', after > 0 && after !== before, `${before} -> ${after} lit pixels after the text change`);
  record(
    'S3 input reaches the handler',
    afterEntries.some((e) => e.message.includes('[agsemo] input click #1')),
    'click without eventType delivered as sysEvent and classified as click',
  );

  await input(api, 'double_click');
  const exited = await waitFor(
    'double click handler',
    async () => ((await consoleEntries(api)).some((e) => e.message.includes('shutDownPageContainer(1)')) ? true : undefined),
    10000,
  );
  await sleep(500);
  record('root double click calls shutDownPageContainer(1)', exited, 'app logged the call, simulator log shows ShutDownPageContainer');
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
} finally {
  stopAll();
  await sleep(500);
  writeFileSync(resolve(outDir, 'smoke-result.json'), `${JSON.stringify({ checks }, null, 2)}\n`);
  writeFileSync(resolve(outDir, 'process-log.txt'), `${simulatorLog.join('\n')}\n`);
}
if (failed || Object.values(checks).some((c) => !c.ok) || Object.keys(checks).length === 0) process.exit(1);
