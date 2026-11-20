import { createNotionAdapter } from '../../../src/adapters/notion/index.ts';
import { createTelegramReplier } from '../../../src/adapters/telegram/index.ts';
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

/** Real adapters where configuration exists, disabled ones elsewhere. Base URLs come from config. */
export function buildAdapters(config: Config, overrides: Partial<Adapters> = {}, logger?: Logger): Adapters {
  const adapters = disabledAdapters();
  if (config.telegram.botToken !== null && overrides.telegram === undefined) {
    const botToken = config.telegram.botToken;
    adapters.telegram = createTelegramReplier({
      botToken,
      apiBaseUrl: config.telegram.apiBaseUrl,
      allowedChatId: config.telegram.allowedChatId,
      allowedThreadId: config.telegram.allowedThreadId,
      logger,
    });
  }
  const notionOverridden = overrides.notion !== undefined || overrides.notionContext !== undefined;
  if (config.notion.token !== null && config.notion.dataSourceId !== null && !notionOverridden) {
    const token = config.notion.token;
    const dataSourceId = config.notion.dataSourceId;
    const notion = createNotionAdapter({
      token,
      apiBaseUrl: config.notion.apiBaseUrl,
      apiVersion: config.notion.apiVersion,
      dataSourceId,
      timeZone: config.defaultTimezone,
    });
    adapters.notion = notion;
    adapters.notionContext = notion;
    adapters.notionSchema = notion;
  }
  return { ...adapters, ...overrides };
}
