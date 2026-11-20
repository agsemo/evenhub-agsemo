// Core domain contracts shared by the server, the adapters and the G2 client.
// Everything here is plain data. Telegram identifiers are decimal strings.
// All timestamps are UTC ISO-8601 with milliseconds and a trailing Z.

export type IsoTimestamp = string;

/** A proposal can be confirmed for at most this long after creation. */
export const PROPOSAL_TTL_MS = 120_000;

export const ACTION_TYPES = ['notion.create_task', 'telegram.reply'] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** Fixed execution order: Notion first, then Telegram. */
export const STEP_ORDER: Record<ActionType, number> = {
  'notion.create_task': 0,
  'telegram.reply': 1,
};

/** Fields that only the server may set. A CandidatePlan must never carry them. */
export const SERVER_OWNED_FIELDS = [
  'id',
  'ownerId',
  'workspaceId',
  'revision',
  'state',
  'createdAt',
  'expiresAt',
  'policyVersion',
  'sourceRevisions',
  'resolvedTargets',
  'canonicalHash',
  'nonce',
] as const;

export type PrincipalScope =
  | 'inbox:read'
  | 'proposal:write'
  | 'proposal:confirm'
  | 'receipt:read'
  | 'profile:delete';

/** Server-authenticated identity behind a bearer token. */
export interface Principal {
  id: string;
  workspaceId: string;
  scopes: PrincipalScope[];
}

/** Where an event was allowed to come from. */
export interface SourceScope {
  chatId: string;
  threadId: string | null;
}

/**
 * A permitted external event (for example an explicit Telegram handoff). Text is untrusted.
 * Telegram events use `externalId` = `<chatId>:<messageId>` (decimal strings), for example
 * `-1001234567890:42`. `revision` starts at 1 and grows with every edit of the message.
 */
export interface SourceEvent {
  source: 'telegram';
  externalId: string;
  revision: number;
  authorId: string;
  /** Human-readable author, from the Telegram first name or username. Display only. */
  authorLabel: string;
  /** Human-readable source, for example the group title. Display only. */
  sourceLabel: string;
  /** Public link to the source message, or null when none exists. Becomes the Notion sourceUrl. */
  sourceUrl: string | null;
  allowedScope: SourceScope;
  occurredAt: IsoTimestamp;
  /** The message body with the leading `/handoff` or `/handoff@bot` command token removed. */
  text: string;
}

export interface SourceRef {
  source: 'telegram';
  externalId: string;
  revision: number;
}

export type WorkItemStatus = 'OPEN' | 'CLOSED' | 'REVOKED' | 'EXPIRED';

export interface WorkItem {
  id: string;
  ownerId: string;
  sourceRefs: SourceRef[];
  summary: string;
  dueAt: IsoTimestamp | null;
  /** IANA zone the due date was read in. Null when the item has no resolved due date. */
  dueTimezone?: string | null;
  /**
   * NONE: the request names no time. SET: `dueAt` is an absolute instant. NEEDS_CLARIFICATION: the
   * request names a time that could not be resolved safely, so no due date is stored and the user
   * must confirm "no due date" before a task is drafted.
   */
  dueStatus?: 'NONE' | 'SET' | 'NEEDS_CLARIFICATION';
  status: WorkItemStatus;
  createdAt: IsoTimestamp;
}

/** A destination issued by the server. Models and clients only ever see targetRef and label. */
export interface ResolvedTarget {
  targetRef: string;
  kind: 'telegram_chat';
  chatId: string;
  threadId: string | null;
  replyToMessageId: string | null;
  label: string;
}

// ---------------------------------------------------------------------------
// CandidatePlan: untrusted output of a planner or a template. It can never be executed.
// It has no server-owned fields and no free-form destinations.
// ---------------------------------------------------------------------------

export interface CandidateNotionTask {
  type: 'notion.create_task';
  title: string;
  /** Local date or local date-time without offset, bound to the owner's timezone by the server. */
  due: string | null;
}

export interface CandidateTelegramReply {
  type: 'telegram.reply';
  /** Must be one of the targetRef values issued with the work item. */
  targetRef: string;
  text: string;
}

export type CandidateStep = CandidateNotionTask | CandidateTelegramReply;

export type AmbiguityFlag = 'DUE_UNCLEAR' | 'RECIPIENT_UNCLEAR' | 'TEXT_UNCLEAR';

export interface CandidatePlan {
  steps: CandidateStep[];
  /** Evidence snippet references the plan relies on, validated by the server. */
  evidenceRefs: string[];
  ambiguityFlags: AmbiguityFlag[];
  needsClarification: boolean;
}

// ---------------------------------------------------------------------------
// ActionProposal: immutable, server-built snapshot that the user previews and confirms.
// ---------------------------------------------------------------------------

export interface ProposalDue {
  /** Absolute instant in UTC. */
  at: IsoTimestamp;
  /** IANA timezone used to show the due date to the user. */
  timezone: string;
}

export interface NotionCreateTaskStep {
  stepId: string;
  type: 'notion.create_task';
  title: string;
  due: ProposalDue | null;
  project: string | null;
  sourceUrl: string | null;
  /** Search key for investigating ambiguous results. It never authorizes a retry. */
  requestId: string;
}

export interface TelegramReplyStep {
  stepId: string;
  type: 'telegram.reply';
  targetRef: string;
  /** The exact message that will be sent, byte for byte. It ends with the attribution line. */
  text: string;
  /** Visible line saying the bot sent this on the user's approval. */
  attribution: string;
}

export type ProposalStep = NotionCreateTaskStep | TelegramReplyStep;

export interface ActionProposal {
  id: string;
  ownerId: string;
  workspaceId: string;
  revision: number;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  policyVersion: string;
  workItemId: string;
  sourceRevisions: SourceRef[];
  resolvedTargets: ResolvedTarget[];
  steps: ProposalStep[];
  /** SHA-256 hex over the canonical form of everything above. */
  canonicalHash: string;
}

export type ProposalSnapshot = Omit<ActionProposal, 'canonicalHash'>;

export type ProposalState =
  | 'DRAFT'
  | 'AWAITING_CONFIRMATION'
  | 'CONFIRMED'
  | 'EXECUTING'
  | 'SUCCEEDED'
  | 'PARTIAL'
  | 'FAILED'
  | 'UNKNOWN'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'INVALIDATED';

export const PROPOSAL_STATES: readonly ProposalState[] = [
  'DRAFT',
  'AWAITING_CONFIRMATION',
  'CONFIRMED',
  'EXECUTING',
  'SUCCEEDED',
  'PARTIAL',
  'FAILED',
  'UNKNOWN',
  'CANCELLED',
  'EXPIRED',
  'INVALIDATED',
];

/** Aggregate result of an executed proposal. */
export type ProposalOutcome = 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'UNKNOWN';

/** A proposal together with its mutable lifecycle state. */
export interface ProposalRecord extends ActionProposal {
  state: ProposalState;
}

/** What a G2 long press sends. The server re-checks actor, session, scopes and TTL. */
export interface Confirmation {
  actorId: string;
  sessionId: string;
  proposalId: string;
  revision: number;
  hash: string;
  /** Single-use. */
  nonce: string;
}

export type ReceiptStatus = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

export interface ActionReceipt {
  id: string;
  proposalId: string;
  stepId: string;
  type: ActionType;
  status: ReceiptStatus;
  providerRef: string | null;
  errorCode: string | null;
  createdAt: IsoTimestamp;
}

/** Lifecycle of one queued external write. A step is attempted at most once. */
export type OutboxStepStatus = 'PENDING' | 'SENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'SKIPPED';
