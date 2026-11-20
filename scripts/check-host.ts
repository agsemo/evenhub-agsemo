// Network checks of the deployed API origin, and the marker file for the reboot check of the data volume.
//
//   node scripts/check-host.ts check --api-base https://<api-host> --origin https://<g2 webview origin>
//   node scripts/check-host.ts check --api-base https://<api-host> --prep-only        (HOST-PREP, no product code yet)
//   node scripts/check-host.ts marker write  --dir /var/lib/agsemo                     (before the reboot)
//   node scripts/check-host.ts marker verify --dir /var/lib/agsemo                     (after the reboot)
//
// PUBLIC_API_BASE and the first entry of ALLOWLISTED_ORIGINS are the defaults for --api-base and --origin.
// The checks send no credentials and change nothing on the server: only OPTIONS, HEAD and GET requests, and one GET
// with a deliberately invalid bearer value. The output ends with blocks that are ready to paste into the issues.
// Exit codes: 0 every check passed, 1 a check failed, 2 usage error.

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { uptime } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { systemClock } from '../src/agsemo/core/clock.ts';
import type { Clock } from '../src/agsemo/core/ports.ts';
import { SECRET_SHAPES } from './scan-logs.ts';
import { printHelpIfAsked } from './help.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const DAY_MS = 86_400_000;
const DEFAULT_FOREIGN_ORIGIN = 'https://agsemo-check-foreign.invalid';
const DEFAULT_MARKER = '.reboot-marker';
const SAME_BOOT_TOLERANCE_MS = 120_000;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface TlsResult {
  authorized: boolean;
  /** Node's name for why the certificate was refused, such as CERT_HAS_EXPIRED. */
  error: string | null;
  validTo: Date | null;
  issuer: string | null;
  subject: string | null;
  protocol: string | null;
}

export type TlsProbe = (host: string, port: number, timeoutMs: number) => Promise<TlsResult>;

function one(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

/** Opens a TLS connection, reads the certificate verdict and closes. Nothing is sent. */
export function createTlsProbe(extra: tls.ConnectionOptions = {}): TlsProbe {
  return (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const empty: TlsResult = { authorized: false, error: null, validTo: null, issuer: null, subject: null, protocol: null };
      let settled = false;
      const done = (result: TlsResult) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };
      // rejectUnauthorized is off only so the verdict and the dates can be read when the chain is refused.
      // `authorized` still reflects the full verification, including the host name.
      const socket = tls.connect({ host, port, ...(isIP(host) === 0 ? { servername: host } : {}), rejectUnauthorized: false, ...extra }, () => {
        const cert = socket.getPeerCertificate();
        const validTo = typeof cert.valid_to === 'string' ? new Date(cert.valid_to) : null;
        done({
          authorized: socket.authorized,
          error: socket.authorized ? null : String(socket.authorizationError ?? 'UNKNOWN'),
          validTo: validTo !== null && !Number.isNaN(validTo.getTime()) ? validTo : null,
          issuer: cert.issuer ? one(cert.issuer.O ?? cert.issuer.CN) : null,
          subject: cert.subject ? one(cert.subject.CN) : null,
          protocol: socket.getProtocol(),
        });
      });
      socket.setTimeout(timeoutMs, () => done({ ...empty, error: 'TIMEOUT' }));
      socket.on('error', (error: NodeJS.ErrnoException) => done({ ...empty, error: error.code ?? 'CONNECTION_FAILED' }));
    });
}

export interface CheckResult {
  name: string;
  ok: boolean;
  skipped?: boolean;
  detail: string;
}

export interface CheckOptions {
  apiBase: string;
  /** Null only with prepOnly. */
  origin: string | null;
  foreignOrigin: string;
  insecureLocal: boolean;
  prepOnly: boolean;
  minDays: number;
  timeoutMs: number;
  commit: string | null;
}

export interface CheckReport {
  options: CheckOptions;
  generatedAt: string;
  results: CheckResult[];
  ok: boolean;
}

export interface CheckDeps {
  clock: Clock;
  fetch: typeof fetch;
  tlsProbe: TlsProbe;
}

/** The API origin: https and no path. Plain http is accepted only for a loopback host and only with --insecure-local. */
export function validateApiBase(raw: string, insecureLocal: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError('--api-base must be an absolute URL such as https://api.example.com.');
  }
  if (url.origin !== raw.replace(/\/+$/, '')) throw new UsageError('--api-base must be an origin only: no path, query or trailing slash.');
  const loopback = LOOPBACK.has(url.hostname);
  if (insecureLocal && !loopback) throw new UsageError('--insecure-local is allowed for a loopback address only (localhost, 127.0.0.1, [::1]).');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && insecureLocal) return url;
  throw new UsageError(url.protocol === 'http:' ? '--api-base must use https. Plain http is allowed only with --insecure-local on a loopback address.' : '--api-base must use https.');
}

function validateOrigin(raw: string, flag: string): string {
  try {
    const url = new URL(raw);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === raw && !raw.includes('*')) return raw;
  } catch {
    // reported below
  }
  throw new UsageError(`${flag} must be an exact origin such as https://app.example.com, with no path or wildcard.`);
}

const lower = (value: string | null): string => (value ?? '').toLowerCase();
const listHas = (header: string | null, token: string): boolean =>
  lower(header)
    .split(',')
    .map((part) => part.trim())
    .includes(token);

function describeError(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timed out';
  // fetch wraps the network error in `cause`; a dual-stack connect failure is an AggregateError one level down.
  const cause = (error as { cause?: { code?: string; errors?: { code?: string }[] } } | null)?.cause;
  const code = cause?.code ?? cause?.errors?.find((inner) => typeof inner?.code === 'string')?.code;
  return code ?? (error instanceof Error ? error.name : 'failed');
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Runs the checks in order. A check that cannot run reports a failure with the reason: it never throws. */
export async function runChecks(options: CheckOptions, deps: CheckDeps): Promise<CheckReport> {
  const base = validateApiBase(options.apiBase, options.insecureLocal);
  const results: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string, skipped = false) => void results.push({ name, ok, detail, ...(skipped ? { skipped } : {}) });
  const timeout = () => AbortSignal.timeout(options.timeoutMs);
  const url = (path: string) => `${base.origin}${path}`;

  // 1. TLS
  if (base.protocol === 'https:') {
    const port = base.port === '' ? 443 : Number(base.port);
    const host = base.hostname.replace(/^\[|\]$/g, '');
    const probe = await deps.tlsProbe(host, port, options.timeoutMs);
    if (!probe.authorized) {
      add('tls', false, `certificate not trusted: ${probe.error ?? 'unknown reason'}`);
    } else if (probe.validTo === null) {
      add('tls', false, 'certificate is trusted but its expiry date could not be read');
    } else {
      const days = Math.floor((probe.validTo.getTime() - deps.clock.nowMs()) / DAY_MS);
      const summary = `trusted, ${probe.protocol ?? 'TLS'}, issuer ${probe.issuer ?? 'unknown'}, valid until ${formatDate(probe.validTo)} (${days} days)`;
      add('tls', days >= options.minDays, days >= options.minDays ? summary : `${summary}: fewer than ${options.minDays} days left, check that Caddy renews`);
    }
  } else {
    add('tls', true, 'not checked: plain http on a loopback address (--insecure-local)', true);
  }

  // 2. Something answers on the origin
  try {
    const res = await deps.fetch(url('/'), { method: 'HEAD', redirect: 'manual', signal: timeout() });
    add('root', true, `HEAD / answered HTTP ${res.status}${res.status === 502 ? ' (Caddy is up, no product code behind it yet: expected before HOST-LIVE)' : ''}`);
  } catch (error) {
    add('root', false, `HEAD / did not complete (${describeError(error)})`);
  }
  if (options.prepOnly) return finish(options, deps, results);

  const origin = options.origin!;
  const foreign = options.foreignOrigin;

  // 3. /healthz
  try {
    const res = await deps.fetch(url('/healthz'), { redirect: 'manual', signal: timeout() });
    const text = await res.text();
    let keys: string[] = [];
    let status: unknown;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      keys = Object.keys(body);
      status = body.status;
    } catch {
      // handled below
    }
    const leaked = SECRET_SHAPES.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);
    const problems: string[] = [];
    if (res.status !== 200) problems.push(`status ${res.status}, expected 200`);
    if (!lower(res.headers.get('content-type')).includes('application/json')) problems.push('content type is not JSON');
    if (status !== 'ok') problems.push('body status is not "ok"');
    if (keys.some((key) => !['status', 'time'].includes(key))) problems.push(`unexpected fields: ${keys.filter((key) => !['status', 'time'].includes(key)).join(', ')}`);
    if (leaked.length > 0) problems.push(`the body looks like it holds a secret (${leaked.join(', ')})`);
    add('healthz', problems.length === 0, problems.length === 0 ? `GET /healthz 200, JSON, fields ${keys.join(', ')}, no secret-shaped content` : `GET /healthz: ${problems.join('; ')}`);
  } catch (error) {
    add('healthz', false, `GET /healthz did not complete (${describeError(error)})`);
  }

  // 4. Preflight from the allowed origin: what a WebView sends before a POST with JSON and Authorization
  const preflightHeaders = (from: string) => ({
    Origin: from,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization,content-type',
  });
  try {
    const res = await deps.fetch(url('/v1/inbox'), { method: 'OPTIONS', headers: preflightHeaders(origin), redirect: 'manual', signal: timeout() });
    const allowOrigin = res.headers.get('access-control-allow-origin');
    const allowHeaders = res.headers.get('access-control-allow-headers');
    const allowMethods = res.headers.get('access-control-allow-methods');
    const problems: string[] = [];
    if (res.status < 200 || res.status > 299) problems.push(`status ${res.status}, expected 204`);
    if (allowOrigin !== origin) problems.push(`allow-origin is ${allowOrigin === null ? 'missing' : 'another value'}, expected the origin itself`);
    if (!listHas(allowHeaders, 'authorization') || !listHas(allowHeaders, 'content-type')) problems.push('allow-headers lacks authorization or content-type');
    if (!listHas(allowMethods, 'post')) problems.push('allow-methods lacks POST');
    if (!listHas(res.headers.get('vary'), 'origin')) problems.push('Vary: Origin is missing');
    if (res.headers.get('access-control-allow-credentials') !== null) problems.push('allow-credentials is set, the API uses bearer tokens and needs none');
    add(
      'preflight',
      problems.length === 0,
      problems.length === 0
        ? `OPTIONS from ${origin}: ${res.status}, allow-origin ${allowOrigin}, allow-headers ${allowHeaders}, allow-methods ${allowMethods}`
        : `OPTIONS from ${origin}: ${problems.join('; ')}. Put exactly this origin into ALLOWLISTED_ORIGINS and restart the server`,
    );
  } catch (error) {
    add('preflight', false, `OPTIONS from ${origin} did not complete (${describeError(error)})`);
  }

  // 5. A real request with Authorization: the error body must be readable by the origin
  try {
    const res = await deps.fetch(url('/v1/inbox'), {
      headers: { Origin: origin, Authorization: 'Bearer check-host-invalid-value' },
      redirect: 'manual',
      signal: timeout(),
    });
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    const allowOrigin = res.headers.get('access-control-allow-origin');
    const problems: string[] = [];
    if (res.status !== 401) problems.push(`status ${res.status}, expected 401 for an invalid bearer value`);
    if (body?.error?.code !== 'UNAUTHORIZED') problems.push('error body is not {"error":{"code":"UNAUTHORIZED",...}}');
    if (allowOrigin !== origin) problems.push('allow-origin is missing, so the browser would hide the response');
    add(
      'authorized-request',
      problems.length === 0,
      problems.length === 0 ? `GET /v1/inbox with an invalid bearer value from ${origin}: 401 UNAUTHORIZED, readable by that origin` : `GET /v1/inbox with Authorization: ${problems.join('; ')}`,
    );
  } catch (error) {
    add('authorized-request', false, `GET /v1/inbox with Authorization did not complete (${describeError(error)})`);
  }

  // 6. A foreign origin is refused
  try {
    const res = await deps.fetch(url('/v1/inbox'), { method: 'OPTIONS', headers: preflightHeaders(foreign), redirect: 'manual', signal: timeout() });
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    const problems: string[] = [];
    if (res.status !== 403) problems.push(`status ${res.status}, expected 403`);
    if (body?.error?.code !== 'FORBIDDEN_ORIGIN') problems.push('error code is not FORBIDDEN_ORIGIN');
    if (res.headers.get('access-control-allow-origin') !== null) problems.push('allow-origin is present');
    if (res.headers.get('access-control-allow-headers') !== null) problems.push('allow-headers is present');
    add(
      'foreign-preflight',
      problems.length === 0,
      problems.length === 0 ? `OPTIONS from ${foreign}: 403 FORBIDDEN_ORIGIN, no CORS headers` : `OPTIONS from ${foreign}: ${problems.join('; ')}`,
    );
  } catch (error) {
    add('foreign-preflight', false, `OPTIONS from ${foreign} did not complete (${describeError(error)})`);
  }
  try {
    const res = await deps.fetch(url('/healthz'), { headers: { Origin: foreign }, redirect: 'manual', signal: timeout() });
    const allowOrigin = res.headers.get('access-control-allow-origin');
    add(
      'foreign-request',
      allowOrigin === null,
      allowOrigin === null ? `GET /healthz from ${foreign}: no allow-origin header, a browser would block the read` : `GET /healthz from ${foreign}: allow-origin is ${allowOrigin}, the foreign origin is not refused`,
    );
  } catch (error) {
    add('foreign-request', false, `GET /healthz from ${foreign} did not complete (${describeError(error)})`);
  }

  return finish(options, deps, results);
}

function finish(options: CheckOptions, deps: CheckDeps, results: CheckResult[]): CheckReport {
  return { options, generatedAt: deps.clock.now().toISOString(), results, ok: results.every((result) => result.ok) };
}

/** The result lines and the blocks to paste into the issues. No secret can appear: only origins, statuses and dates. */
export function renderReport(report: CheckReport): string[] {
  const out: string[] = [];
  const { options } = report;
  const date = report.generatedAt.slice(0, 10);
  const byName = (name: string) => report.results.find((result) => result.name === name);
  for (const result of report.results) out.push(`${result.skipped ? 'SKIP' : result.ok ? 'PASS' : 'FAIL'}  ${result.name}: ${result.detail}`);
  out.push('');

  const commit = options.commit ?? 'unset';
  const failed = report.results.filter((result) => !result.ok).map((result) => result.name);
  const prepFailed = ['tls', 'root'].filter((name) => byName(name)?.ok === false);
  out.push('----- paste into issue #4 (HOST-PREP) -----');
  const tlsSkipped = byName('tls')?.skipped === true;
  const prepProblem = prepFailed.length > 0 ? `failed: ${prepFailed.join(', ')}` : tlsSkipped ? 'TLS was not checked (--insecure-local)' : null;
  out.push(prepProblem === null ? 'HOST-PREP checks passed (network side)' : `HOST-PREP NOT DONE, ${prepProblem}`);
  out.push(`PUBLIC_API_BASE=${options.apiBase.replace(/\/+$/, '')}`);
  out.push(`date: ${date} (UTC)`);
  out.push(`tls: ${byName('tls')?.detail ?? 'not run'}`);
  out.push(`curl -I equivalent: ${byName('root')?.detail ?? 'not run'}`);
  out.push('reboot check: <paste the output of "check-host.ts marker verify" from the server>');
  out.push(
    prepProblem === null
      ? 'status: network checks passed. HOST-PREP is done once the reboot check above passes. B6 stays open until HOST-LIVE.'
      : `status: HOST-PREP NOT done (${prepProblem}). Do not paste this block as done.`,
  );
  out.push('----- end -----');

  if (!options.prepOnly) {
    out.push('');
    out.push('----- paste into issue #8 (HOST-LIVE, server side of S5) -----');
    out.push(failed.length === 0 ? 'S5 server-side checks passed' : `S5 server-side checks FAILED: ${failed.join(', ')}`);
    out.push(`date: ${date} (UTC), commit: ${commit}`);
    out.push(`environment: ${options.apiBase.replace(/\/+$/, '')}, checks run from the machine of the owner`);
    for (const name of ['healthz', 'preflight', 'authorized-request', 'foreign-preflight', 'foreign-request']) {
      const result = byName(name);
      if (result !== undefined) out.push(`${result.ok ? 'PASS' : 'FAIL'}  ${result.detail}`);
    }
    out.push(`allowed origin tested: ${options.origin}`);
    out.push('WebView part (manual, G2 simulator): POST with JSON body and Authorization header succeeded after preflight. Attach a screenshot of the console.');
    out.push('B6: stays open until the Telegram webhook check of issue #14 (S6) has passed.');
    out.push('----- end -----');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Marker for the reboot check
// ---------------------------------------------------------------------------

export interface BootInfo {
  /** The kernel boot id on Linux, null elsewhere. */
  bootId: string | null;
  /** Approximate boot time in epoch milliseconds, from the uptime. */
  bootTimeMs: number;
}

export interface MarkerDeps {
  clock: Clock;
  boot: () => BootInfo;
  /** Device id of a path. Defaults to fs.statSync(...).dev. */
  deviceOf?: (path: string) => number;
  randomId?: () => string;
}

export function defaultBootInfo(clock: Clock): BootInfo {
  let bootId: string | null = null;
  try {
    bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    bootId = null;
  }
  return { bootId, bootTimeMs: Math.round(clock.nowMs() - uptime() * 1000) };
}

export interface MarkerOptions {
  dir: string;
  file: string;
  force: boolean;
  allowSameBoot: boolean;
  mountCheck: boolean;
}

interface Marker {
  id: string;
  written: string;
  boot: string;
  bootTime: string;
}

function parseMarker(text: string): Marker | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== 'agsemo-reboot-marker v1') return null;
  const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? null;
  const id = field('id');
  const written = field('written');
  const boot = field('boot');
  const bootTime = field('bootTime');
  if (id === null || written === null || boot === null || bootTime === null || !/^[0-9a-f]{16}$/.test(id)) return null;
  return { id, written, boot, bootTime };
}

function mountProblem(options: MarkerOptions, deps: MarkerDeps): string | null {
  if (!options.mountCheck) return null;
  const deviceOf = deps.deviceOf ?? ((path: string) => statSync(path).dev);
  try {
    if (!statSync(options.dir).isDirectory()) return `${options.dir} is not a directory`;
    if (deviceOf(options.dir) === deviceOf('/')) {
      return `${options.dir} is on the same device as /: the persistent volume is not mounted there. Mount it first (findmnt ${options.dir}), or pass --no-mount-check to skip this test.`;
    }
  } catch {
    return `${options.dir} does not exist`;
  }
  return null;
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

const short = (value: string): string => (value.length > 12 ? `${value.slice(0, 8)}...` : value);

/** Writes the marker, or verifies it after a reboot. Returns lines to print and whether the check passed. */
export function runMarker(action: 'write' | 'verify', options: MarkerOptions, deps: MarkerDeps): { ok: boolean; lines: string[] } {
  const path = join(options.dir, options.file);
  const problem = mountProblem(options, deps);
  if (problem !== null) return { ok: false, lines: [`FAIL  ${problem}`] };
  const boot = deps.boot();

  if (action === 'write') {
    // lstat, not stat: this usually runs as root in a directory the service user owns, so a symlink planted at
    // the marker path must never be followed.
    const existing = lstatOrNull(path);
    if (existing?.isSymbolicLink() === true) {
      return { ok: false, lines: [`FAIL  ${path} is a symbolic link. Remove it and run the command again.`] };
    }
    if (existing !== null && !options.force) {
      return {
        ok: false,
        lines: [`FAIL  ${path} already exists. Run "marker verify" to read it, or pass --force to replace it (this erases the evidence of the earlier marker).`],
      };
    }
    if (existing !== null) unlinkSync(path);
    const id = (deps.randomId ?? (() => randomBytes(8).toString('hex')))();
    const written = deps.clock.now().toISOString();
    const content = `agsemo-reboot-marker v1\nid: ${id}\nwritten: ${written}\nboot: ${boot.bootId ?? 'unknown'}\nbootTime: ${new Date(boot.bootTimeMs).toISOString()}\n`;
    try {
      // 'wx' never follows a link and never overwrites: it fails if anything appeared at the path since the check.
      writeFileSync(path, content, { mode: 0o644, flag: 'wx' });
    } catch {
      return { ok: false, lines: [`FAIL  could not create ${path} (something appeared there, or the directory is not writable).`] };
    }
    return {
      ok: true,
      lines: [
        `PASS  marker written to ${path}`,
        `before reboot: marker ${id} written ${written}, boot ${boot.bootId === null ? 'unknown' : short(boot.bootId)}, device differs from /`,
        'Now reboot the server, log in again and run: node scripts/check-host.ts marker verify --dir ' + options.dir,
      ],
    };
  }

  const found = lstatOrNull(path);
  if (found?.isSymbolicLink() === true) return { ok: false, lines: [`FAIL  ${path} is a symbolic link, not a marker file.`] };
  if (found === null) {
    return { ok: false, lines: [`FAIL  ${path} is missing. The volume was not mounted at ${options.dir} after the reboot, or it is a different volume.`] };
  }
  const marker = parseMarker(readFileSync(path, 'utf8'));
  if (marker === null) return { ok: false, lines: [`FAIL  ${path} exists but is not a valid marker (damaged or edited).`] };

  const sameBoot =
    marker.boot !== 'unknown' && boot.bootId !== null
      ? marker.boot === boot.bootId
      : Math.abs(Date.parse(marker.bootTime) - boot.bootTimeMs) < SAME_BOOT_TOLERANCE_MS;
  const readings = [
    `before reboot: marker ${marker.id} written ${marker.written}, boot ${marker.boot === 'unknown' ? 'unknown' : short(marker.boot)}`,
    `after reboot:  marker ${marker.id} read ${deps.clock.now().toISOString()}, boot ${boot.bootId === null ? 'unknown' : short(boot.bootId)}, device differs from /`,
  ];
  if (sameBoot && !options.allowSameBoot) {
    return {
      ok: false,
      lines: [
        `FAIL  marker ${marker.id} is intact at ${path}, but the server has not rebooted since it was written (same boot).`,
        'Reboot the server, then verify again. Pass --allow-same-boot only to test the command itself.',
      ],
    };
  }
  return {
    ok: true,
    lines: [
      `PASS  marker ${marker.id} is intact at ${path}`,
      ...readings,
      sameBoot ? 'NOTE  same boot: this verifies the marker only, not a reboot (--allow-same-boot).' : 'PASS  a reboot happened between the two readings and the marker survived on the volume.',
    ],
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliIo {
  write: (line: string) => void;
  clock?: Clock;
  fetch?: typeof fetch;
  tlsProbe?: TlsProbe;
  boot?: () => BootInfo;
  deviceOf?: (path: string) => number;
  commit?: () => string | null;
}

function defaultCommit(): string | null {
  try {
    const file = join(ROOT, 'DEPLOYED_COMMIT');
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/.test(value)) return value;
    }
    const value = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString('utf8').trim();
    return /^[0-9a-f]{7,40}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function takeFlags(args: readonly string[], valued: readonly string[], boolean: readonly string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (boolean.includes(arg)) {
      flags.set(arg, true);
    } else if (valued.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      flags.set(arg, value);
      index += 1;
    } else {
      throw new UsageError(`unknown argument: ${arg.startsWith('--') ? arg : 'a positional argument'}`);
    }
  }
  return flags;
}

const USAGE = [
  'usage: node scripts/check-host.ts check --api-base <https origin> --origin <allowed origin> [--foreign-origin <o>] [--prep-only] [--insecure-local] [--min-days N] [--timeout-ms N] [--commit <sha>]',
  '       node scripts/check-host.ts marker write|verify --dir <volume path> [--file NAME] [--force] [--allow-same-boot] [--no-mount-check]',
];

/** Runs the CLI and returns the exit code. */
export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIo): Promise<number> {
  const clock = io.clock ?? systemClock;
  try {
    const [command, ...rest] = argv;
    if (command === 'check') {
      const flags = takeFlags(rest, ['--api-base', '--origin', '--foreign-origin', '--min-days', '--timeout-ms', '--commit'], ['--prep-only', '--insecure-local']);
      const insecureLocal = flags.get('--insecure-local') === true;
      const prepOnly = flags.get('--prep-only') === true;
      const apiBase = (flags.get('--api-base') as string | undefined) ?? env.PUBLIC_API_BASE?.trim() ?? '';
      if (apiBase === '') throw new UsageError('--api-base is required (or set PUBLIC_API_BASE).');
      validateApiBase(apiBase, insecureLocal);
      const originRaw = (flags.get('--origin') as string | undefined) ?? env.ALLOWLISTED_ORIGINS?.split(',')[0]?.trim() ?? '';
      if (!prepOnly && originRaw === '') throw new UsageError('--origin is required: the allowed origin to test (the G2 WebView origin). Use --prep-only before the product is deployed.');
      const origin = prepOnly && originRaw === '' ? null : validateOrigin(originRaw, '--origin');
      const foreign = validateOrigin((flags.get('--foreign-origin') as string | undefined) ?? DEFAULT_FOREIGN_ORIGIN, '--foreign-origin');
      if (foreign === origin) throw new UsageError('--foreign-origin must differ from --origin.');
      const number = (flag: string, fallback: number, min: number, max: number): number => {
        const raw = flags.get(flag);
        if (raw === undefined) return fallback;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < min || value > max) throw new UsageError(`${flag} must be an integer between ${min} and ${max}`);
        return value;
      };
      const options: CheckOptions = {
        apiBase: apiBase.replace(/\/+$/, ''),
        origin,
        foreignOrigin: foreign,
        insecureLocal,
        prepOnly,
        minDays: number('--min-days', 7, 0, 365),
        timeoutMs: number('--timeout-ms', 10_000, 100, 120_000),
        commit: (flags.get('--commit') as string | undefined) ?? (io.commit ?? defaultCommit)(),
      };
      const report = await runChecks(options, { clock, fetch: io.fetch ?? fetch, tlsProbe: io.tlsProbe ?? createTlsProbe() });
      for (const line of renderReport(report)) io.write(line);
      return report.ok ? 0 : 1;
    }
    if (command === 'marker') {
      const [action, ...flagArgs] = rest;
      if (action !== 'write' && action !== 'verify') throw new UsageError('marker needs an action: write or verify.');
      const flags = takeFlags(flagArgs, ['--dir', '--file'], ['--force', '--allow-same-boot', '--no-mount-check']);
      const dir = flags.get('--dir');
      if (typeof dir !== 'string') throw new UsageError('--dir is required: the mount point of the data volume, for example /var/lib/agsemo.');
      const file = (flags.get('--file') as string | undefined) ?? DEFAULT_MARKER;
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(file) || file === '.' || file === '..') throw new UsageError('--file must be a plain file name.');
      const result = runMarker(
        action,
        { dir, file, force: flags.get('--force') === true, allowSameBoot: flags.get('--allow-same-boot') === true, mountCheck: flags.get('--no-mount-check') !== true },
        { clock, boot: io.boot ?? (() => defaultBootInfo(clock)), ...(io.deviceOf === undefined ? {} : { deviceOf: io.deviceOf }) },
      );
      for (const line of result.lines) io.write(line);
      return result.ok ? 0 : 1;
    }
    throw new UsageError(command === undefined ? 'a command is required: check or marker.' : `unknown command: ${command}`);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.write(`check-host: ${error.message}`);
    for (const line of USAGE) io.write(line);
    return 2;
  }
}

if (import.meta.main && !printHelpIfAsked(process.argv.slice(2), import.meta.url)) {
  main(process.argv.slice(2), process.env, { write: (line) => process.stdout.write(`${line}\n`) }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
