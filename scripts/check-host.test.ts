import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createTestClock } from '../src/agsemo/core/clock.ts';
import { TEST_ORIGIN, startTestServer } from '../apps/server/src/testing.ts';
import { createTlsProbe, main, runChecks, validateApiBase } from './check-host.ts';
import type { BootInfo, CheckOptions, CliIo, TlsProbe } from './check-host.ts';

const FOREIGN = 'https://agsemo-check-foreign.invalid';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-check-host-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function run(argv: string[], io: Partial<CliIo> = {}, env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, env, { write: (line) => void lines.push(line), clock: createTestClock('2026-11-25T10:00:00.000Z'), commit: () => null, ...io });
  return { code, out: lines.join('\n') };
}

async function appServer(env: Record<string, string> = {}) {
  const server = await startTestServer({ env });
  cleanups.push(() => server.close());
  return server;
}

/** A plain HTTP server with a scripted answer, to simulate a misconfigured deployment. */
async function scripted(handler: Parameters<typeof createHttpServer>[1]): Promise<{ baseUrl: string; server: Server }> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test('#8 AC1 AC2 AC3 a correctly deployed server passes every network check and prints the evidence blocks', async () => {
  const server = await appServer();
  const { code, out } = await run(['check', '--api-base', server.baseUrl, '--origin', TEST_ORIGIN, '--insecure-local']);
  assert.equal(code, 0, out);
  for (const name of ['root', 'healthz', 'preflight', 'authorized-request', 'foreign-preflight', 'foreign-request']) {
    assert.match(out, new RegExp(`PASS  ${name}:`), name);
  }
  assert.match(out, /SKIP  tls: not checked: plain http on a loopback address/);
  assert.match(out, /GET \/healthz 200, JSON, fields status, time, no secret-shaped content/);
  assert.match(out, new RegExp(`OPTIONS from ${TEST_ORIGIN}: 204, allow-origin ${TEST_ORIGIN}`));
  assert.match(out, /401 UNAUTHORIZED, readable by that origin/);
  assert.match(out, new RegExp(`OPTIONS from ${FOREIGN}: 403 FORBIDDEN_ORIGIN, no CORS headers`));
  assert.match(out, /----- paste into issue #4 \(HOST-PREP\) -----/);
  assert.match(out, /----- paste into issue #8 \(HOST-LIVE, server side of S5\) -----/);
  assert.match(out, /S5 server-side checks passed/);
  assert.match(out, /date: 2026-11-25 \(UTC\), commit: unset/);
  assert.match(out, /B6: stays open until the Telegram webhook check of issue #14/);
  assert.match(out, /Attach a screenshot of the console/);
  assert.ok(!out.includes('Bearer'), 'the evidence must not carry the probe header');
});

test('#8 AC3 an origin that is not on the allowlist fails the preflight and says what to change', async () => {
  const server = await appServer({ ALLOWLISTED_ORIGINS: 'https://another.example.test' });
  const { code, out } = await run(['check', '--api-base', server.baseUrl, '--origin', TEST_ORIGIN, '--insecure-local']);
  assert.equal(code, 1);
  assert.match(out, /FAIL  preflight: OPTIONS from https:\/\/app\.example\.test: status 403, expected 204; allow-origin is missing/);
  assert.match(out, /Put exactly this origin into ALLOWLISTED_ORIGINS and restart the server/);
  assert.match(out, /FAIL  authorized-request:.*allow-origin is missing/);
  assert.match(out, /S5 server-side checks FAILED: preflight, authorized-request/);
  // The foreign-origin tests still pass: this deployment refuses strangers, it just refuses the owner too.
  assert.match(out, /PASS  foreign-preflight/);
});

test('#8 AC3 a server that reflects any origin fails the foreign-origin checks', async () => {
  const lax = await scripted((req, res) => {
    const origin = req.headers.origin ?? '';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return void res.end();
    }
    res.writeHead(req.url === '/healthz' ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(req.url === '/healthz' ? '{"status":"ok","time":"x"}' : '{"error":{"code":"UNAUTHORIZED","message":"no"}}');
  });
  const { code, out } = await run(['check', '--api-base', lax.baseUrl, '--origin', TEST_ORIGIN, '--insecure-local']);
  assert.equal(code, 1);
  assert.match(out, /PASS  preflight/);
  assert.match(out, /FAIL  foreign-preflight: .*status 204, expected 403/);
  assert.match(out, /FAIL  foreign-request: .*the foreign origin is not refused/);
});

test('#8 AC1 a /healthz body with extra fields or a secret-shaped value fails', async () => {
  const token = `${'7'.repeat(10)}:${'A'.repeat(35)}`;
  const leaky = await scripted((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', time: 'x', telegram: token }));
  });
  const { out } = await run(['check', '--api-base', leaky.baseUrl, '--origin', TEST_ORIGIN, '--insecure-local']);
  assert.match(out, /FAIL  healthz: GET \/healthz: unexpected fields: telegram; the body looks like it holds a secret \(Telegram bot token\)/);
  assert.equal(out.includes(token), false, 'the leaked value must not be repeated');
});

test('#4 --prep-only checks TLS and that something answers, with no product code and no origin needed', async () => {
  const bareProxy = await scripted((_req, res) => {
    res.writeHead(502);
    res.end('Bad Gateway');
  });
  const { code, out } = await run(['check', '--api-base', bareProxy.baseUrl, '--prep-only', '--insecure-local']);
  assert.equal(code, 0, out);
  assert.match(out, /HEAD \/ answered HTTP 502 \(Caddy is up, no product code behind it yet: expected before HOST-LIVE\)/);
  assert.match(out, /----- paste into issue #4 \(HOST-PREP\) -----/);
  // Plain http skips the TLS check, so the block must not read as done.
  assert.match(out, /HOST-PREP NOT DONE, TLS was not checked/);
  assert.match(out, /status: HOST-PREP NOT done \(TLS was not checked/);
  assert.doesNotMatch(out, /status: .*HOST-PREP is done/);
  assert.doesNotMatch(out, /issue #8/);
  assert.doesNotMatch(out, /healthz|preflight/);
});

test('#4 AC1 over https: days to expiry come from the injected clock, an untrusted or expiring certificate fails', async () => {
  const server = await appServer();
  const routed: typeof fetch = (input, init) => fetch(String(input).replace('https://api.example.test', server.baseUrl), init);
  const clock = createTestClock('2026-11-25T10:00:00.000Z');
  const probe = (result: Partial<Awaited<ReturnType<TlsProbe>>>): TlsProbe => async () => ({
    authorized: true,
    error: null,
    validTo: new Date('2027-02-10T12:00:00.000Z'),
    issuer: "Let's Encrypt",
    subject: 'api.example.test',
    protocol: 'TLSv1.3',
    ...result,
  });
  const base = ['check', '--api-base', 'https://api.example.test', '--origin', TEST_ORIGIN];

  const good = await run(base, { fetch: routed, tlsProbe: probe({}), clock });
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /PASS  tls: trusted, TLSv1\.3, issuer Let's Encrypt, valid until 2027-02-10 \(77 days\)/);
  assert.match(good.out, /PUBLIC_API_BASE=https:\/\/api\.example\.test/);
  // The status never claims done before the reboot check: it names that as the remaining step.
  assert.match(good.out, /status: network checks passed\. HOST-PREP is done once the reboot check above passes\./);

  const untrusted = await run(base, { fetch: routed, tlsProbe: probe({ authorized: false, error: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), clock });
  assert.equal(untrusted.code, 1);
  assert.match(untrusted.out, /FAIL  tls: certificate not trusted: DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.match(untrusted.out, /HOST-PREP NOT DONE, failed: tls/);
  assert.match(untrusted.out, /status: HOST-PREP NOT done \(failed: tls\)/);
  assert.doesNotMatch(untrusted.out, /HOST-PREP is done/);

  const expiring = await run(base, { fetch: routed, tlsProbe: probe({ validTo: new Date('2026-11-28T10:00:00.000Z') }), clock });
  assert.equal(expiring.code, 1);
  assert.match(expiring.out, /\(3 days\): fewer than 7 days left/);
  assert.equal((await run([...base, '--min-days', '2'], { fetch: routed, tlsProbe: probe({ validTo: new Date('2026-11-28T10:00:00.000Z') }), clock })).code, 0);

  const expired = await run(base, { fetch: routed, tlsProbe: probe({ authorized: false, error: 'CERT_HAS_EXPIRED' }), clock });
  assert.match(expired.out, /CERT_HAS_EXPIRED/);
});

test('#4 a server that never answers fails each check with a timeout and does not hang', async () => {
  const silent = await scripted(() => {});
  const started = Date.now();
  const { code, out } = await run(['check', '--api-base', silent.baseUrl, '--origin', TEST_ORIGIN, '--insecure-local', '--timeout-ms', '150']);
  assert.equal(code, 1);
  assert.match(out, /FAIL  healthz: GET \/healthz did not complete \(timed out\)/);
  assert.match(out, /FAIL  root: HEAD \/ did not complete \(timed out\)/);
  assert.ok(Date.now() - started < 5000);
});

test('#4 the real TLS probe reports an untrusted certificate, and a trusted one with its expiry', async (t) => {
  const dir = tempDir();
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '30', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
      { stdio: 'ignore' },
    );
  } catch {
    t.skip('openssl is not available to create a test certificate');
    return;
  }
  const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => void res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;

  const untrusted = await createTlsProbe()('127.0.0.1', port, 3000);
  assert.equal(untrusted.authorized, false);
  assert.match(untrusted.error ?? '', /SELF_SIGNED|UNABLE_TO_VERIFY/);
  assert.ok(untrusted.validTo !== null, 'the expiry is readable even when the chain is refused');

  const trusted = await createTlsProbe({ ca: readFileSync(cert) })('127.0.0.1', port, 3000);
  assert.equal(trusted.authorized, true, trusted.error ?? '');
  assert.match(trusted.protocol ?? '', /^TLSv1\.[23]$/);
  const days = (trusted.validTo!.getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 28 && days < 31, `days ${days}`);

  const refused = await createTlsProbe()('127.0.0.1', 1, 1000);
  assert.equal(refused.authorized, false);
  assert.ok(refused.error);
});

test('#8 usage: the transport and origin flags are validated before any request', async () => {
  assert.throws(() => validateApiBase('http://api.example.test', false), /must use https/);
  assert.throws(() => validateApiBase('http://127.0.0.1:8787', false), /Plain http is allowed only with --insecure-local/);
  assert.throws(() => validateApiBase('http://api.example.test', true), /loopback/);
  assert.throws(() => validateApiBase('https://api.example.test', true), /loopback/);
  assert.throws(() => validateApiBase('https://api.example.test/v1', false), /origin only/);
  assert.equal(validateApiBase('http://127.0.0.1:8787', true).port, '8787');
  assert.equal(validateApiBase('http://localhost:8787', true).hostname, 'localhost');

  const never: typeof fetch = () => {
    throw new Error('no request expected');
  };
  const cases: [string[], Record<string, string>, RegExp][] = [
    [['check'], {}, /--api-base is required/],
    [['check', '--api-base', 'https://api.example.test'], {}, /--origin is required/],
    [['check', '--api-base', 'https://api.example.test', '--origin', 'https://app.example.test/path'], {}, /exact origin/],
    [['check', '--api-base', 'https://api.example.test', '--origin', 'https://*.example.test'], {}, /exact origin/],
    [['check', '--api-base', 'https://api.example.test', '--origin', 'https://a.example.test', '--foreign-origin', 'https://a.example.test'], {}, /must differ/],
    [['check', '--api-base', 'https://api.example.test', '--origin', 'https://a.example.test', '--min-days', 'x'], {}, /--min-days must be an integer/],
    [['check', '--api-base', 'https://api.example.test', '--token', 'x'], {}, /unknown argument: --token/],
    [['marker'], {}, /marker needs an action/],
    [['marker', 'write'], {}, /--dir is required/],
    [['marker', 'write', '--dir', '/x', '--file', '../escape'], {}, /plain file name/],
    [['launch'], {}, /unknown command: launch/],
    [[], {}, /a command is required/],
  ];
  for (const [argv, env, pattern] of cases) {
    const result = await run(argv, { fetch: never }, env);
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.out, pattern);
  }
});

test('#8 PUBLIC_API_BASE and the first ALLOWLISTED_ORIGINS entry are the defaults', async () => {
  const server = await appServer();
  const { code, out } = await run(['check', '--insecure-local'], {}, { PUBLIC_API_BASE: server.baseUrl, ALLOWLISTED_ORIGINS: `${TEST_ORIGIN}, https://second.example.test` });
  assert.equal(code, 0, out);
  assert.match(out, new RegExp(`allowed origin tested: ${TEST_ORIGIN}`));
});

test('#8 runChecks never throws for an unreachable host: it reports failures', async () => {
  const options: CheckOptions = {
    apiBase: 'http://127.0.0.1:1',
    origin: TEST_ORIGIN,
    foreignOrigin: FOREIGN,
    insecureLocal: true,
    prepOnly: false,
    minDays: 7,
    timeoutMs: 1000,
    commit: null,
  };
  const report = await runChecks(options, { clock: createTestClock(), fetch, tlsProbe: createTlsProbe() });
  assert.equal(report.ok, false);
  assert.ok(report.results.filter((result) => !result.ok && !result.skipped).length >= 5);
});

// ---------------------------------------------------------------------------
// marker
// ---------------------------------------------------------------------------

const BOOT_A: BootInfo = { bootId: '11111111-aaaa-bbbb-cccc-111111111111', bootTimeMs: Date.parse('2026-11-20T08:00:00.000Z') };
const BOOT_B: BootInfo = { bootId: '22222222-aaaa-bbbb-cccc-222222222222', bootTimeMs: Date.parse('2026-11-25T11:00:00.000Z') };
const DEVICES = (path: string): number => (path === '/' ? 1 : 2);

test('#4 AC2 the marker is written, survives the reboot and is verified against a new boot', async () => {
  const dir = tempDir();
  const flags = ['--dir', dir];
  const written = await run(['marker', 'write', ...flags], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(written.code, 0, written.out);
  assert.match(written.out, /before reboot: marker [0-9a-f]{16} written 2026-11-25T10:00:00\.000Z, boot 11111111\.\.\./);
  const content = readFileSync(join(dir, '.reboot-marker'), 'utf8');
  assert.match(content, /^agsemo-reboot-marker v1\nid: [0-9a-f]{16}\n/);

  const verified = await run(['marker', 'verify', ...flags], { boot: () => BOOT_B, deviceOf: DEVICES, clock: createTestClock('2026-11-25T11:05:00.000Z') });
  assert.equal(verified.code, 0, verified.out);
  assert.match(verified.out, /PASS  marker [0-9a-f]{16} is intact/);
  assert.match(verified.out, /after reboot:  marker [0-9a-f]{16} read 2026-11-25T11:05:00\.000Z, boot 22222222\.\.\./);
  assert.match(verified.out, /PASS  a reboot happened between the two readings/);
  assert.equal(verified.out.includes(BOOT_B.bootId!), false, 'the full boot id is not printed');
});

test('#4 AC2 verify before any reboot fails, unless the command itself is being tested', async () => {
  const dir = tempDir();
  await run(['marker', 'write', '--dir', dir], { boot: () => BOOT_A, deviceOf: DEVICES });
  const same = await run(['marker', 'verify', '--dir', dir], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(same.code, 1);
  assert.match(same.out, /has not rebooted since it was written \(same boot\)/);
  const allowed = await run(['marker', 'verify', '--dir', dir, '--allow-same-boot'], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(allowed.code, 0);
  assert.match(allowed.out, /NOTE {2}same boot/);
});

test('#4 AC2 without a boot id the boot time from the uptime decides', async () => {
  const dir = tempDir();
  const noId = (bootTimeMs: number): BootInfo => ({ bootId: null, bootTimeMs });
  await run(['marker', 'write', '--dir', dir], { boot: () => noId(Date.parse('2026-11-20T08:00:00.000Z')), deviceOf: DEVICES });
  assert.equal((await run(['marker', 'verify', '--dir', dir], { boot: () => noId(Date.parse('2026-11-20T08:00:30.000Z')), deviceOf: DEVICES })).code, 1);
  assert.equal((await run(['marker', 'verify', '--dir', dir], { boot: () => noId(Date.parse('2026-11-25T11:00:00.000Z')), deviceOf: DEVICES })).code, 0);
});

test('#4 AC2 a missing, damaged or foreign marker fails, and an existing marker is not overwritten without --force', async () => {
  const dir = tempDir();
  const missing = await run(['marker', 'verify', '--dir', dir], { boot: () => BOOT_B, deviceOf: DEVICES });
  assert.equal(missing.code, 1);
  assert.match(missing.out, /is missing\. The volume was not mounted/);

  await run(['marker', 'write', '--dir', dir], { boot: () => BOOT_A, deviceOf: DEVICES });
  const again = await run(['marker', 'write', '--dir', dir], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(again.code, 1);
  assert.match(again.out, /already exists/);
  const forced = await run(['marker', 'write', '--dir', dir, '--force'], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(forced.code, 0);

  writeFileSync(join(dir, '.reboot-marker'), 'edited by hand\n');
  const damaged = await run(['marker', 'verify', '--dir', dir], { boot: () => BOOT_B, deviceOf: DEVICES });
  assert.equal(damaged.code, 1);
  assert.match(damaged.out, /not a valid marker/);
});

test('#4 AC2 the marker is refused on the root disk, so it cannot pass without the volume', async () => {
  const dir = tempDir();
  const onRoot = await run(['marker', 'write', '--dir', dir], { boot: () => BOOT_A, deviceOf: () => 1 });
  assert.equal(onRoot.code, 1);
  assert.match(onRoot.out, /same device as \/: the persistent volume is not mounted there/);
  const skipped = await run(['marker', 'write', '--dir', dir, '--no-mount-check'], { boot: () => BOOT_A, deviceOf: () => 1 });
  assert.equal(skipped.code, 0);
  const absent = await run(['marker', 'write', '--dir', join(dir, 'missing')], { boot: () => BOOT_A, deviceOf: DEVICES });
  assert.equal(absent.code, 1);
  assert.match(absent.out, /does not exist/);
  // The real device comparison runs without a stub and treats the root directory as the root disk.
  const real = await run(['marker', 'write', '--dir', '/']);
  assert.equal(real.code, 1);
  assert.match(real.out, /same device as \//);
});

test('#4 a block with a failed check never ends in a done status, and a refused connection names its code', async () => {
  const closed = await scripted(() => {});
  const url = closed.baseUrl;
  closed.server.closeAllConnections();
  await new Promise<void>((resolve) => closed.server.close(() => resolve()));
  const { code, out } = await run(['check', '--api-base', url, '--prep-only', '--insecure-local', '--timeout-ms', '500']);
  assert.equal(code, 1);
  assert.match(out, /HOST-PREP NOT DONE, failed: root/);
  assert.match(out, /status: HOST-PREP NOT done/);
  assert.doesNotMatch(out, /HOST-PREP is done/);
  assert.match(out, /HEAD \/ did not complete \(ECONNREFUSED\)/);
});

test('#4 AC2 the marker is never written through a symbolic link planted at its path', async () => {
  const dir = tempDir();
  const victim = join(tempDir(), 'victim.txt');
  writeFileSync(victim, 'keep me\n');
  symlinkSync(victim, join(dir, '.reboot-marker'));
  for (const extra of [[], ['--force']]) {
    const result = await run(['marker', 'write', '--dir', dir, ...extra], { boot: () => BOOT_A, deviceOf: DEVICES });
    assert.equal(result.code, 1, extra.join(' '));
    assert.match(result.out, /is a symbolic link/);
    assert.equal(readFileSync(victim, 'utf8'), 'keep me\n');
    assert.ok(lstatSync(join(dir, '.reboot-marker')).isSymbolicLink());
  }
  const verified = await run(['marker', 'verify', '--dir', dir], { boot: () => BOOT_B, deviceOf: DEVICES });
  assert.equal(verified.code, 1);
  assert.match(verified.out, /symbolic link, not a marker file/);
});
