// Ports: everything the core needs from the outside world.
// Adapters implement these. The planner and transcriber only produce untrusted drafts.

import type { CandidatePlan, IsoTimestamp } from '../../../contracts/agsemo.types.ts';

export interface Clock {
  now(): Date;
  nowMs(): number;
}

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

// ---------------------------------------------------------------------------
// Results of external writes. A timeout after a possible send is UNKNOWN, never FAILED.
// ---------------------------------------------------------------------------

export type AdapterResult =
  | { status: 'SUCCEEDED'; providerRef: string; errorCode: null }
  | { status: 'FAILED'; providerRef: string | null; errorCode: string }
  | { status: 'UNKNOWN'; providerRef: string | null; errorCode: string };

export type AdapterResultStatus = AdapterResult['status'];

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

export interface TelegramReplyRequest {
  /** Decimal string. Resolved by the server, never by a model. */
  chatId: string;
  threadId: string | null;
  replyToMessageId: string | null;
  /** Plain text, sent without a parse mode. */
  text: string;
}

export interface TelegramInlineButton {
  text: string;
  /** 1 to 64 bytes. */
  callbackData: string;
}

/** A bot message in a private chat with a user, such as an answer to a command. */
export interface TelegramPrivateMessage {
  /** Decimal string of a private chat id (a positive user id). */
  chatId: string;
  text: string;
  /** Optional rows of inline callback buttons. */
  inlineButtons?: TelegramInlineButton[][];
}

export interface TelegramReplier {
  /** providerRef on success is the Telegram message_id as a decimal string. Only the allowed group binding is accepted. */
  sendReply(request: TelegramReplyRequest): Promise<AdapterResult>;
  /** Bot answers in a private chat. Never used for confirmed actions. Absent when Telegram is not configured. */
  sendPrivateMessage?(message: TelegramPrivateMessage): Promise<AdapterResult>;
  /** Acknowledges a pressed inline button so the client stops showing progress. */
  answerCallbackQuery?(request: { callbackQueryId: string; text?: string }): Promise<AdapterResult>;
}

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

export interface NotionCreateTaskRequest {
  title: string;
  /** UTC instant plus the timezone it is shown in, or null for no due date. */
  due: { at: IsoTimestamp; timezone: string } | null;
  project: string | null;
  sourceUrl: string | null;
  requestId: string;
}

export interface NotionTasks {
  /** providerRef on success is the created page id. */
  createTask(request: NotionCreateTaskRequest): Promise<AdapterResult>;
}

export interface NotionTaskSummary {
  id: string;
  title: string;
  status: string;
  dueAt: IsoTimestamp | null;
  url: string | null;
}

export interface NotionTaskQuery {
  project: string | null;
  /** The adapter clamps this to 30. */
  limit: number;
}

export type NotionReadResult =
  | { ok: true; tasks: NotionTaskSummary[] }
  | { ok: false; errorCode: string };

export interface NotionContextReader {
  listOpenTasks(query: NotionTaskQuery): Promise<NotionReadResult>;
}

export type NotionSchemaCheckResult = { ok: true } | { ok: false; message: string };

export interface NotionSchemaChecker {
  /** Verifies the configured data source has the required properties. Never writes. */
  checkSchema(): Promise<NotionSchemaCheckResult>;
}

/** What the Notion adapter factory returns. */
export type NotionAdapter = NotionTasks & NotionContextReader & NotionSchemaChecker;

// ---------------------------------------------------------------------------
// Speech and planning
// ---------------------------------------------------------------------------

export interface TranscribeRequest {
  /** 16 kHz mono 16-bit PCM WAV. */
  audio: Uint8Array;
  mimeType: 'audio/wav';
}

export type TranscribeResult = { ok: true; text: string } | { ok: false; errorCode: string };

export interface Transcriber {
  transcribe(request: TranscribeRequest): Promise<TranscribeResult>;
}

export interface EvidenceSnippet {
  ref: string;
  authorLabel: string;
  text: string;
  at: IsoTimestamp;
}

export interface PlannerInput {
  /** Already filtered by consent and ACL. */
  evidence: EvidenceSnippet[];
  /** Only references the server issued. */
  targets: { targetRef: string; label: string }[];
  notionTasks: NotionTaskSummary[];
  userIntent: string;
  now: IsoTimestamp;
  timezone: string;
  /** The person confirmed that the task gets no due date: no due phrase is read or asked about. */
  noDueDate?: boolean;
}

/** What a planner run leaves behind for the proposal. No prompt, evidence or output text. */
export interface PlannerTrace {
  /** Which backend answered: the primary provider or the backup. */
  provider: string;
  /** The model that served the request, as the provider reported it. A fallback may differ from the one asked for. */
  model: string;
  /** Version of the prompt text, for example `planner-v1`. */
  promptVersion: string;
  /** The provider's request id, or null when it sent none. */
  requestId: string | null;
  /** True when the first answer was invalid and a second request with the validation errors was made. */
  corrected: boolean;
}

/** One statement of the draft with the evidence it rests on. Untrusted text, shown to the person. */
export interface PlannerClaim {
  text: string;
  /** An evidence ref issued with the request, or null for an assumption. */
  evidenceRef: string | null;
  assumption: boolean;
}

export type PlannerResult =
  | {
      ok: true;
      plan: CandidatePlan;
      trace?: PlannerTrace;
      claims?: PlannerClaim[];
      /** What to ask the person when the plan needs clarification and the planner knows why. Server-written, never model text. */
      question?: string;
    }
  | { ok: false; errorCode: string };

export interface Planner {
  /** The plan is untrusted: the server validates it, binds targets and builds the proposal. */
  plan(input: PlannerInput): Promise<PlannerResult>;
}

/** Stable error codes of a planner that talks to a model. Anything else is passed through as an opaque code. */
export const PLANNER_ERROR = {
  NOT_CONFIGURED: 'ADAPTER_NOT_CONFIGURED',
  /** The model refused to answer. */
  REFUSED: 'PLANNER_REFUSED',
  /** No valid draft after one corrective request. */
  INVALID: 'PLANNER_INVALID',
  AUTH: 'PLANNER_AUTH',
  RATE_LIMITED: 'PLANNER_RATE_LIMITED',
  TIMEOUT: 'PLANNER_TIMEOUT',
  UNAVAILABLE: 'PLANNER_UNAVAILABLE',
  /** The provider refused the request itself (a 4xx other than auth and rate limit). */
  REJECTED: 'PLANNER_REJECTED',
} as const;

// ---------------------------------------------------------------------------
// Model providers behind the planner
// ---------------------------------------------------------------------------

export interface DraftRequest {
  /** Stable instructions. Identical for every request of one prompt version, so a provider can cache them. */
  system: string;
  /** Everything that changes from request to request. */
  user: string;
  /** JSON schema the answer must follow, already reduced to what structured output modes accept. */
  schema: Record<string, unknown>;
  /** Upper bound for this call, retries inside the provider included. */
  timeoutMs: number;
}

export type DraftCallResult =
  | {
      ok: true;
      /** The model's JSON text. Untrusted. */
      text: string;
      /** The model that served the request, as the provider reported it. */
      model: string;
      requestId: string | null;
    }
  | {
      ok: false;
      /** One of PLANNER_ERROR. PLANNER_INVALID means the call worked but produced no usable text. */
      errorCode: string;
      /** For PLANNER_INVALID: why, in words that contain no model output. */
      reason?: string;
    };

/** One model backend. It makes a single request and reports the raw text or a stable error code. */
export interface DraftProvider {
  /** Short stable name for traces and logs, for example `anthropic`. */
  readonly name: string;
  draft(request: DraftRequest): Promise<DraftCallResult>;
}
