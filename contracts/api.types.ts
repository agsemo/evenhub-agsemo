// HTTP DTOs between the G2 client and the server.
// Auth: `Authorization: Bearer <device token>` on every route except /healthz,
// the pairing routes and the Telegram webhook. Tokens never appear in URLs.

import type {
  ActionType,
  IsoTimestamp,
  OutboxStepStatus,
  ProposalOutcome,
  ProposalState,
  ProposalStep,
  WorkItemStatus,
} from './agsemo.types.ts';

// ---------------------------------------------------------------------------
// Errors: `{"error":{"code":"PROPOSAL_EXPIRED","message":"..."}}`
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'FORBIDDEN_ORIGIN',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL',
  'NOT_IMPLEMENTED',
  'SERVICE_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'CONSENT_REQUIRED',
  'PAIRING_CODE_INVALID',
  'PAIRING_EXPIRED',
  'PAIRING_NOT_FOUND',
  'PROPOSAL_EXPIRED',
  'PROPOSAL_STALE',
  'PROPOSAL_NOT_CONFIRMABLE',
  'PROPOSAL_INVALIDATED',
  'TARGET_UNKNOWN',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string };
}

// ---------------------------------------------------------------------------
// GET /healthz  (no auth, no secrets)
// ---------------------------------------------------------------------------

export interface HealthResponse {
  /** 'degraded' is sent with HTTP 503: the server runs but cannot ingest Telegram updates. */
  status: 'ok' | 'degraded';
  time: IsoTimestamp;
}

// ---------------------------------------------------------------------------
// POST /v1/pairing/sessions  (no auth)
// GET  /v1/pairing/sessions/:id  (Authorization: Bearer <pollSecret>)
// ---------------------------------------------------------------------------

export interface CreatePairingSessionRequest {
  deviceLabel?: string;
}

export interface CreatePairingSessionResponse {
  sessionId: string;
  /** 8 characters, shown on the glasses, confirmed with /pair CODE in the private bot chat. */
  code: string;
  /** At least 128 bits, shown once, sent back as a bearer credential when polling. */
  pollSecret: string;
  expiresAt: IsoTimestamp;
  pollIntervalMs: number;
}

export type PairingStatus = 'PENDING' | 'READY' | 'CLAIMED' | 'EXPIRED';

export interface PairingStatusResponse {
  status: PairingStatus;
  /** Present exactly once, on the first response with status READY. */
  token: string | null;
  tokenExpiresAt: IsoTimestamp | null;
}

// ---------------------------------------------------------------------------
// POST /v1/webhooks/telegram  (header X-Telegram-Bot-Api-Secret-Token)
// ---------------------------------------------------------------------------

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  /** Public username of a public group, used for source links. */
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  /** True only for a message sent to a forum topic. Reply threads of ordinary groups also carry a thread id. */
  is_topic_message?: boolean;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  entities?: { type: string; offset: number; length: number }[];
  reply_to_message?: { message_id: number; from?: TelegramUser };
  /** True when the message was forwarded from elsewhere, so its text was not written by `from`. */
  is_forwarded?: true;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; message?: TelegramMessage; data?: string };
  my_chat_member?: { chat: TelegramChat; from: TelegramUser };
}

export interface WebhookAck {
  ok: true;
}

// ---------------------------------------------------------------------------
// GET /v1/inbox, GET /v1/items/:id
// ---------------------------------------------------------------------------

export interface InboxItemDto {
  id: string;
  /** Short main content, at most two lines on the glasses. */
  summary: string;
  sourceLabel: string;
  dueAt: IsoTimestamp | null;
  /** IANA timezone for showing dueAt. */
  timezone: string;
  /** NEEDS_CLARIFICATION: no due date is stored yet and a task needs an explicit "no due date". */
  dueStatus?: 'NONE' | 'SET' | 'NEEDS_CLARIFICATION';
  /** The due line of the card, built by the server: an absolute date with zone, or why there is none. */
  dueLabel?: string;
  receivedAt: IsoTimestamp;
  status: WorkItemStatus;
  activeProposalId: string | null;
}

export interface InboxResponse {
  /** Changes whenever the list changes. Also sent as ETag. */
  version: string;
  items: InboxItemDto[];
}

export interface EvidenceDto {
  ref: string;
  authorLabel: string;
  text: string;
  at: IsoTimestamp;
}

export interface NotionTaskDto {
  id: string;
  title: string;
  status: string;
  dueAt: IsoTimestamp | null;
  url: string | null;
}

export interface TargetDto {
  targetRef: string;
  label: string;
}

export interface ReplyTemplateDto {
  id: string;
  label: string;
  replyText: string;
  taskTitle: string | null;
}

export interface ItemDetailResponse {
  version: string;
  item: InboxItemDto;
  evidence: EvidenceDto[];
  notionContextStatus: 'OK' | 'UNAVAILABLE' | 'DISABLED';
  notionTasks: NotionTaskDto[];
  targets: TargetDto[];
  templates: ReplyTemplateDto[];
  /**
   * True when the server can draft a reply with a language model. The client offers the "AI draft"
   * entry only then. Absent or false means templates only.
   */
  aiDraft?: boolean;
}

// ---------------------------------------------------------------------------
// POST /v1/turns, POST /v1/audio-turns
// ---------------------------------------------------------------------------

export type TurnRequest =
  | {
      kind: 'TEMPLATE';
      itemId: string;
      templateId: string;
      targetRef?: string;
      /** The user confirmed that the task gets no due date. Required when the item's due needs clarification. */
      noDueDate?: boolean;
    }
  | { kind: 'TEXT'; itemId: string; text: string; noDueDate?: boolean }
  | {
      /**
       * Ask the planner for a reply and a task. No free text is needed: `userIntent` may be empty or a
       * short phrase such as "say yes, by Friday". The draft is untrusted and goes through the same
       * validation and confirmation as a template.
       */
      kind: 'AI_DRAFT';
      itemId: string;
      userIntent?: string;
      noDueDate?: boolean;
    };

export interface ProposalDto {
  id: string;
  workItemId: string;
  revision: number;
  state: ProposalState;
  canonicalHash: string;
  /** Single-use confirmation nonce, null once the proposal can no longer be confirmed. */
  nonce: string | null;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  /** Exact steps to preview. Nothing hidden may be executed. */
  steps: ProposalStep[];
  /**
   * The due line of the preview, built by the server: the exact date, time and zone, or a plain
   * statement that no due date is set. Absent when the proposal has no Notion task.
   */
  dueLabel?: string;
  targets: TargetDto[];
  receiptId: string | null;
  /** Present when a language model wrote the text. Informational: the steps above are what is executed. */
  draft?: ProposalDraftInfo;
  /** Changes whenever state or revision changes. Also sent as ETag. */
  version: string;
}

/** What the model based the draft on. Each claim has a supporting snippet or is marked as an assumption. */
export interface ProposalDraftInfo {
  source: 'AI';
  claims: { text: string; evidenceRef: string | null; assumption: boolean }[];
}

/** Why an AI draft did not produce a proposal. The client falls back to the reply templates. */
export type DraftFailureReason = 'INVALID_OUTPUT' | 'REFUSED' | 'UNAVAILABLE' | 'NOT_CONFIGURED';

export type TurnResponse =
  | { status: 'PROPOSAL'; proposal: ProposalDto }
  /** `field: 'DUE'` marks a question about the due date, which the user may answer with `noDueDate: true`. */
  | { status: 'NEEDS_CLARIFICATION'; question: string; field?: 'DUE' }
  /** The model produced nothing usable. Nothing was proposed or sent: use a template. */
  | { status: 'DRAFT_FAILED'; reason: DraftFailureReason; message: string; fallback: 'TEMPLATES' };

/** Audio is a 16 kHz mono 16-bit WAV, base64 encoded, at most about 15 seconds. */
export interface AudioTurnRequest {
  itemId: string;
  mimeType: 'audio/wav';
  audioBase64: string;
}

export interface AudioTurnResponse {
  transcript: string | null;
  result: TurnResponse;
}

// ---------------------------------------------------------------------------
// GET /v1/proposals/:id, POST /v1/proposals/:id/confirm, POST /v1/proposals/:id/cancel
// ---------------------------------------------------------------------------

export type GetProposalResponse = ProposalDto;

/** Only identifiers and the nonce travel. The server never executes anything the client sends. */
export interface ConfirmRequest {
  revision: number;
  hash: string;
  nonce: string;
}

export interface ConfirmResponse {
  proposalId: string;
  state: ProposalState;
  /** Equal to the proposal id. A repeated confirm returns the same value. */
  receiptId: string;
}

export type CancelProposalResponse = ProposalDto;

// ---------------------------------------------------------------------------
// GET /v1/receipts/:id  (id is the receiptId from ConfirmResponse)
// ---------------------------------------------------------------------------

export interface StepReceiptDto {
  stepId: string;
  type: ActionType;
  status: OutboxStepStatus;
  providerRef: string | null;
  errorCode: string | null;
  finishedAt: IsoTimestamp | null;
}

export interface ReceiptDto {
  id: string;
  proposalId: string;
  outcome: ProposalOutcome | 'PENDING';
  steps: StepReceiptDto[];
  version: string;
}

export type GetReceiptResponse = ReceiptDto;

// ---------------------------------------------------------------------------
// DELETE /v1/profile
// ---------------------------------------------------------------------------

export interface DeleteProfileResponse {
  deleted: true;
}
