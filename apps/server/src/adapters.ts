import { createNotionAdapter } from '../../../src/adapters/notion/index.ts';
import { createTelegramReplier } from '../../../src/adapters/telegram/index.ts';
import { isApiError } from '../../../src/agsemo/core/errors.ts';
import type {
  AdapterResult,
  Logger,
  NotionContextReader,
  NotionSchemaChecker,
  NotionTasks,
  Planner,
  TelegramReplier,
  Transcriber,
} from '../../../src/agsemo/core/ports.ts';
import type { Config } from './config.ts';

export interface Adapters {
  telegram: TelegramReplier;
  notion: NotionTasks;
  notionContext: NotionContextReader;
  /** Present only when a real Notion adapter is configured. */
  notionSchema: NotionSchemaChecker | null;
  transcriber: Transcriber;
  planner: Planner;
}

const NOT_CONFIGURED = 'ADAPTER_NOT_CONFIGURED';

function failed(): AdapterResult {
  return { status: 'FAILED', providerRef: null, errorCode: NOT_CONFIGURED };
}

/** Adapters for providers that are not configured. Nothing leaves the process. */
export function disabledAdapters(): Adapters {
  return {
    telegram: { sendReply: async () => failed() },
    notion: { createTask: async () => failed() },
    notionContext: { listOpenTasks: async () => ({ ok: false, errorCode: NOT_CONFIGURED }) },
    notionSchema: null,
    transcriber: { transcribe: async () => ({ ok: false, errorCode: NOT_CONFIGURED }) },
    planner: { plan: async () => ({ ok: false, errorCode: NOT_CONFIGURED }) },
  };
}

/** Builds a real adapter, or returns null with a warning while its module is still a stub. */
function tryBuild<T>(name: string, logger: Logger | undefined, build: () => T): T | null {
  try {
    return build();
  } catch (error) {
    if (!isApiError(error) || error.code !== 'NOT_IMPLEMENTED') throw error;
    logger?.warn('adapter.unavailable', { adapter: name, reason: 'not implemented' });
    return null;
  }
}

/**
 * Real adapters where configuration exists, disabled ones elsewhere. Base URLs come from config.
 * An adapter whose module is not implemented yet stays disabled instead of failing startup.
 */
export function buildAdapters(config: Config, overrides: Partial<Adapters> = {}, logger?: Logger): Adapters {
  const adapters = disabledAdapters();
  if (config.telegram.botToken !== null && overrides.telegram === undefined) {
    const botToken = config.telegram.botToken;
    const telegram = tryBuild('telegram', logger, () =>
      createTelegramReplier({ botToken, apiBaseUrl: config.telegram.apiBaseUrl }),
    );
    if (telegram !== null) adapters.telegram = telegram;
  }
  const notionOverridden = overrides.notion !== undefined || overrides.notionContext !== undefined;
  if (config.notion.token !== null && config.notion.dataSourceId !== null && !notionOverridden) {
    const token = config.notion.token;
    const dataSourceId = config.notion.dataSourceId;
    const notion = tryBuild('notion', logger, () =>
      createNotionAdapter({
        token,
        apiBaseUrl: config.notion.apiBaseUrl,
        apiVersion: config.notion.apiVersion,
        dataSourceId,
      }),
    );
    if (notion !== null) {
      adapters.notion = notion;
      adapters.notionContext = notion;
      adapters.notionSchema = notion;
    }
  }
  return { ...adapters, ...overrides };
}
