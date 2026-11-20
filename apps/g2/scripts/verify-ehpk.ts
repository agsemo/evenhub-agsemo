import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Checks that agsemo.ehpk is exactly what the Even Hub CLI makes from the scanned inputs.
//
// The .ehpk container is written by the CLI's native packer and its entries are not stored as plain
// files, so the package cannot be listed or read back from JavaScript. The packer is deterministic,
// though: the same manifest and the same project folder give the same bytes. This script therefore
//   1. checks the package header (the magic "EHPK"),
//   2. packs the same manifest and project folder again into a temporary file with the same CLI and the
//      same pinned SDK version, and compares the bytes with the package on disk,
//   3. prints the inputs that go into the package with their sizes, and the manifest facts the CLI
//      reports (package ID, version, min_app_version).
// When the bytes match, everything inside the package is something scan-bundle.ts has scanned as an
// input. A package that was built from other files, or from an older build, does not match.
//
// Usage: node scripts/verify-ehpk.ts [--sdk-ver 0.0.16] [--package agsemo.ehpk] [--manifest .build/app.json] [--project dist]

export const EHPK_MAGIC = 'EHPK';

export interface CliSummary {
  package_id: string;
  version: string;
  min_app_version: string;
  size: number;
}

export interface ManifestSummary {
  packageId: string;
  name: string;
  version: string;
  minSdkVersion: string;
  permissions: { name: string; whitelist: string[] }[];
}

export interface PackageInput {
  file: string;
  size: number;
}

export interface VerifyOptions {
  /** The package to check. */
  ehpk: string;
  /** The stamped manifest that was passed to the packer. */
  manifest: string;
  /** The built project folder that was passed to the packer. */
  project: string;
  /** The SDK version the package was built against (--sdk-ver). */
  sdkVersion: string;
  /** Path of the CLI entry file (main.js of @evenrealities/evenhub-cli). */
  cli: string;
}

export interface VerifyReport {
  size: number;
  sha256: string;
  headerOk: boolean;
  reproducible: boolean;
  cli: CliSummary | null;
  manifest: ManifestSummary | null;
  inputs: PackageInput[];
  problems: string[];
}

/** True when the bytes start with the package magic. */
export function hasPackageHeader(bytes: Uint8Array): boolean {
  return bytes.length > 8 && Buffer.from(bytes.subarray(0, 4)).toString('latin1') === EHPK_MAGIC;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Package ID, name, version, SDK floor, permissions and network whitelist of a manifest, or null when it is not an object. */
export function summarizeManifest(text: string): ManifestSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const manifest = asRecord(parsed);
  if (manifest === null) return null;
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  return {
    packageId: str(manifest.package_id),
    name: str(manifest.name),
    version: str(manifest.version),
    minSdkVersion: str(manifest.min_sdk_version),
    permissions: permissions.flatMap((entry) => {
      const permission = asRecord(entry);
      if (permission === null) return [];
      const whitelist = Array.isArray(permission.whitelist) ? permission.whitelist.filter((item): item is string => typeof item === 'string') : [];
      return [{ name: str(permission.name), whitelist }];
    }),
  };
}

/** Every file the packer reads from the project folder, hidden files left out as the packer does by default. */
export function listPackageInputs(project: string): PackageInput[] {
  const out: PackageInput[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ file: relative(project, full).split('\\').join('/'), size: statSync(full).size });
    }
  };
  walk(project);
  return out;
}

function parseCliSummary(stdout: string): CliSummary | null {
  const last = stdout.trim().split('\n').filter((line) => line.startsWith('{')).pop();
  if (last === undefined) return null;
  try {
    const parsed = asRecord(JSON.parse(last));
    if (parsed === null || parsed.ok !== true) return null;
    return {
      package_id: str(parsed.package_id),
      version: str(parsed.version),
      min_app_version: str(parsed.min_app_version),
      size: typeof parsed.size === 'number' ? parsed.size : -1,
    };
  } catch {
    return null;
  }
}

/** Checks the package against a fresh pack of the same inputs. Never throws for a bad package, it reports problems. */
export function verifyPackage(options: VerifyOptions): VerifyReport {
  const problems: string[] = [];
  const report: VerifyReport = { size: 0, sha256: '', headerOk: false, reproducible: false, cli: null, manifest: null, inputs: [], problems };

  for (const [label, path] of [['package', options.ehpk], ['manifest', options.manifest], ['project folder', options.project], ['packer', options.cli]] as const) {
    if (!existsSync(path)) problems.push(`${label} not found: ${path}`);
  }
  if (problems.length > 0) return report;

  const packed = readFileSync(options.ehpk);
  report.size = packed.length;
  report.sha256 = createHash('sha256').update(packed).digest('hex');
  report.headerOk = hasPackageHeader(packed);
  if (!report.headerOk) problems.push('the package does not start with the EHPK magic');

  report.manifest = summarizeManifest(readFileSync(options.manifest, 'utf8'));
  if (report.manifest === null) problems.push('the manifest is not a JSON object');
  report.inputs = listPackageInputs(options.project);
  if (report.inputs.length === 0) problems.push('the project folder has no files to package');

  const work = mkdtempSync(join(tmpdir(), 'agsemo-verify-'));
  try {
    const output = join(work, 'again.ehpk');
    const run = spawnSync(
      process.execPath,
      [options.cli, 'pack', options.manifest, options.project, '--sdk-ver', options.sdkVersion, '-o', output, '--json'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    report.cli = parseCliSummary(run.stdout ?? '');
    if (run.status !== 0 || report.cli === null || !existsSync(output)) {
      problems.push(`the packer could not rebuild the package (exit ${String(run.status)})`);
      return report;
    }
    report.reproducible = readFileSync(output).equals(packed);
    if (!report.reproducible) {
      problems.push('the package differs from a fresh pack of the manifest and the project folder: it is stale or was built from other files');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const manifest = report.manifest;
  if (manifest !== null && report.cli !== null) {
    if (report.cli.package_id !== manifest.packageId) problems.push('the packer reports a different package ID than the manifest');
    if (report.cli.version !== manifest.version) problems.push('the packer reports a different version than the manifest');
  }
  return report;
}

/** The origin of a whitelist entry, so a credential or a query inside one is never printed. */
function originOf(entry: string): string {
  try {
    return new URL(entry).origin;
  } catch {
    return '(not a URL)';
  }
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

function main(): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const options: VerifyOptions = {
    ehpk: resolve(root, option(args, '--package') ?? 'agsemo.ehpk'),
    manifest: resolve(root, option(args, '--manifest') ?? '.build/app.json'),
    project: resolve(root, option(args, '--project') ?? 'dist'),
    sdkVersion: option(args, '--sdk-ver') ?? '0.0.16',
    cli: resolve(root, 'node_modules/@evenrealities/evenhub-cli/main.js'),
  };
  const report = verifyPackage(options);

  if (report.sha256 !== '') {
    console.log(`verify-ehpk: ${relative(root, options.ehpk)} ${report.size} bytes, sha256 ${report.sha256}`);
    console.log(`verify-ehpk: header ${report.headerOk ? 'EHPK' : 'missing'}, rebuild ${report.reproducible ? 'identical' : 'different'}`);
    if (report.cli !== null) console.log(`verify-ehpk: package ${report.cli.package_id} ${report.cli.version}, min_app_version ${report.cli.min_app_version}, SDK ${options.sdkVersion}`);
    if (report.manifest !== null) {
      console.log(`verify-ehpk: manifest name "${report.manifest.name}", min_sdk_version ${report.manifest.minSdkVersion}`);
      for (const permission of report.manifest.permissions) {
        console.log(`verify-ehpk: permission ${permission.name}${permission.whitelist.length > 0 ? ` whitelist ${permission.whitelist.map(originOf).join(' ')}` : ''}`);
      }
    }
    console.log(`verify-ehpk: ${report.inputs.length} packaged file(s) besides the manifest`);
    for (const input of report.inputs) console.log(`verify-ehpk:   ${input.file} ${input.size} bytes`);
  }
  for (const problem of report.problems) console.error(`verify-ehpk: ${problem}`);
  return report.problems.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
