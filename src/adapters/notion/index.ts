import { notImplemented } from '../../agsemo/core/errors.ts';
import type { NotionAdapter } from '../../agsemo/core/ports.ts';

export interface NotionAdapterOptions {
  token: string;
  /** Notion API base URL. Tests point this at a local fake. */
  apiBaseUrl: string;
  apiVersion: string;
  dataSourceId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Bounded query of open tasks, create task, and startup schema check against one data source. */
export function createNotionAdapter(_options: NotionAdapterOptions): NotionAdapter {
  throw notImplemented('Notion adapter');
}
