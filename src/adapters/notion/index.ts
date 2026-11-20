import type { IsoTimestamp } from '../../../contracts/agsemo.types.ts';
import type {
  AdapterResult,
  NotionAdapter,
  NotionCreateTaskRequest,
  NotionReadResult,
  NotionSchemaCheckResult,
  NotionTaskQuery,
  NotionTaskSummary,
} from '../../agsemo/core/ports.ts';
import { checkedApiBaseUrl } from './base-url.ts';
import { isValidTimeZone, notionStartToUtc, toLocalWallTime } from './dates.ts';
import { notionRequest } from './http.ts';
import type { NotionHttpOptions, NotionHttpOutcome } from './http.ts';
import { MIN_API_VERSION, PROP, STATUS_DONE, STATUS_TODO, analyzeSchema, isSupportedApiVersion, normalizeId } from './schema.ts';
import type { ProjectPropertyType } from './schema.ts';

export { PROP, STATUS_DOING, STATUS_DONE, STATUS_OPTIONS, STATUS_TODO } from './schema.ts';

export interface NotionAdapterOptions {
  token: string;
  /** Notion API base URL. Tests point this at a local fake. */
  apiBaseUrl: string;
  apiVersion: string;
  dataSourceId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * IANA zone in which a date-only Due is read: it becomes the start of that day there, so a viewer
   * in the same zone sees the same calendar day. Defaults to UTC.
   */
  timeZone?: string;
}

/** No query ever returns more than this many tasks, and there is no pagination beyond it. */
export const MAX_OPEN_TASKS = 30;
const DEFAULT_TIMEOUT_MS = 10_000;
const NOTION_TEXT_LIMIT = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function plainText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => (isRecord(part) && typeof part.plain_text === 'string' ? part.plain_text : ''))
    .join('');
}

/** Stable error code from the Notion error body, or from the HTTP status when there is none. */
function errorCodeFor(status: number, body: unknown): string {
  if (isRecord(body) && typeof body.code === 'string' && /^[a-z][a-z_]{0,60}$/.test(body.code)) {
    return `NOTION_${body.code.toUpperCase()}`;
  }
  return `NOTION_HTTP_${status}`;
}

function outcomeCode(outcome: Exclude<NotionHttpOutcome, { kind: 'response' }>): string {
  return outcome.kind === 'timeout' ? 'NOTION_TIMEOUT' : 'NOTION_NETWORK';
}

/** Bounded query of open tasks, create task, and startup schema check against one data source. */
export function createNotionAdapter(options: NotionAdapterOptions): NotionAdapter {
  const http: NotionHttpOptions = {
    token: options.token,
    apiBaseUrl: checkedApiBaseUrl(options.apiBaseUrl),
    apiVersion: options.apiVersion,
    fetch: options.fetch ?? fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const dataSourceId = options.dataSourceId;
  const dateOnlyZone = options.timeZone ?? 'UTC';
  const dataSourcePath = `/v1/data_sources/${encodeURIComponent(dataSourceId)}`;
  let projectType: ProjectPropertyType | null = null;
  let projectOptions: string[] = [];
  const versionSupported = isSupportedApiVersion(options.apiVersion);

  const scrub = (text: string): string => text.split(options.token).join('[redacted]');

  async function checkSchema(): Promise<NotionSchemaCheckResult> {
    if (!versionSupported) {
      return {
        ok: false,
        message: `NOTION_API_VERSION must be ${MIN_API_VERSION} or newer to use data sources (configured: ${options.apiVersion.slice(0, 40)})`,
      };
    }
    const outcome = await notionRequest(http, 'GET', dataSourcePath);
    if (outcome.kind !== 'response') {
      return {
        ok: false,
        message: `the Notion data source could not be read (${outcomeCode(outcome)}); check NOTION_API_BASE_URL and the network`,
      };
    }
    if (outcome.status !== 200) {
      const hint =
        outcome.status === 401
          ? 'the token was rejected'
          : outcome.status === 404 || outcome.status === 403
            ? 'the data source does not exist or is not shared with the integration'
            : 'unexpected response';
      const detail = isRecord(outcome.body) && typeof outcome.body.message === 'string' ? `: ${outcome.body.message.slice(0, 200)}` : '';
      return {
        ok: false,
        message: scrub(`the Notion data source could not be read (HTTP ${outcome.status}, ${hint})${detail}`),
      };
    }
    const analysis = analyzeSchema(outcome.body, dataSourceId);
    if (analysis.problems.length > 0) {
      return { ok: false, message: `the Notion data source does not match the required schema: ${analysis.problems.join('; ')}` };
    }
    projectType = analysis.projectType;
    projectOptions = analysis.projectOptions;
    return { ok: true };
  }

  /** The Project property type, read from the data source once. Reads only. */
  async function ensureProjectType(): Promise<{ ok: true; type: ProjectPropertyType } | { ok: false; errorCode: string }> {
    if (projectType === null) {
      const check = await checkSchema();
      if (!check.ok || projectType === null) {
        return { ok: false, errorCode: check.ok ? 'NOTION_SCHEMA_MISMATCH' : 'NOTION_SCHEMA_UNAVAILABLE' };
      }
    }
    return { ok: true, type: projectType };
  }

  function summarize(page: unknown, project: string | null, type: ProjectPropertyType | null): NotionTaskSummary | null {
    if (!isRecord(page) || page.object !== 'page' || typeof page.id !== 'string') return null;
    if (page.in_trash === true || page.archived === true || page.is_archived === true) return null;
    const parent = asRecord(page.parent);
    if (typeof parent.data_source_id === 'string' && normalizeId(parent.data_source_id) !== normalizeId(dataSourceId)) return null;
    const props = asRecord(page.properties);

    const statusProp = asRecord(props[PROP.status]);
    const statusSelect = isRecord(statusProp.select) ? statusProp.select : null;
    const status = statusSelect !== null && typeof statusSelect.name === 'string' ? statusSelect.name : '';
    if (status === STATUS_DONE) return null;

    if (project !== null) {
      const projectProp = asRecord(props[PROP.project]);
      let actual: string | null = null;
      if (type === 'select') {
        const select = isRecord(projectProp.select) ? projectProp.select : null;
        actual = select !== null && typeof select.name === 'string' ? select.name : null;
      } else if (type === 'rich_text') {
        actual = plainText(projectProp.rich_text);
      }
      if (actual !== project) return null;
    }

    const nameProp = asRecord(props[PROP.name]);
    const dueProp = asRecord(props[PROP.due]);
    const due = isRecord(dueProp.date) ? dueProp.date : null;
    const dueAt: IsoTimestamp | null = due === null ? null : notionStartToUtc(due.start, due.time_zone, dateOnlyZone);
    return {
      id: page.id,
      title: plainText(nameProp.title),
      status,
      dueAt,
      url: typeof page.url === 'string' ? page.url : null,
    };
  }

  async function listOpenTasks(query: NotionTaskQuery): Promise<NotionReadResult> {
    const limit = Number.isFinite(query.limit) ? Math.min(MAX_OPEN_TASKS, Math.floor(query.limit)) : MAX_OPEN_TASKS;
    if (limit < 1) return { ok: true, tasks: [] };
    if (!versionSupported) return { ok: false, errorCode: 'NOTION_UNSUPPORTED_API_VERSION' };

    const conditions: unknown[] = [{ property: PROP.status, select: { does_not_equal: STATUS_DONE } }];
    let type: ProjectPropertyType | null = null;
    if (query.project !== null) {
      const resolved = await ensureProjectType();
      if (!resolved.ok) return { ok: false, errorCode: resolved.errorCode };
      type = resolved.type;
      conditions.push(
        type === 'select'
          ? { property: PROP.project, select: { equals: query.project } }
          : { property: PROP.project, rich_text: { equals: query.project } },
      );
    }

    const outcome = await notionRequest(http, 'POST', `${dataSourcePath}/query`, {
      filter: conditions.length === 1 ? conditions[0] : { and: conditions },
      sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
      page_size: limit,
    });
    if (outcome.kind !== 'response') return { ok: false, errorCode: outcomeCode(outcome) };
    if (outcome.status !== 200) return { ok: false, errorCode: errorCodeFor(outcome.status, outcome.body) };
    if (!isRecord(outcome.body) || !Array.isArray(outcome.body.results)) return { ok: false, errorCode: 'NOTION_BAD_RESPONSE' };

    const tasks: NotionTaskSummary[] = [];
    for (const page of outcome.body.results) {
      const task = summarize(page, query.project, type);
      if (task !== null) tasks.push(task);
      if (tasks.length >= limit) break;
    }
    return { ok: true, tasks };
  }

  function failed(errorCode: string): AdapterResult {
    return { status: 'FAILED', providerRef: null, errorCode };
  }

  async function createTask(request: NotionCreateTaskRequest): Promise<AdapterResult> {
    // Everything that can be refused locally is refused before any request leaves: FAILED is only
    // honest while nothing was sent.
    const title = request.title.trim();
    if (title.length === 0 || title.length > NOTION_TEXT_LIMIT) return failed('NOTION_INVALID_TITLE');
    if (request.requestId.length === 0 || request.requestId.length > NOTION_TEXT_LIMIT) return failed('NOTION_INVALID_REQUEST_ID');
    if (!versionSupported) return failed('NOTION_UNSUPPORTED_API_VERSION');

    const properties: Record<string, unknown> = {
      [PROP.name]: { title: [{ type: 'text', text: { content: title } }] },
      [PROP.status]: { select: { name: STATUS_TODO } },
      [PROP.requestId]: { rich_text: [{ type: 'text', text: { content: request.requestId } }] },
    };

    if (request.due !== null) {
      if (!isValidTimeZone(request.due.timezone) || Number.isNaN(Date.parse(request.due.at))) return failed('NOTION_INVALID_DUE');
      properties[PROP.due] = {
        date: { start: toLocalWallTime(request.due.at, request.due.timezone), end: null, time_zone: request.due.timezone },
      };
    }
    if (request.sourceUrl !== null) properties[PROP.source] = { url: request.sourceUrl };

    if (request.project !== null) {
      if (request.project.length === 0 || request.project.length > NOTION_TEXT_LIMIT) return failed('NOTION_INVALID_PROJECT');
      const resolved = await ensureProjectType();
      if (!resolved.ok) return failed(resolved.errorCode);
      if (resolved.type === 'select') {
        if (request.project.includes(',')) return failed('NOTION_INVALID_PROJECT');
        // A select value that is not an existing option would make Notion add the option. The
        // options may have grown since the first read, so read once more before refusing.
        if (!projectOptions.includes(request.project)) {
          const refreshed = await checkSchema();
          if (!refreshed.ok) return failed('NOTION_SCHEMA_UNAVAILABLE');
          if (!projectOptions.includes(request.project)) return failed('NOTION_INVALID_PROJECT');
        }
        properties[PROP.project] = { select: { name: request.project } };
      } else {
        properties[PROP.project] = { rich_text: [{ type: 'text', text: { content: request.project } }] };
      }
    }

    const outcome = await notionRequest(http, 'POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: dataSourceId },
      properties,
    });

    // From here the request may have reached Notion. Anything that is not a clear answer is UNKNOWN.
    if (outcome.kind !== 'response') return { status: 'UNKNOWN', providerRef: null, errorCode: outcomeCode(outcome) };
    const { status, body } = outcome;
    if (status >= 200 && status < 300) {
      if (isRecord(body) && typeof body.id === 'string' && body.id.length > 0 && (body.object === undefined || body.object === 'page')) {
        return { status: 'SUCCEEDED', providerRef: body.id, errorCode: null };
      }
      return { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_BAD_RESPONSE' };
    }
    // 408 and 409 do not say whether the page was created, so they stay unresolved.
    if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
      return failed(errorCodeFor(status, body));
    }
    return { status: 'UNKNOWN', providerRef: null, errorCode: errorCodeFor(status, body) };
  }

  return { listOpenTasks, createTask, checkSchema };
}
