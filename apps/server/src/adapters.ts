import { createAnthropicDraftProvider } from '../../../src/adapters/anthropic/index.ts';
import { createNotionAdapter } from '../../../src/adapters/notion/index.ts';
import { createOpenRouterDraftProvider } from '../../../src/adapters/openrouter/index.ts';
import { createTelegramReplier } from '../../../src/adapters/telegram/index.ts';
import { createWhisperTranscriber, DEFAULT_STT_BASE_URL } from '../../../src/adapters/whisper/index.ts';
import type {
  AdapterResult,
  DraftProvider,
  Logger,
  NotionContextReader,
  NotionSchemaChecker,
  NotionTasks,
  Planner,
  TelegramReplier,
  Transcriber,
} from '../../../src/agsemo/core/ports.ts';
import { createPlanner } from '../../../src/agsemo/packs/work/index.ts';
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

const QUIET_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** One model backend from its configuration. Keys and URLs never leave this function except to the provider. */
function buildDraftProvider(
  kind: 'anthropic' | 'openrouter',
  settings: { apiKey: string; apiBaseUrl: string | null; model: string | null },
): DraftProvider {
  if (kind === 'anthropic') {
    return createAnthropicDraftProvider({
      apiKey: settings.apiKey,
      ...(settings.apiBaseUrl === null ? {} : { baseURL: settings.apiBaseUrl }),
      ...(settings.model === null ? {} : { model: settings.model }),
    });
  }
  return createOpenRouterDraftProvider({
    apiKey: settings.apiKey,
    model: settings.model ?? '',
    ...(settings.apiBaseUrl === null ? {} : { baseUrl: settings.apiBaseUrl }),
  });
}

/** Real adapters where configuration exists, disabled ones elsewhere. Base URLs come from config. */
export function buildAdapters(config: Config, overrides: Partial<Adapters> = {}, logger?: Logger): Adapters {
  const adapters = disabledAdapters();
  const quiet = logger ?? QUIET_LOGGER;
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
  if (config.planner.provider !== 'none' && config.planner.apiKey !== null && overrides.planner === undefined) {
    const { backup } = config.planner;
    adapters.planner = createPlanner({
      primary: buildDraftProvider(config.planner.provider, {
        apiKey: config.planner.apiKey,
        apiBaseUrl: config.planner.apiBaseUrl,
        model: config.planner.model,
      }),
      backup:
        backup.provider !== 'none' && backup.apiKey !== null
          ? buildDraftProvider(backup.provider, { apiKey: backup.apiKey, apiBaseUrl: backup.apiBaseUrl, model: backup.model })
          : null,
      logger: quiet,
      timeoutMs: config.planner.timeoutMs,
      defaultTimezone: config.defaultTimezone,
    });
  }
  if (config.stt.model !== null && overrides.transcriber === undefined) {
    adapters.transcriber = createWhisperTranscriber({
      apiBaseUrl: config.stt.apiBaseUrl ?? DEFAULT_STT_BASE_URL,
      apiKey: config.stt.apiKey ?? undefined,
      model: config.stt.model,
      timeoutMs: config.stt.timeoutMs,
      logger: quiet,
    });
  }
  return { ...adapters, ...overrides };
}
