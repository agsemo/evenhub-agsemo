// Prints a P0-04 protocol entry from the server's SQLite file: which proposal was confirmed, what each step did,
// the provider IDs, and whether any write started before the confirm. It reads the database read-only and selects
// only identifiers, states and timestamps: no message text, titles, summaries, snapshots or payloads.
//
//   node scripts/p0-04-report.ts --run-id p0-04-20261125 [--proposal <id>] [--db /var/lib/agsemo/agsemo.db]
//                                [--commit <sha>] [--environment "<label>"]
//
// The database path comes from --db, DB_PATH or DATABASE_PATH. Run it as a user that can read the file (the service
// user, or root). Without --proposal the most recently updated finished proposal is used.
// Exit codes: 0 status PASS, 1 status FAIL, 2 usage error or nothing to report.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { systemClock } from '../src/agsemo/core/clock.ts';
import type { Clock } from '../src/agsemo/core/ports.ts';
import { printHelpIfAsked } from './help.ts';

const RUN_ID = /^[A-Za-z0-9_-]{4,64}$/;
const FINISHED_STATES = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN'] as const;
const EXPECTED_STEPS = ['notion.create_task', 'telegram.reply'] as const;
const ROOT = fileURLToPath(new URL('../', import.meta.url));

export class ReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportError';
  }
}

export interface StepRow {
  ordinal: number;
  stepType: string;
  status: string;
  providerRef: string | null;
  errorCode: string | null;
  attemptCount: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ReceiptRow {
  stepType: string;
  status: string;
  providerRef: string | null;
  errorCode: string | null;
  createdAt: string;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Report {
  runId: string;
  commit: string;
  environment: string;
  generatedAt: string;
  proposal: {
    id: string;
    revision: number;
    state: string;
    createdAt: string;
    confirmedAt: string | null;
    nonceUsedAt: string | null;
    chatId: string;
    threadId: string | null;
  };
  steps: StepRow[];
  receipts: ReceiptRow[];
  /** Steps of other proposals in this database that started a write, for context. */
  otherStartedSteps: number;
  firstWriteStartedAt: string | null;
  firstWriteDelayMs: number | null;
  checks: Check[];
  status: 'PASS' | 'FAIL';
}

export interface ReportOptions {
  runId: string;
  proposalId?: string | null;
  commit?: string | null;
  environment?: string | null;
  clock?: Clock;
}

interface ProposalRow {
  id: string;
  revision: number;
  state: string;
  created_at: string;
  confirmed_at: string | null;
  nonce_used_at: string | null;
  chat_id: string;
  thread_id: string | null;
}

function iso(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Builds the report from an open (read-only) database. Only identifiers, states and timestamps are selected. */
export function buildReport(db: DatabaseSync, options: ReportOptions): Report {
  if (!RUN_ID.test(options.runId)) throw new ReportError('--run-id needs 4 to 64 letters, digits, "_" or "-".');
  const clock = options.clock ?? systemClock;

  const select = `SELECT p.id, p.revision, p.state, p.created_at, p.confirmed_at, p.nonce_used_at, w.chat_id, w.thread_id
                  FROM proposals p JOIN work_items w ON w.id = p.work_item_id`;
  let proposal: ProposalRow | undefined;
  if (options.proposalId) {
    proposal = db.prepare(`${select} WHERE p.id = ?`).get(options.proposalId) as ProposalRow | undefined;
    if (proposal === undefined) throw new ReportError(`no proposal with id ${options.proposalId} in this database.`);
  } else {
    const marks = FINISHED_STATES.map(() => '?').join(', ');
    proposal = db
      .prepare(`${select} WHERE p.state IN (${marks}) AND p.confirmed_at IS NOT NULL ORDER BY p.updated_at DESC, p.confirmed_at DESC LIMIT 1`)
      .get(...FINISHED_STATES) as ProposalRow | undefined;
    if (proposal === undefined) {
      throw new ReportError('no finished proposal (SUCCEEDED, PARTIAL, FAILED or UNKNOWN) found. Confirm one on the glasses first, or pass --proposal <id>.');
    }
  }

  const steps = (
    db
      .prepare(
        `SELECT ordinal, step_type, status, provider_ref, error_code, attempt_count, created_at, started_at, finished_at
         FROM outbox_steps WHERE proposal_id = ? ORDER BY ordinal`,
      )
      .all(proposal.id) as unknown as Record<string, unknown>[]
  ).map(
    (row): StepRow => ({
      ordinal: row.ordinal as number,
      stepType: row.step_type as string,
      status: row.status as string,
      providerRef: (row.provider_ref as string | null) ?? null,
      errorCode: (row.error_code as string | null) ?? null,
      attemptCount: row.attempt_count as number,
      createdAt: row.created_at as string,
      startedAt: (row.started_at as string | null) ?? null,
      finishedAt: (row.finished_at as string | null) ?? null,
    }),
  );
  const receipts = (
    db
      .prepare('SELECT step_type, status, provider_ref, error_code, created_at FROM receipts WHERE proposal_id = ? ORDER BY created_at, step_type')
      .all(proposal.id) as unknown as Record<string, unknown>[]
  ).map(
    (row): ReceiptRow => ({
      stepType: row.step_type as string,
      status: row.status as string,
      providerRef: (row.provider_ref as string | null) ?? null,
      errorCode: (row.error_code as string | null) ?? null,
      createdAt: row.created_at as string,
    }),
  );
  const other = db
    .prepare('SELECT count(*) AS n FROM outbox_steps WHERE proposal_id <> ? AND started_at IS NOT NULL')
    .get(proposal.id) as unknown as { n: number };

  const confirmedMs = iso(proposal.confirmed_at);
  const startedMs = steps.flatMap((step) => (step.startedAt === null ? [] : [iso(step.startedAt)])).filter((value): value is number => value !== null);
  const firstWriteMs = startedMs.length === 0 ? null : Math.min(...startedMs);
  const firstWriteStartedAt = firstWriteMs === null ? null : (steps.find((step) => iso(step.startedAt) === firstWriteMs)?.startedAt ?? null);

  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => void checks.push({ name, ok, detail });

  check('proposal state is SUCCEEDED', proposal.state === 'SUCCEEDED', `state is ${proposal.state}`);
  check('the proposal was confirmed', confirmedMs !== null, proposal.confirmed_at === null ? 'confirmed_at is empty' : `confirmed_at ${proposal.confirmed_at}`);
  const types = steps.map((step) => step.stepType);
  check(
    'exactly the two expected steps exist, Notion first',
    types.length === 2 && types[0] === EXPECTED_STEPS[0] && types[1] === EXPECTED_STEPS[1],
    `steps: ${types.join(', ') || 'none'}`,
  );
  for (const step of steps) {
    check(
      `${step.stepType} succeeded with a provider reference`,
      step.status === 'SUCCEEDED' && step.providerRef !== null,
      `status ${step.status}, reference ${step.providerRef === null ? 'none' : 'stored'}${step.errorCode === null ? '' : `, error ${step.errorCode}`}`,
    );
    check(`${step.stepType} was attempted once`, step.attemptCount === 1, `attempt count ${step.attemptCount}`);
    const receipt = receipts.find((candidate) => candidate.stepType === step.stepType);
    check(
      `${step.stepType} has a receipt with the same status and reference`,
      receipt !== undefined && receipt.status === step.status && receipt.providerRef === step.providerRef,
      receipt === undefined ? 'no receipt row' : `receipt ${receipt.status}, reference ${receipt.providerRef === null ? 'none' : 'stored'}`,
    );
  }
  check('no step started before the confirm', confirmedMs !== null && startedMs.every((value) => value >= confirmedMs), describeOrder(confirmedMs, firstWriteMs));
  check(
    'no step or receipt was created before the confirm',
    confirmedMs !== null &&
      steps.every((step) => (iso(step.createdAt) ?? -1) >= confirmedMs) &&
      receipts.every((receipt) => (iso(receipt.createdAt) ?? -1) >= confirmedMs),
    'step and receipt rows are created at or after confirmed_at',
  );

  return {
    runId: options.runId,
    commit: options.commit ?? 'unset',
    environment: options.environment ?? 'unset',
    generatedAt: clock.now().toISOString(),
    proposal: {
      id: proposal.id,
      revision: proposal.revision,
      state: proposal.state,
      createdAt: proposal.created_at,
      confirmedAt: proposal.confirmed_at,
      nonceUsedAt: proposal.nonce_used_at,
      chatId: proposal.chat_id,
      threadId: proposal.thread_id,
    },
    steps,
    receipts,
    otherStartedSteps: other.n,
    firstWriteStartedAt,
    firstWriteDelayMs: confirmedMs === null || firstWriteMs === null ? null : firstWriteMs - confirmedMs,
    checks,
    status: checks.every((entry) => entry.ok) ? 'PASS' : 'FAIL',
  };
}

function describeOrder(confirmedMs: number | null, firstWriteMs: number | null): string {
  if (confirmedMs === null) return 'there is no confirm time to compare against';
  if (firstWriteMs === null) return 'no step has started';
  const delta = firstWriteMs - confirmedMs;
  return delta >= 0 ? `first write started ${formatDelta(delta)} after the confirm` : `first write started ${formatDelta(-delta)} BEFORE the confirm`;
}

function formatDelta(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(3)} s`;
}

/** A link to the created Notion page. Notion redirects a bare id to the page for members of the workspace. */
export function notionLink(pageId: string): string | null {
  const hex = pageId.replace(/-/g, '');
  return /^[0-9a-f]{32}$/i.test(hex) ? `https://www.notion.so/${hex.toLowerCase()}` : null;
}

/** A link to the Telegram reply for a supergroup chat id (-100...). Null for other chat kinds. */
export function telegramLink(chatId: string, threadId: string | null, messageId: string): string | null {
  const match = /^-100([1-9]\d*)$/.exec(chatId);
  if (match === null || !/^[1-9]\d*$/.test(messageId)) return null;
  const base = `https://t.me/c/${match[1]}/${messageId}`;
  return threadId === null ? base : `${base}?thread=${threadId}`;
}

/** The protocol entry as lines of plain text. It holds identifiers and timestamps only. */
export function renderReport(report: Report): string[] {
  const out: string[] = [];
  const { proposal } = report;
  out.push('P0-04 protocol entry');
  out.push(`status: ${report.status}${report.status === 'PASS' ? ' (server side; the glasses and workspace checks below are still manual)' : ''}`);
  out.push(`run id: ${report.runId}`);
  out.push(`commit: ${report.commit}`);
  out.push(`environment: ${report.environment}`);
  out.push(`date: ${report.generatedAt.slice(0, 10)} (UTC), report generated ${report.generatedAt}`);
  out.push(`proposal: ${proposal.id}, revision ${proposal.revision}, state ${proposal.state}`);
  out.push('');
  out.push('timeline (UTC):');
  out.push(`  proposal created: ${proposal.createdAt}`);
  out.push(`  confirmed:        ${proposal.confirmedAt ?? 'not confirmed'}`);
  out.push(
    `  first write:      ${report.firstWriteStartedAt ?? 'no write started'}${
      report.firstWriteDelayMs === null
        ? ''
        : report.firstWriteDelayMs >= 0
          ? ` (${formatDelta(report.firstWriteDelayMs)} after the confirm)`
          : ` (${formatDelta(-report.firstWriteDelayMs)} BEFORE the confirm)`
    }`,
  );
  out.push('');
  out.push('steps:');
  for (const step of report.steps) {
    const ref = step.providerRef;
    const label = step.stepType === 'notion.create_task' ? 'page id' : 'message id';
    out.push(`  ${step.ordinal + 1}. ${step.stepType}  ${step.status}  ${label}: ${ref ?? 'none'}${step.errorCode === null ? '' : `  error: ${step.errorCode}`}`);
    if (ref !== null) {
      const link =
        step.stepType === 'notion.create_task' ? notionLink(ref) : step.stepType === 'telegram.reply' ? telegramLink(proposal.chatId, proposal.threadId, ref) : null;
      if (link !== null) out.push(`     link: ${link}`);
    }
    out.push(`     started ${step.startedAt ?? 'never'}, finished ${step.finishedAt ?? 'never'}, attempts ${step.attemptCount}`);
  }
  if (report.steps.length === 0) out.push('  none');
  out.push('');
  out.push(`receipts: ${report.receipts.length} stored${report.receipts.length === 0 ? '' : `, ${report.receipts.map((r) => `${r.stepType} ${r.status}`).join('; ')}`}`);
  if (report.otherStartedSteps > 0) {
    out.push(`note: ${report.otherStartedSteps} step(s) of other proposals in this database also started a write. Check they belong to other runs.`);
  }
  out.push('');
  out.push('checks:');
  for (const entry of report.checks) out.push(`  ${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name} (${entry.detail})`);
  out.push('');
  out.push('still to confirm by hand:');
  out.push('  [ ] the glasses receipt screen showed both provider IDs (screenshot attached)');
  out.push('  [ ] the Notion page above exists in the test workspace');
  out.push('  [ ] the Telegram reply above is visible in the test topic');
  out.push('  [ ] the run used the fixed template draft, no planner and no voice');
  out.push('');
  out.push('This entry holds identifiers and timestamps only: no message text, titles, tokens or payloads.');
  return out;
}

export interface CliIo {
  write: (line: string) => void;
  clock?: Clock;
  /** Resolves the deployed commit. Defaults to DEPLOYED_COMMIT in the app root, then git. */
  commit?: () => string | null;
}

export function defaultCommit(): string | null {
  try {
    const file = `${ROOT}DEPLOYED_COMMIT`;
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/.test(value)) return value;
    }
  } catch {
    // fall through to git
  }
  try {
    const value = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString('utf8').trim();
    return /^[0-9a-f]{7,40}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

interface Args {
  runId: string | null;
  proposalId: string | null;
  db: string | null;
  commit: string | null;
  environment: string | null;
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { runId: null, proposalId: null, db: null, commit: null, environment: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const keys: Record<string, keyof Args> = {
      '--run-id': 'runId',
      '--proposal': 'proposalId',
      '--db': 'db',
      '--commit': 'commit',
      '--environment': 'environment',
    };
    const key = keys[flag];
    if (key === undefined) throw new ReportError(`unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new ReportError(`${flag} needs a value`);
    args[key] = value;
    index += 1;
  }
  return args;
}

/** Runs the report and returns the exit code. */
export function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIo): number {
  let db: DatabaseSync | null = null;
  try {
    const args = parseArgs(argv);
    if (args.runId === null) throw new ReportError('--run-id is required, for example --run-id p0-04-20261125.');
    if (!RUN_ID.test(args.runId)) throw new ReportError('--run-id needs 4 to 64 letters, digits, "_" or "-".');
    const dbPath = args.db ?? env.DB_PATH?.trim() ?? env.DATABASE_PATH?.trim() ?? '';
    if (dbPath === '' || dbPath === ':memory:') throw new ReportError('give the database file with --db or DB_PATH (for example /var/lib/agsemo/agsemo.db).');
    if (!existsSync(dbPath)) throw new ReportError(`database file not found: ${dbPath}`);
    db = new DatabaseSync(dbPath, { readOnly: true });
    const report = buildReport(db, {
      runId: args.runId,
      proposalId: args.proposalId,
      commit: args.commit ?? (io.commit ?? defaultCommit)(),
      environment: args.environment ?? (env.PUBLIC_API_BASE?.trim() ? `server ${env.PUBLIC_API_BASE.trim()}` : null),
      ...(io.clock === undefined ? {} : { clock: io.clock }),
    });
    for (const line of renderReport(report)) io.write(line);
    return report.status === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof ReportError) {
      io.write(`p0-04-report: ${error.message}`);
      return 2;
    }
    io.write(`p0-04-report: could not read the database (${(error as { code?: string }).code ?? 'error'}). Run it as a user that can read the file.`);
    return 2;
  } finally {
    db?.close();
  }
}

if (import.meta.main && !printHelpIfAsked(process.argv.slice(2), import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env, { write: (line) => process.stdout.write(`${line}\n`) });
}
