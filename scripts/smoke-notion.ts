// Opt-in smoke run against one Notion data source: schema check, a bounded query, and (only with
// --write) one created test page.
//
//   node --env-file-if-exists=.env scripts/smoke-notion.ts [--write] [--run-id <id>]
//
// Reads NOTION_TOKEN, NOTION_DATA_SOURCE_ID, NOTION_API_BASE_URL, NOTION_API_VERSION and
// NOTION_PROJECT. Without --write nothing is written. With --write exactly one page is created and
// never retried; its id is printed. The smoke counts as a live record only when the base URL is the
// real Notion API, and the output says so.

import { randomBytes } from 'node:crypto';
import { checkedApiBaseUrl } from '../src/adapters/notion/base-url.ts';
import { createNotionAdapter } from '../src/adapters/notion/index.ts';
import type { NotionTaskSummary } from '../src/agsemo/core/ports.ts';

const LIVE_API_BASE_URL = 'https://api.notion.com';
const DEFAULT_API_VERSION = '2025-09-03';
const RUN_ID = /^[A-Za-z0-9_-]{4,64}$/;

export interface SmokeOptions {
  argv?: string[];
  fetch?: typeof fetch;
  /** Receives every line the script prints. Defaults to stdout. */
  write?: (line: string) => void;
}

export interface SmokeResult {
  live: boolean;
  apiVersion: string;
  runId: string;
  schemaOk: boolean;
  tasks: NotionTaskSummary[];
  wrote: boolean;
  /** SUCCEEDED, FAILED or UNKNOWN when --write was given, null otherwise. */
  createStatus: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | null;
  pageId: string | null;
  requestId: string | null;
}

export class SmokeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokeError';
  }
}

function parseArgs(argv: string[]): { write: boolean; runId: string | null } {
  let write = false;
  let runId: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--write') {
      write = true;
    } else if (arg === '--run-id') {
      runId = argv[index + 1] ?? null;
      index += 1;
      if (runId === null || !RUN_ID.test(runId)) throw new SmokeError('--run-id needs 4 to 64 letters, digits, "_" or "-".');
    } else {
      throw new SmokeError(`unknown argument: ${arg}. Options: --write, --run-id <id>.`);
    }
  }
  return { write, runId };
}

/** Runs the smoke. Throws SmokeError for a configuration problem or a failed step. */
export async function smokeNotion(env: Record<string, string | undefined>, options: SmokeOptions = {}): Promise<SmokeResult> {
  const out = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const { write, runId: givenRunId } = parseArgs(options.argv ?? []);

  const token = env.NOTION_TOKEN?.trim() || null;
  const dataSourceId = env.NOTION_DATA_SOURCE_ID?.trim() || null;
  const missing = [token === null ? 'NOTION_TOKEN' : null, dataSourceId === null ? 'NOTION_DATA_SOURCE_ID' : null].filter(Boolean);
  if (token === null || dataSourceId === null) throw new SmokeError(`refusing to run without ${missing.join(' and ')}.`);
  let apiBaseUrl: string;
  try {
    apiBaseUrl = checkedApiBaseUrl(env.NOTION_API_BASE_URL?.trim() || LIVE_API_BASE_URL);
  } catch (error) {
    throw new SmokeError(error instanceof Error ? error.message : 'NOTION_API_BASE_URL is not usable');
  }
  const apiVersion = env.NOTION_API_VERSION?.trim() || DEFAULT_API_VERSION;
  const project = env.NOTION_PROJECT?.trim() || null;
  const live = apiBaseUrl === LIVE_API_BASE_URL;
  const runId = givenRunId ?? `smoke_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;

  const adapter = createNotionAdapter({
    token,
    apiBaseUrl,
    apiVersion,
    dataSourceId,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const result: SmokeResult = {
    live,
    apiVersion,
    runId,
    schemaOk: false,
    tasks: [],
    wrote: false,
    createStatus: null,
    pageId: null,
    requestId: null,
  };

  out(`Notion API version: ${apiVersion}`);
  out(`Target: ${live ? 'the live Notion API' : 'a non-live base URL (this run is not a live record)'}`);
  out(`Run id: ${runId}`);

  const schema = await adapter.checkSchema();
  if (!schema.ok) throw new SmokeError(`schema check failed: ${schema.message}`);
  result.schemaOk = true;
  out('Schema check: ok.');

  const listed = await adapter.listOpenTasks({ project, limit: 30 });
  if (!listed.ok) throw new SmokeError(`query failed: ${listed.errorCode}`);
  result.tasks = listed.tasks;
  out(`Query: ${listed.tasks.length} open task(s)${project === null ? '' : ` for project ${project}`}.`);
  for (const task of listed.tasks.slice(0, 5)) out(`  - [${task.status}] ${task.title} (${task.id})`);

  if (!write) {
    out('No write: pass --write to create one test page.');
    return result;
  }

  const requestId = `req_${runId}`;
  result.wrote = true;
  result.requestId = requestId;
  const created = await adapter.createTask({
    title: `agsemo smoke test ${runId}`,
    due: null,
    project: null,
    sourceUrl: null,
    requestId,
  });
  result.createStatus = created.status === 'SUCCEEDED' || created.status === 'FAILED' ? created.status : 'UNKNOWN';
  if (created.status === 'SUCCEEDED' && created.providerRef !== null) {
    result.pageId = created.providerRef;
    out(`Created page: ${created.providerRef}`);
    out(`RequestId: ${requestId}`);
    out(live ? 'Record this page id and the API version above as the S7 evidence.' : 'Fake server run: S7 stays NOT_RUN until this is run against the live API.');
    return result;
  }
  if (created.status === 'UNKNOWN') {
    throw new SmokeError(`the create result is UNKNOWN (${created.errorCode ?? 'no code'}); it was not retried. Look for RequestId ${requestId} in the data source by hand.`);
  }
  throw new SmokeError(`the create failed (${created.errorCode ?? 'no code'}); nothing was retried.`);
}

if (import.meta.main) {
  smokeNotion(process.env, { argv: process.argv.slice(2) }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
