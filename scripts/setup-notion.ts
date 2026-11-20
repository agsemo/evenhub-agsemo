// Creates a synthetic test database with the properties agsemo needs, plus a few synthetic tasks.
//
//   NOTION_TOKEN=... NOTION_PARENT_PAGE_ID=... node scripts/setup-notion.ts [--dry-run]
//
// The parent page must be shared with the integration. The script prints the data source id to put
// into NOTION_DATA_SOURCE_ID. It only ever creates new objects: nothing existing is changed or removed.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkedApiBaseUrl } from '../src/adapters/notion/base-url.ts';
import { createNotionAdapter } from '../src/adapters/notion/index.ts';
import { PROP, STATUS_OPTIONS } from '../src/adapters/notion/schema.ts';

const DEFAULT_API_BASE_URL = 'https://api.notion.com';
const DEFAULT_API_VERSION = '2025-09-03';
const DATABASE_TITLE = 'agsemo synthetic tasks';
const PROJECTS = ['Apollo', 'Borealis'] as const;
const TIMEOUT_MS = 15_000;
const PAGE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

interface SyntheticTask {
  title: string;
  status: string;
  project: string | null;
  due: { start: string; time_zone: string | null } | null;
  source: string | null;
}

export interface SetupOptions {
  argv?: string[];
  fetch?: typeof fetch;
  /** Receives every line the script prints. Defaults to stdout. */
  write?: (line: string) => void;
}

export interface SetupPlan {
  parentPageId: string;
  databaseTitle: string;
  properties: Record<string, unknown>;
  tasks: SyntheticTask[];
}

export interface SetupResult {
  dryRun: boolean;
  plan: SetupPlan;
  databaseId: string | null;
  dataSourceId: string | null;
  createdTaskIds: string[];
}

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

function loadTasks(): SyntheticTask[] {
  const file = fileURLToPath(new URL('../fixtures/notion/tasks.synthetic.json', import.meta.url));
  return JSON.parse(readFileSync(file, 'utf8')) as SyntheticTask[];
}

function colorFor(index: number): string {
  return ['purple', 'orange', 'blue', 'green', 'pink', 'yellow'][index % 6]!;
}

/** The database definition and the synthetic rows. Pure. */
export function buildSetupPlan(parentPageId: string): SetupPlan {
  return {
    parentPageId,
    databaseTitle: DATABASE_TITLE,
    properties: {
      [PROP.name]: { type: 'title', title: {} },
      [PROP.status]: {
        type: 'select',
        select: { options: STATUS_OPTIONS.map((name, index) => ({ name, color: ['gray', 'blue', 'green'][index] })) },
      },
      [PROP.due]: { type: 'date', date: {} },
      [PROP.source]: { type: 'url', url: {} },
      [PROP.requestId]: { type: 'rich_text', rich_text: {} },
      [PROP.project]: {
        type: 'select',
        select: { options: PROJECTS.map((name, index) => ({ name, color: colorFor(index) })) },
      },
    },
    tasks: loadTasks(),
  };
}

function taskProperties(task: SyntheticTask): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    [PROP.name]: { title: [{ type: 'text', text: { content: task.title } }] },
    [PROP.status]: { select: { name: task.status } },
  };
  if (task.due !== null) {
    properties[PROP.due] = {
      date: { start: task.due.start, end: null, ...(task.due.time_zone === null ? {} : { time_zone: task.due.time_zone }) },
    };
  }
  if (task.source !== null) properties[PROP.source] = { url: task.source };
  if (task.project !== null) properties[PROP.project] = { select: { name: task.project } };
  return properties;
}

function describePlan(plan: SetupPlan, parentLabel: string): string[] {
  const lines = [
    `Create a database "${plan.databaseTitle}" under page ${parentLabel} with these properties:`,
    ...Object.entries(plan.properties).map(([name, value]) => `  - ${name}: ${(value as { type: string }).type}`),
    `  Status options: ${STATUS_OPTIONS.join(', ')}`,
    `  Project options: ${PROJECTS.join(', ')}`,
    `Create ${plan.tasks.length} synthetic tasks:`,
    ...plan.tasks.map((task) => `  - [${task.status}] ${task.title} (${task.project ?? 'no project'})`),
    'Nothing existing is changed or deleted.',
  ];
  return lines;
}

interface Call {
  status: number;
  body: unknown;
  /** True when the answer does not settle whether a write took effect. */
  unsettled: boolean;
}

const MAYBE_CREATED = 'The object may already exist: check the parent page or data source in Notion before running again, or a duplicate is created.';

/** A write whose answer was not a clear success or a clear refusal may still have been applied. */
function isUnsettled(status: number, bodyReadable: boolean): boolean {
  if (status >= 200 && status < 300) return !bodyReadable;
  return status >= 500 || status === 408 || status === 409 || (status >= 300 && status < 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Creates the synthetic test database with the required properties. */
export async function setupNotion(env: Record<string, string | undefined>, options: SetupOptions = {}): Promise<SetupResult> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const argv = options.argv ?? [];
  const unknown = argv.filter((arg) => arg !== '--dry-run');
  if (unknown.length > 0) throw new SetupError(`unknown argument: ${unknown[0]}. The only option is --dry-run.`);
  const dryRun = argv.includes('--dry-run');

  const token = env.NOTION_TOKEN?.trim() || null;
  const parentPageId = env.NOTION_PARENT_PAGE_ID?.trim() || null;
  const rawBaseUrl = env.NOTION_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL;
  const apiVersion = env.NOTION_API_VERSION?.trim() || DEFAULT_API_VERSION;

  if (dryRun) {
    // A dry run makes no request, so it needs no credentials; it only shows what a real run would do.
    const plan = buildSetupPlan(parentPageId ?? '<NOTION_PARENT_PAGE_ID>');
    write('Dry run: no request is sent.');
    for (const line of describePlan(plan, parentPageId ?? '<NOTION_PARENT_PAGE_ID>')) write(line);
    const missing = [token === null ? 'NOTION_TOKEN' : null, parentPageId === null ? 'NOTION_PARENT_PAGE_ID' : null].filter(Boolean);
    if (missing.length > 0) write(`A real run needs: ${missing.join(', ')}.`);
    return { dryRun: true, plan, databaseId: null, dataSourceId: null, createdTaskIds: [] };
  }

  const missing = [token === null ? 'NOTION_TOKEN' : null, parentPageId === null ? 'NOTION_PARENT_PAGE_ID' : null].filter(Boolean);
  if (token === null || parentPageId === null) {
    throw new SetupError(`refusing to run without ${missing.join(' and ')}. Use --dry-run to see the plan without credentials.`);
  }
  if (!PAGE_ID.test(parentPageId)) throw new SetupError('NOTION_PARENT_PAGE_ID must be a Notion page id (32 hex characters, dashes optional).');

  let apiBaseUrl: string;
  try {
    apiBaseUrl = checkedApiBaseUrl(rawBaseUrl);
  } catch (error) {
    throw new SetupError(error instanceof Error ? error.message : 'NOTION_API_BASE_URL is not usable');
  }

  const plan = buildSetupPlan(parentPageId);
  const doFetch = options.fetch ?? fetch;

  const call = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<Call> => {
    let response: Response;
    try {
      response = await doFetch(`${apiBaseUrl}${path}`, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': apiVersion,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      const hint = method === 'POST' ? ` ${MAYBE_CREATED}` : '';
      throw new SetupError(`${method} ${path} did not complete (timeout or network error). Check NOTION_API_BASE_URL and the network.${hint}`);
    }
    let parsed: unknown;
    let readable = true;
    try {
      const text = await response.text();
      parsed = text.length === 0 ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
      readable = false;
    }
    return { status: response.status, body: parsed, unsettled: method === 'POST' && isUnsettled(response.status, readable && parsed !== undefined) };
  };

  const fail = (what: string, result: Call): SetupError => {
    const code = isRecord(result.body) && typeof result.body.code === 'string' ? ` (${result.body.code})` : '';
    const hint = result.unsettled ? ` ${MAYBE_CREATED}` : '';
    return new SetupError(`${what} failed with HTTP ${result.status}${code}.${hint}`);
  };

  const created = await call('POST', '/v1/databases', {
    parent: { type: 'page_id', page_id: parentPageId },
    title: [{ type: 'text', text: { content: plan.databaseTitle } }],
    initial_data_source: { properties: plan.properties },
  });
  if (created.status !== 200 || !isRecord(created.body) || typeof created.body.id !== 'string') {
    throw fail('Creating the database', created);
  }
  const databaseId = created.body.id;
  write(`Created database ${databaseId}.`);

  let dataSourceId: string | null = null;
  const sources = created.body.data_sources;
  if (Array.isArray(sources) && isRecord(sources[0]) && typeof sources[0].id === 'string') dataSourceId = sources[0].id;
  if (dataSourceId === null) {
    const database = await call('GET', `/v1/databases/${encodeURIComponent(databaseId)}`);
    const found = isRecord(database.body) && Array.isArray(database.body.data_sources) ? database.body.data_sources[0] : undefined;
    if (database.status !== 200 || !isRecord(found) || typeof found.id !== 'string') {
      throw new SetupError(`The database ${databaseId} was created but its data source could not be found. Find it in Notion and set NOTION_DATA_SOURCE_ID by hand.`);
    }
    dataSourceId = found.id;
  }
  write(`Data source ${dataSourceId}.`);

  const createdTaskIds: string[] = [];
  for (const task of plan.tasks) {
    const page = await call('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: dataSourceId },
      properties: taskProperties(task),
    });
    if (page.status !== 200 || !isRecord(page.body) || typeof page.body.id !== 'string') {
      throw new SetupError(
        `${fail(`Creating the task "${task.title}"`, page).message} ${createdTaskIds.length} of ${plan.tasks.length} tasks exist in data source ${dataSourceId}; nothing was retried.`,
      );
    }
    createdTaskIds.push(page.body.id);
  }
  write(`Created ${createdTaskIds.length} synthetic tasks.`);

  const check = await createNotionAdapter({
    token,
    apiBaseUrl,
    apiVersion,
    dataSourceId,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  }).checkSchema();
  write(check.ok ? 'Schema check: ok.' : `Schema check: ${check.message}`);
  if (!check.ok) throw new SetupError(`The new data source does not pass the schema check: ${check.message}`);

  write('');
  write('Add these to your .env:');
  write(`NOTION_DATA_SOURCE_ID=${dataSourceId}`);
  write(`NOTION_PROJECT=${PROJECTS[0]}`);
  return { dryRun: false, plan, databaseId, dataSourceId, createdTaskIds };
}

if (import.meta.main) {
  setupNotion(process.env, { argv: process.argv.slice(2) }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
