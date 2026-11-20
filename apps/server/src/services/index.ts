// Service interfaces. Route modules and the worker talk to these and nothing else.
// Rules for implementers:
// - Methods that only touch SQLite are synchronous so one transaction can wrap the whole decision.
//   Use `transaction(db, fn)` from ../db.ts for every multi-statement change.
// - Methods that call a network adapter return a Promise.
// - Throw ApiError (src/agsemo/core/errors.ts) with a stable code for every refusal.
// - Telegram ids are decimal strings everywhere.

import type {
  AudioTurnRequest,
  AudioTurnResponse,
  ConfirmRequest,
  ConfirmResponse,
  InboxResponse,
  ItemDetailResponse,
  PairingStatusResponse,
  ProposalDto,
  ReceiptDto,
  TelegramUpdate,
  TurnRequest,
  TurnResponse,
} from '../../../../contracts/api.types.ts';
import type {
  IsoTimestamp,
  ResolvedTarget,
  SourceEvent,
  SourceScope,
  WorkItem,
} from '../../../../contracts/agsemo.types.ts';
import type {
  Clock,
  Logger,
  NotionContextReader,
  NotionTasks,
  Planner,
  TelegramReplier,
  Transcriber,
} from '../../../../src/agsemo/core/ports.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { AuthContext } from '../http/auth.ts';

export type { AuthContext };

/** Shared by every service factory. */
export interface BaseDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
  config: Config;
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

export interface ConsentNotice {
  policyVersion: string;
  /** English text shown on /start: sources, provider processing, retention, /forget. */
  text: string;
}

export interface ConsentService {
  notice(): ConsentNotice;
  /**
   * Idempotent. Re-granting after a revoke clears revoked_at. `/start` never grants by itself: the bot
   * shows `notice().text` with an "I agree" inline button, and the Telegram ingest service calls grant() when the
   * callback_query of that button arrives from the same private chat.
   */
  grant(telegramUserId: string): void;
  /** Marks consent revoked. No data is deleted here, see PrivacyService.forget. */
  revoke(telegramUserId: string): void;
  /** True only for a granted, unrevoked consent at the current policy version. */
  hasConsent(telegramUserId: string): boolean;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface IssuedSession {
  sessionId: string;
  /** Plaintext bearer token. Returned once and stored only as a SHA-256 hash. */
  token: string;
  expiresAt: IsoTimestamp;
}

export interface SessionService {
  issue(principalId: string): IssuedSession;
  /** Resolves a bearer token. Null when unknown, expired or revoked. Touches last_seen_at. */
  authenticate(token: string): AuthContext | null;
  /** Revokes every live session of a principal. Returns how many were revoked. */
  revokeAll(principalId: string): number;
}

// ---------------------------------------------------------------------------
// Principal directory
// ---------------------------------------------------------------------------

export interface PrincipalRecord {
  id: string;
  workspaceId: string;
  telegramUserId: string;
  displayName: string | null;
  timezone: string;
}

/**
 * Who is who. The directory service implements it on `principals` and `source_bindings` and is the only writer of
 * those tables. The Telegram ingest and work item services read through it and never run SQL on them.
 *
 * Demo binding: PairingService.confirmFromBot creates the principal on the first /pair and, when
 * TELEGRAM_ALLOWED_CHAT_ID is configured, calls bindSource for that chat and TELEGRAM_ALLOWED_THREAD_ID
 * (or no topic). Without a binding no handoff has an owner, so ingest ignores it.
 */
export interface PrincipalDirectory {
  /** The principal that /pair created for this Telegram user, or null. */
  findByTelegramUserId(telegramUserId: string): PrincipalRecord | null;
  /** Principal by id. Null when unknown or deleted. */
  get(principalId: string): PrincipalRecord | null;
  /**
   * The owner a handoff from this chat and topic is created for, from the live source binding, or
   * null. A binding without a topic covers every topic of the chat.
   */
  resolveOwner(scope: SourceScope): string | null;
  /**
   * Makes `principalId` the owner for this chat and topic (`threadId` null means no topic restriction).
   * Revokes a live binding of another principal for the same scope. Idempotent for the same principal.
   */
  bindSource(input: { principalId: string; chatId: string; threadId: string | null }): void;
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

export interface PairingSessionCreated {
  sessionId: string;
  /** 8 characters from an unambiguous alphabet. Stored only as a hash. */
  code: string;
  /** At least 128 bits. Stored only as a hash. */
  pollSecret: string;
  expiresAt: IsoTimestamp;
}

export type PairConfirmResult =
  /**
   * `chatBound` is false when the allowed chat is configured but this pairing did not become its owner,
   * because another principal already holds the binding or TELEGRAM_OWNER_USER_IDS does not list this user.
   * The bot should say so, since this user will not receive handoffs.
   */
  | { ok: true; principalId: string; chatBound?: boolean }
  | { ok: false; reason: 'NO_CONSENT' | 'CODE_INVALID' | 'CODE_EXPIRED' | 'RATE_LIMITED' };

export interface PairingService {
  /** POST /v1/pairing/sessions. */
  createSession(): PairingSessionCreated;
  /**
   * GET /v1/pairing/sessions/:id. Returns the token exactly once, on the first poll after
   * the bot confirmed the code (status READY), then status CLAIMED. Wrong secret: ApiError UNAUTHORIZED.
   */
  poll(sessionId: string, pollSecret: string): PairingStatusResponse;
  /**
   * /pair CODE in the private bot chat. Requires consent, creates the principal on first use,
   * binds the configured allowed chat to it (see PrincipalDirectory), counts failed attempts per
   * Telegram user and per code, and never reveals why a code failed beyond the coarse reason.
   */
  confirmFromBot(input: { telegramUserId: string; displayName: string | null; code: string }): PairConfirmResult;
}

// ---------------------------------------------------------------------------
// Privacy and retention
// ---------------------------------------------------------------------------

export interface ForgetResult {
  principalDeleted: boolean;
  sessionsRevoked: number;
  /** Outbox steps that had not started and were stopped. */
  stepsStopped: number;
}

export interface RetentionResult {
  audioPurged: number;
  textPurged: number;
  receiptsDeleted: number;
  pairingExpired: number;
}

export interface PrivacyService {
  /** /forget in the bot: revoke consent and tokens, delete working data, stop unstarted steps. */
  forget(telegramUserId: string): ForgetResult;
  /** DELETE /v1/profile for the authenticated principal. Same effect as forget. */
  deleteProfile(principalId: string): ForgetResult;
  /** Purges content past its retention window using the injected clock. Safe to run repeatedly. */
  runRetention(): RetentionResult;
}

// ---------------------------------------------------------------------------
// Work items
// ---------------------------------------------------------------------------

export interface CreateWorkItemInput {
  ownerId: string;
  event: SourceEvent;
  /** Server-resolved destinations. Only targetRef and label ever leave the server. */
  targets: ResolvedTarget[];
  inboxUpdateId: string | null;
  /** An explicit due instant. It wins over anything read from the text. */
  dueAt: IsoTimestamp | null;
  /**
   * Read the request text for a due date (the text is untrusted, only time expressions are taken) when
   * `dueAt` is null. A time that cannot be resolved safely is stored as needing clarification, never guessed.
   */
  extractDue?: boolean;
}

export interface WorkItemService {
  /**
   * Creates one item per (owner, source, externalId). A repeat returns the existing item. The owner is
   * resolved by the caller through PrincipalDirectory.resolveOwner, never inferred from the text.
   * The input event carries the display labels and the source link the item and its proposals show.
   */
  createFromSource(input: CreateWorkItemInput): WorkItem;
  /**
   * A source was edited or revoked. Bumps or revokes the item and moves open proposals of it to
   * INVALIDATED (a terminal state: confirming the old revision answers PROPOSAL_INVALIDATED, and the
   * next draft is a new proposal at revision 1 that cites the new source revision). Returns the number
   * of proposals invalidated.
   * For an edit, pass the edited `text` (command stripped) and optionally `authorLabel`: the item's
   * summary and evidence are replaced in the same transaction as the revision bump. An edit without
   * `text` leaves the item showing superseded content, so the item is withheld from the inbox, item
   * detail and drafting until a later edit supplies the text.
   */
  invalidateSource(input: {
    source: 'telegram';
    externalId: string;
    revision: number | null;
    text?: string;
    authorLabel?: string;
  }): number;
  /** GET /v1/inbox. Only items of this owner. */
  listInbox(ownerId: string): InboxResponse;
  /** GET /v1/items/:id. Loads bounded Notion context. Foreign or unknown id: ApiError NOT_FOUND. */
  getItem(ownerId: string, itemId: string): Promise<ItemDetailResponse>;
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

export interface ProposalService {
  /** POST /v1/turns. Template or text intent to a validated, bound, hashed proposal. */
  createTurn(auth: AuthContext, request: TurnRequest): Promise<TurnResponse>;
  /** POST /v1/audio-turns. Transcribes then behaves like createTurn. Raw audio is never stored. */
  createAudioTurn(auth: AuthContext, request: AudioTurnRequest): Promise<AudioTurnResponse>;
  /** GET /v1/proposals/:id. Lazily moves an overdue proposal to EXPIRED. */
  get(auth: AuthContext, proposalId: string): ProposalDto;
  /**
   * POST /v1/proposals/:id/confirm. One transaction re-checks owner, session, scopes, TTL,
   * revision, hash and nonce, moves AWAITING_CONFIRMATION to CONFIRMED once and inserts the unique
   * outbox steps: outbox_steps.step_id is the proposal step's stepId, ordinal follows STEP_ORDER, and
   * payload_json is `serializeOutboxPayload(buildOutboxPayload(step, targets))` from
   * src/agsemo/core/outbox-payload.ts, the adapter request with the destination already resolved.
   * The worker reads it back with `parseOutboxPayload`. A repeated confirm returns the same
   * ConfirmResponse and enqueues nothing.
   * Errors: PROPOSAL_EXPIRED, PROPOSAL_STALE, PROPOSAL_NOT_CONFIRMABLE, PROPOSAL_INVALIDATED.
   */
  confirm(auth: AuthContext, proposalId: string, request: ConfirmRequest): ConfirmResponse;
  /** POST /v1/proposals/:id/cancel. Only before execution starts. */
  cancel(auth: AuthContext, proposalId: string): ProposalDto;
  /** Moves overdue AWAITING_CONFIRMATION proposals to EXPIRED. Returns how many. */
  expireDue(): number;
}

// ---------------------------------------------------------------------------
// Telegram ingest
// ---------------------------------------------------------------------------

export interface IngestResult {
  outcome: 'STORED' | 'DUPLICATE' | 'IGNORED';
  workItemId: string | null;
}

export interface TelegramIngestService {
  /** Constant-time check of the X-Telegram-Bot-Api-Secret-Token header. */
  verifyWebhookSecret(header: string | undefined): boolean;
  /**
   * Stores the update (dedupe on bot id + update id), applies consent and allowlist rules, handles
   * bot commands (/start, /pair, /inbox, /forget, /handoff) and creates at most one WorkItem.
   * The author is looked up with PrincipalDirectory.findByTelegramUserId and the owner with
   * resolveOwner; the SourceEvent gets externalId `<chatId>:<messageId>`, the author label from the
   * Telegram first name or username, the chat title as sourceLabel, and text without the command.
   * The inbox_updates insert and createFromSource run in one `transaction(db, ...)`.
   * No AI call. Text is stored only for accepted updates.
   */
  ingest(update: TelegramUpdate): Promise<IngestResult>;
  /**
   * Leaves a content-free REJECTED row (update id and type only) for an update that polling gave up on,
   * so the loss is visible and a redelivery is a duplicate.
   */
  recordSkipped?(update: TelegramUpdate): void;
}

// ---------------------------------------------------------------------------
// Outbox worker and receipts
// ---------------------------------------------------------------------------

export interface WorkerTick {
  /** Steps that reached a final status during this tick. */
  stepsFinished: number;
}

export interface OutboxWorker {
  /**
   * Takes the next executable step of a CONFIRMED or EXECUTING proposal, marks it SENDING
   * (attempt_count 1) before any network call, executes it through the adapter, writes the receipt
   * and updates the proposal state. A Telegram step does not start while the Notion step is not
   * SUCCEEDED. Never retries a step. Once the signal is aborted the step in flight finishes and no
   * further step is claimed, so a shutdown leaves the rest PENDING for the next start.
   */
  runOnce(signal?: AbortSignal): Promise<WorkerTick>;
  /** After a restart: steps left in SENDING become UNKNOWN. They are not treated as unsent. */
  recoverAfterRestart(): number;
}

export interface ReceiptService {
  /** GET /v1/receipts/:id (id equals the proposal id). Foreign or unknown id: ApiError NOT_FOUND. */
  get(auth: AuthContext, receiptId: string): ReceiptDto;
}

// ---------------------------------------------------------------------------
// Factory dependencies, as wired in app.ts
// ---------------------------------------------------------------------------

export interface ConsentDeps extends BaseDeps {}
export interface SessionDeps extends BaseDeps {}
export interface DirectoryDeps extends BaseDeps {}
export interface PairingDeps extends BaseDeps {
  consent: ConsentService;
  sessions: SessionService;
  directory: PrincipalDirectory;
}
export interface PrivacyDeps extends BaseDeps {
  sessions: SessionService;
}
export interface WorkItemDeps extends BaseDeps {
  notionContext: NotionContextReader;
  /** Owner workspace and time zone for items and inbox entries. */
  directory: PrincipalDirectory;
  /** True when a planner is configured. Item detail then tells the client to offer the "AI draft" entry. */
  aiDraft?: boolean;
}
export interface ProposalDeps extends BaseDeps {
  /** Source of `consent.notice().policyVersion`, the policyVersion of every proposal. */
  consent: ConsentService;
  /** Owner display name, time zone and Telegram identity for attribution, due dates and consent checks. */
  directory: PrincipalDirectory;
  workItems: WorkItemService;
  planner: Planner;
  transcriber: Transcriber;
}
export interface TelegramIngestDeps extends BaseDeps {
  consent: ConsentService;
  directory: PrincipalDirectory;
  pairing: PairingService;
  privacy: PrivacyService;
  workItems: WorkItemService;
  /** Used for bot replies in private chats (command answers). */
  telegram: TelegramReplier;
}
export interface OutboxDeps extends BaseDeps {
  telegram: TelegramReplier;
  notion: NotionTasks;
}
export interface ReceiptDeps extends BaseDeps {}

export interface Services {
  consent: ConsentService;
  directory: PrincipalDirectory;
  sessions: SessionService;
  pairing: PairingService;
  privacy: PrivacyService;
  workItems: WorkItemService;
  proposals: ProposalService;
  telegramIngest: TelegramIngestService;
  outbox: OutboxWorker;
  receipts: ReceiptService;
}
