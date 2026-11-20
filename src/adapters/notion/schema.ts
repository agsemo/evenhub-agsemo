// The properties the adapter reads and writes, and the check that a data source has them.
//
// Properties are addressed by name. The names below are the contract with the data source and the
// schema check enforces them, so a renamed or retyped property stops startup instead of being
// guessed at. There are no property id settings.

/** First Notion API version that serves data source endpoints. */
export const MIN_API_VERSION = '2025-09-03';

export function isSupportedApiVersion(version: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= MIN_API_VERSION;
}

export const PROP = {
  name: 'Name',
  status: 'Status',
  due: 'Due',
  source: 'Source',
  requestId: 'RequestId',
  project: 'Project',
} as const;

export const STATUS_TODO = 'Todo';
export const STATUS_DOING = 'Doing';
export const STATUS_DONE = 'Done';
export const STATUS_OPTIONS = [STATUS_TODO, STATUS_DOING, STATUS_DONE] as const;

export type ProjectPropertyType = 'select' | 'rich_text';

export interface SchemaAnalysis {
  problems: string[];
  projectType: ProjectPropertyType | null;
  /** Option names of a select Project property, empty otherwise. */
  projectOptions: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Notion ids may be written with or without dashes, in any case. */
export function normalizeId(id: string): string {
  return id.replace(/-/g, '').toLowerCase();
}

function describe(config: unknown): string {
  if (!isRecord(config)) return 'missing';
  return typeof config.type === 'string' ? `a ${config.type} property` : 'an unknown property';
}

/** Compares a retrieved data source with what the adapter needs. Pure, never writes. */
export function analyzeSchema(dataSource: unknown, expectedId: string): SchemaAnalysis {
  const problems: string[] = [];
  if (!isRecord(dataSource) || dataSource.object !== 'data_source') {
    return { problems: ['the response is not a Notion data source'], projectType: null, projectOptions: [] };
  }
  if (typeof dataSource.id === 'string' && normalizeId(dataSource.id) !== normalizeId(expectedId)) {
    problems.push('the response describes a different data source than the configured one');
  }
  const properties = isRecord(dataSource.properties) ? dataSource.properties : {};

  const must = (name: string, type: string, expectation: string): Record<string, unknown> | null => {
    const config = properties[name];
    if (isRecord(config) && config.type === type) return config;
    problems.push(`property "${name}" must be ${expectation} (found: ${describe(config)})`);
    return null;
  };

  must(PROP.name, 'title', 'a title property');

  const status = must(PROP.status, 'select', 'a select property');
  if (status !== null) {
    const select = isRecord(status.select) ? status.select : {};
    const names = new Set(
      (Array.isArray(select.options) ? select.options : []).flatMap((option: unknown) =>
        isRecord(option) && typeof option.name === 'string' ? [option.name] : [],
      ),
    );
    const missing = STATUS_OPTIONS.filter((option) => !names.has(option));
    if (missing.length > 0) {
      problems.push(`property "${PROP.status}" is missing the options: ${missing.join(', ')}`);
    }
  }

  must(PROP.due, 'date', 'a date property');
  must(PROP.source, 'url', 'a url property');
  must(PROP.requestId, 'rich_text', 'a rich_text property');

  let projectType: ProjectPropertyType | null = null;
  let projectOptions: string[] = [];
  const project = properties[PROP.project];
  if (isRecord(project) && (project.type === 'select' || project.type === 'rich_text')) {
    projectType = project.type;
    if (project.type === 'select') {
      const select = isRecord(project.select) ? project.select : {};
      projectOptions = (Array.isArray(select.options) ? select.options : []).flatMap((option: unknown) =>
        isRecord(option) && typeof option.name === 'string' ? [option.name] : [],
      );
    }
  } else {
    problems.push(`property "${PROP.project}" must be a select or rich_text property (found: ${describe(project)})`);
  }
  return { problems, projectType, projectOptions };
}
