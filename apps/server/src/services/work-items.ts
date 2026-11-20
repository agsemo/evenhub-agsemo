import type {
  PrincipalScope,
  ResolvedTarget,
  SourceRef,
  WorkItem,
  WorkItemStatus,
} from '../../../../contracts/agsemo.types.ts';
import type {
  EvidenceDto,
  InboxItemDto,
  InboxResponse,
  ItemDetailResponse,
  NotionTaskDto,
  TargetDto,
} from '../../../../contracts/api.types.ts';
import { canonicalize } from '../../../../src/agsemo/core/canonical.ts';
import { itemDueFromResolution, resolveDue } from '../../../../src/agsemo/core/due.ts';
import type { DueClarificationReason, ItemDue } from '../../../../src/agsemo/core/due.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { newId, sha256Hex } from '../../../../src/agsemo/core/ids.ts';
import { clipCodePoints, isKnownTimezone, normalizeText, singleLine } from '../../../../src/agsemo/core/proposal.ts';
import type { NotionReadResult } from '../../../../src/agsemo/core/ports.ts';
import { describeItemDue, listReplyTemplates, NOTION_CONTEXT_LIMIT, renderTemplate } from '../../../../src/agsemo/packs/work/index.ts';
import { transaction } from '../db.ts';
import type { Db } from '../db.ts';
import type { AuthContext, CreateWorkItemInput, WorkItemDeps, WorkItemService } from './index.ts';

/** The code the disabled Notion adapter answers with. It means "not configured", not "down". */
const NOT_CONFIGURED = 'ADAPTER_NOT_CONFIGURED';
const CONTEXT_CACHE_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 4_000;
/** How long a failed Notion read is remembered, so a down provider is not asked on every view. */
const CONTEXT_FAILURE_MS = 5_000;
const INBOX_LIMIT = 50;
const SUMMARY_MAX = 140;
const EVIDENCE_TEXT_MAX = 1_000;

const CHAT_ID = /^-?[1-9][0-9]{0,19}$/;
const THREAD_ID = /^[1-9][0-9]{0,19}$/;
const USER_ID = /^[1-9][0-9]{0,19}$/;
const EXTERNAL_ID = /^(-?[1-9][0-9]{0,19}):([1-9][0-9]{0,19})$/;
const TARGET_REF = /^[A-Za-z0-9_-]{1,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SOURCE_URL = /^https:\/\/t\.me\/[^\s]{1,2000}$/;

export function requireScope(auth: AuthContext, scope: PrincipalScope): void {
  if (!auth.principal.scopes.includes(scope)) throw new ApiError('FORBIDDEN', 'the session lacks the required scope');
}

// ---------------------------------------------------------------------------
// Stored shapes
// ---------------------------------------------------------------------------

interface WorkItemRow {
  id: string;
  owner_id: string;
  workspace_id: string;
  source: 'telegram';
  source_external_id: string;
  source_revision: number;
  author_id: string;
  chat_id: string;
  thread_id: string | null;
  summary: string | null;
  evidence_json: string | null;
  targets_json: string | null;
  notion_context_json: string | null;
  due_at: string | null;
  status: WorkItemStatus;
  version: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
  purged_at: string | null;
}

interface StoredSnippet {
  ref: string;
  authorLabel: string;
  text: string;
  at: string;
  revision: number;
}

/** How the due date of an item was decided. The instant itself lives in the due_at column. */
interface StoredDue {
  status: 'NONE' | 'SET' | 'NEEDS_CLARIFICATION';
  /** Zone the request text was read in. */
  timezone: string;
  reason?: DueClarificationReason;
  /** True when the date came from the request text, so an edit of the text decides it again. */
  extracted: boolean;
}

interface StoredEvidence {
  v: 1;
  sourceLabel: string;
  sourceUrl: string | null;
  snippets: StoredSnippet[];
  due?: StoredDue;
}

/** A work item with its stored JSON columns parsed. Content is empty after retention purged it. */
export interface WorkItemRecord {
  row: WorkItemRow;
  summary: string;
  sourceLabel: string;
  sourceUrl: string | null;
  snippets: StoredSnippet[];
  targets: ResolvedTarget[];
  sourceRef: SourceRef;
  due: ItemDue;
}

function parseJson<T>(json: string | null, fallback: T): T {
  if (json === null) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/** The due state of a row. A row without a stored decision is read from its due_at column. */
function dueOf(row: WorkItemRow, stored: StoredEvidence | null): ItemDue {
  const due = stored?.due;
  if (due?.status === 'NEEDS_CLARIFICATION') {
    return { status: 'NEEDS_CLARIFICATION', reason: due.reason ?? 'AMBIGUOUS_TIME', timezone: due.timezone };
  }
  if (row.due_at !== null) return { status: 'SET', at: row.due_at, timezone: due?.timezone ?? 'UTC' };
  return { status: 'NONE' };
}

function toRecord(row: WorkItemRow): WorkItemRecord {
  const stored = parseJson<StoredEvidence | null>(row.evidence_json, null);
  return {
    due: dueOf(row, stored),
    row,
    summary: row.summary ?? '',
    sourceLabel: stored?.sourceLabel ?? '',
    sourceUrl: stored?.sourceUrl ?? null,
    snippets: Array.isArray(stored?.snippets) ? stored.snippets : [],
    targets: parseJson<ResolvedTarget[]>(row.targets_json, []),
    sourceRef: { source: row.source, externalId: row.source_external_id, revision: row.source_revision },
  };
}

const COLUMNS = `id, owner_id, workspace_id, source, source_external_id, source_revision, author_id, chat_id,
  thread_id, summary, evidence_json, targets_json, notion_context_json, due_at, status, version, created_at,
  updated_at, expires_at, purged_at`;

/**
 * The item shows the text of the source revision it names. After an edit that arrived without the new
 * text the stored content is superseded, so the item is withheld until the text is supplied.
 */
const CONTENT_CURRENT = "json_extract(evidence_json, '$.snippets[0].revision') = source_revision";

/**
 * Proposal states of an item whose steps were queued or already ran. The item counts as handled.
 * PARTIAL is not among them: the Notion task exists and the reply failed, so the item stays open for one
 * more proposal that sends the reply only. UNKNOWN stays handled, because a retry could duplicate a write.
 */
const HANDLED_STATES = ['CONFIRMED', 'EXECUTING', 'SUCCEEDED', 'UNKNOWN'];
const HANDLED_SQL = HANDLED_STATES.map((state) => `'${state}'`).join(', ');

/**
 * One item of this owner that can still be worked on: open, not purged, not past its retention and
 * showing current content. A foreign, unknown, revoked, expired or superseded id is the same answer: null.
 */
export function readOpenWorkItem(db: Db, ownerId: string, itemId: string, nowIso: string): WorkItemRecord | null {
  const row = db
    .prepare(
      `SELECT ${COLUMNS} FROM work_items
       WHERE id = ? AND owner_id = ? AND status = 'OPEN' AND purged_at IS NULL AND expires_at > ? AND ${CONTENT_CURRENT}`,
    )
    .get(itemId, ownerId, nowIso) as WorkItemRow | undefined;
  return row === undefined ? null : toRecord(row);
}

/** True once a confirmed proposal of the item was queued: a second one would act on the same handoff again. */
export function isHandled(db: Db, itemId: string): boolean {
  return (
    db.prepare(`SELECT 1 AS present FROM proposals WHERE work_item_id = ? AND state IN (${HANDLED_SQL}) LIMIT 1`).get(itemId) !==
    undefined
  );
}

/** True when a Notion task was already created for the item, so another create step would duplicate it. */
export function hasCreatedTask(db: Db, itemId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS present FROM outbox_steps s JOIN proposals p ON p.id = s.proposal_id
         WHERE p.work_item_id = ? AND s.step_type = 'notion.create_task' AND s.status = 'SUCCEEDED' LIMIT 1`,
      )
      .get(itemId) !== undefined
  );
}

/** The newest proposal of an item that is neither dead nor overdue, or null. */
export function readActiveProposal(
  db: Db,
  itemId: string,
  nowIso: string,
): { id: string; revision: number; state: string } | null {
  const row = db
    .prepare(
      `SELECT id, revision, state FROM proposals
       WHERE work_item_id = ?
         AND state NOT IN ('CANCELLED', 'EXPIRED', 'INVALIDATED')
         AND NOT (state IN ('DRAFT', 'AWAITING_CONFIRMATION') AND expires_at <= ?)
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId, nowIso) as { id: string; revision: number; state: string } | undefined;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Input checks for createFromSource
// ---------------------------------------------------------------------------

function invalid(message: string): ApiError {
  return new ApiError('VALIDATION_FAILED', message);
}

function checkTargets(targets: readonly ResolvedTarget[]): ResolvedTarget[] {
  if (targets.length > 8) throw invalid('an item has at most 8 targets');
  const seen = new Set<string>();
  return targets.map((target) => {
    if (!TARGET_REF.test(target.targetRef) || seen.has(target.targetRef)) throw invalid('targetRef is invalid or repeated');
    seen.add(target.targetRef);
    if (target.kind !== 'telegram_chat') throw invalid('unsupported target kind');
    if (!CHAT_ID.test(target.chatId)) throw invalid('target chatId is not a decimal chat id');
    if (target.threadId !== null && !THREAD_ID.test(target.threadId)) throw invalid('target threadId is not a topic id');
    if (target.replyToMessageId !== null && !THREAD_ID.test(target.replyToMessageId)) {
      throw invalid('target replyToMessageId is not a message id');
    }
    const label = clipCodePoints(singleLine(target.label), 80) || 'Telegram chat';
    return {
      targetRef: target.targetRef,
      kind: 'telegram_chat',
      chatId: target.chatId,
      threadId: target.threadId,
      replyToMessageId: target.replyToMessageId,
      label,
    };
  });
}

function summarize(text: string): string {
  const line = singleLine(text);
  if (line === '') return '(no text)';
  const points = Array.from(line);
  return points.length <= SUMMARY_MAX ? line : `${points.slice(0, SUMMARY_MAX - 3).join('')}...`;
}

export function createWorkItemService(deps: WorkItemDeps): WorkItemService {
  const { db, clock, logger, config, notionContext, directory } = deps;
  const aiDraft = deps.aiDraft === true;

  function ownerTimezone(ownerId: string): string {
    const zone = directory.get(ownerId)?.timezone;
    return zone !== undefined && isKnownTimezone(zone) ? zone : config.defaultTimezone;
  }

  /** Reads the request text for a due date. Only time expressions are taken from it. */
  function decideDue(ownerId: string, text: string, eventAt: string): { due: ItemDue; stored: StoredDue } {
    const timezone = ownerTimezone(ownerId);
    const resolution = resolveDue({
      text,
      eventAt,
      timezone,
      defaultTimezone: config.defaultTimezone,
      now: clock.now(),
    });
    const due = itemDueFromResolution(resolution, timezone);
    const stored: StoredDue = {
      status: due.status,
      timezone: resolution.kind === 'absolute' ? resolution.timezone : timezone,
      ...(resolution.kind === 'needs_clarification' ? { reason: resolution.reason } : {}),
      extracted: true,
    };
    return { due, stored };
  }

  function toWorkItem(row: WorkItemRow): WorkItem {
    const due = dueOf(row, parseJson<StoredEvidence | null>(row.evidence_json, null));
    return {
      id: row.id,
      ownerId: row.owner_id,
      sourceRefs: [{ source: row.source, externalId: row.source_external_id, revision: row.source_revision }],
      summary: row.summary ?? '',
      dueAt: row.due_at,
      dueTimezone: due.status === 'NONE' ? null : due.timezone,
      dueStatus: due.status,
      status: row.status,
      createdAt: row.created_at,
    };
  }

  function toInboxDto(record: WorkItemRecord, timezone: string, nowIso: string): InboxItemDto {
    const active = readActiveProposal(db, record.row.id, nowIso);
    return {
      id: record.row.id,
      summary: record.summary,
      sourceLabel: record.sourceLabel,
      dueAt: record.row.due_at,
      timezone,
      dueStatus: record.due.status,
      dueLabel: describeItemDue(record.due, timezone),
      receivedAt: record.row.created_at,
      status: record.row.status === 'OPEN' && isHandled(db, record.row.id) ? 'CLOSED' : record.row.status,
      activeProposalId: active?.id ?? null,
    };
  }

  function activeStamp(itemId: string, nowIso: string): string {
    const active = readActiveProposal(db, itemId, nowIso);
    return active === null ? '-' : `${active.id}.${active.revision}.${active.state}`;
  }

  // -------------------------------------------------------------------------
  // Notion context: bounded, cached for a short time, never fatal
  // -------------------------------------------------------------------------

  interface CachedContext {
    fetchedAt: number;
    tasks: NotionTaskDto[];
  }

  function cleanTasks(result: Extract<NotionReadResult, { ok: true }>): NotionTaskDto[] {
    return result.tasks.slice(0, NOTION_CONTEXT_LIMIT).map((task) => ({
      id: String(task.id),
      title: clipCodePoints(singleLine(String(task.title ?? '')), 200),
      status: clipCodePoints(singleLine(String(task.status ?? '')), 60),
      dueAt: task.dueAt ?? null,
      url: task.url ?? null,
    }));
  }

  type ContextAnswer = { status: ItemDetailResponse['notionContextStatus']; tasks: NotionTaskDto[] };

  /** One Notion read shared by every caller that arrives while it is running. */
  let inflight: Promise<NotionReadResult> | null = null;
  /** The last failed read, answered again for a few seconds instead of asking a provider that is down. */
  let failure: { at: number; answer: ContextAnswer } | null = null;

  function fetchContext(): Promise<NotionReadResult> {
    if (inflight !== null) return inflight;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<NotionReadResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, errorCode: 'TIMEOUT' }), CONTEXT_TIMEOUT_MS);
      timer.unref();
    });
    let read: Promise<NotionReadResult>;
    try {
      read = Promise.resolve(notionContext.listOpenTasks({ project: config.notion.project, limit: NOTION_CONTEXT_LIMIT }));
    } catch {
      read = Promise.resolve({ ok: false, errorCode: 'ADAPTER_ERROR' });
    }
    const guarded = read.catch((): NotionReadResult => ({ ok: false, errorCode: 'ADAPTER_ERROR' }));
    const shared = Promise.race([guarded, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      inflight = null;
    });
    inflight = shared;
    return shared;
  }

  async function readContext(record: WorkItemRecord): Promise<ContextAnswer> {
    const cached = parseJson<CachedContext | null>(record.row.notion_context_json, null);
    if (cached !== null && Number.isFinite(cached.fetchedAt) && clock.nowMs() - cached.fetchedAt < CONTEXT_CACHE_MS) {
      return { status: 'OK', tasks: cached.tasks };
    }
    if (failure !== null && clock.nowMs() - failure.at < CONTEXT_FAILURE_MS) return failure.answer;
    const result = await fetchContext();
    if (!result.ok) {
      const answer: ContextAnswer =
        result.errorCode === NOT_CONFIGURED ? { status: 'DISABLED', tasks: [] } : { status: 'UNAVAILABLE', tasks: [] };
      if (result.errorCode !== NOT_CONFIGURED) logger.warn('work_item.notion_context_unavailable', { errorCode: result.errorCode });
      failure = { at: clock.nowMs(), answer };
      return answer;
    }
    failure = null;
    const tasks = cleanTasks(result);
    const stamp: CachedContext = { fetchedAt: clock.nowMs(), tasks };
    db.prepare('UPDATE work_items SET notion_context_json = ? WHERE id = ? AND purged_at IS NULL').run(
      JSON.stringify(stamp),
      record.row.id,
    );
    return { status: 'OK', tasks };
  }

  // -------------------------------------------------------------------------
  // Service
  // -------------------------------------------------------------------------

  const service: WorkItemService = {
    createFromSource(input: CreateWorkItemInput): WorkItem {
      const { event } = input;
      if (event.source !== 'telegram') throw invalid('unsupported source');
      const match = EXTERNAL_ID.exec(event.externalId);
      const { chatId, threadId } = event.allowedScope;
      if (match === null || match[1] !== chatId) throw invalid('externalId must be <chatId>:<messageId>');
      if (!CHAT_ID.test(chatId) || (threadId !== null && !THREAD_ID.test(threadId))) throw invalid('invalid source scope');
      if (!USER_ID.test(event.authorId)) throw invalid('authorId is not a decimal user id');
      if (!Number.isInteger(event.revision) || event.revision < 1) throw invalid('revision must be a positive integer');
      if (!TIMESTAMP.test(event.occurredAt)) throw invalid('occurredAt must be a UTC timestamp');
      if (input.dueAt !== null && (!TIMESTAMP.test(input.dueAt) || Number.isNaN(Date.parse(input.dueAt)))) {
        throw invalid('dueAt must be a UTC timestamp');
      }
      const targets = checkTargets(input.targets);

      const owner = directory.get(input.ownerId);
      if (owner === null) throw new ApiError('NOT_FOUND', 'the owner does not exist');

      const now = clock.now();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + config.retention.textHours * 3_600_000).toISOString();
      const text = normalizeText(event.text).trim();
      // An explicit due wins. Otherwise the request text is read for a time expression when the caller asks.
      let dueAt: string | null = input.dueAt;
      let storedDue: StoredDue;
      if (input.dueAt !== null) {
        storedDue = { status: 'SET', timezone: ownerTimezone(input.ownerId), extracted: false };
      } else if (input.extractDue === true) {
        const decided = decideDue(input.ownerId, text, event.occurredAt);
        dueAt = decided.due.status === 'SET' ? decided.due.at : null;
        storedDue = decided.stored;
      } else {
        storedDue = { status: 'NONE', timezone: ownerTimezone(input.ownerId), extracted: false };
      }
      const evidence: StoredEvidence = {
        v: 1,
        sourceLabel: clipCodePoints(singleLine(event.sourceLabel), 120) || 'Telegram',
        sourceUrl: event.sourceUrl !== null && SOURCE_URL.test(event.sourceUrl) ? event.sourceUrl : null,
        snippets: [
          {
            ref: 'ev_1',
            authorLabel: clipCodePoints(singleLine(event.authorLabel), 80) || 'Unknown',
            text: clipCodePoints(text, EVIDENCE_TEXT_MAX),
            at: event.occurredAt,
            revision: event.revision,
          },
        ],
        due: storedDue,
      };

      return transaction(db, () => {
        const inserted = db
          .prepare(
            `INSERT INTO work_items (id, owner_id, workspace_id, inbox_update_id, source, source_external_id,
               source_revision, author_id, chat_id, thread_id, summary, evidence_json, targets_json, due_at,
               status, version, created_at, updated_at, expires_at)
             VALUES (?, ?, ?, ?, 'telegram', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 1, ?, ?, ?)
             ON CONFLICT (owner_id, source, source_external_id) DO NOTHING`,
          )
          .run(
            newId('wi'),
            input.ownerId,
            owner.workspaceId,
            input.inboxUpdateId,
            event.externalId,
            event.revision,
            event.authorId,
            chatId,
            threadId,
            summarize(text),
            JSON.stringify(evidence),
            JSON.stringify(targets),
            dueAt,
            nowIso,
            nowIso,
            expiresAt,
          );
        const row = db
          .prepare(`SELECT ${COLUMNS} FROM work_items WHERE owner_id = ? AND source = 'telegram' AND source_external_id = ?`)
          .get(input.ownerId, event.externalId) as unknown as WorkItemRow;
        if (Number(inserted.changes) > 0) logger.info('work_item.created', { workItemId: row.id });
        return toWorkItem(row);
      });
    },

    invalidateSource({ source, externalId, revision, text, authorLabel }) {
      if (source !== 'telegram') return 0;
      return transaction(db, () => {
        const nowIso = clock.now().toISOString();
        const rows = db
          .prepare(
            `SELECT id, owner_id, source_revision, status, evidence_json, due_at FROM work_items
             WHERE source = 'telegram' AND source_external_id = ?`,
          )
          .all(externalId) as {
          id: string;
          owner_id: string;
          source_revision: number;
          status: WorkItemStatus;
          evidence_json: string | null;
          due_at: string | null;
        }[];
        let invalidated = 0;
        for (const row of rows) {
          if (revision === null) {
            if (row.status === 'REVOKED') continue;
            db.prepare("UPDATE work_items SET status = 'REVOKED', version = version + 1, updated_at = ? WHERE id = ?").run(
              nowIso,
              row.id,
            );
          } else if (revision > row.source_revision) {
            // The new text, when given, replaces the summary and the evidence together with the bump.
            let summary: string | null = null;
            let evidenceJson: string | null = row.evidence_json;
            let dueAt: string | null = row.due_at;
            const stored = parseJson<StoredEvidence | null>(row.evidence_json, null);
            const first = stored?.snippets?.[0];
            if (text !== undefined && stored !== null && first !== undefined) {
              const clean = normalizeText(text).trim();
              summary = summarize(clean);
              const label = authorLabel === undefined ? first.authorLabel : clipCodePoints(singleLine(authorLabel), 80) || first.authorLabel;
              const snippet: StoredSnippet = { ...first, authorLabel: label, text: clipCodePoints(clean, EVIDENCE_TEXT_MAX), revision };
              let due = stored.due;
              if (due?.extracted === true) {
                // The date came from the old text, so the new text decides it again, from the same message time.
                const decided = decideDue(row.owner_id, clean, first.at);
                dueAt = decided.due.status === 'SET' ? decided.due.at : null;
                due = decided.stored;
              }
              evidenceJson = JSON.stringify({
                ...stored,
                snippets: [snippet, ...stored.snippets.slice(1)],
                ...(due === undefined ? {} : { due }),
              });
            } else if (stored !== null && first !== undefined) {
              // No replacement text: the superseded text must not stay stored. The snippet keeps its old
              // revision, so the item stays withheld until an edit supplies the text again.
              const due: StoredDue | undefined =
                stored.due?.extracted === true ? { status: 'NONE', timezone: stored.due.timezone, extracted: true } : stored.due;
              if (stored.due?.extracted === true) dueAt = null;
              evidenceJson = JSON.stringify({
                ...stored,
                snippets: [{ ...first, text: '' }, ...stored.snippets.slice(1)],
                ...(due === undefined ? {} : { due }),
              });
            }
            db.prepare(
              `UPDATE work_items SET source_revision = ?, summary = ?, evidence_json = ?, due_at = ?,
                 version = version + 1, updated_at = ? WHERE id = ?`,
            ).run(revision, summary, evidenceJson, dueAt, nowIso, row.id);
          } else {
            continue;
          }
          const result = db
            .prepare(
              `UPDATE proposals SET state = 'INVALIDATED', updated_at = ?
               WHERE work_item_id = ? AND state IN ('DRAFT', 'AWAITING_CONFIRMATION')`,
            )
            .run(nowIso, row.id);
          invalidated += Number(result.changes);
        }
        if (invalidated > 0) logger.info('work_item.proposals_invalidated', { count: invalidated });
        return invalidated;
      });
    },

    listInbox(ownerId: string): InboxResponse {
      const nowIso = clock.now().toISOString();
      const rows = db
        .prepare(
          `SELECT ${COLUMNS} FROM work_items
           WHERE owner_id = ? AND status = 'OPEN' AND purged_at IS NULL AND expires_at > ? AND ${CONTENT_CURRENT}
             AND NOT EXISTS (SELECT 1 FROM proposals WHERE proposals.work_item_id = work_items.id AND proposals.state IN (${HANDLED_SQL}))
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(ownerId, nowIso, INBOX_LIMIT) as unknown as WorkItemRow[];
      const timezone = ownerTimezone(ownerId);
      const records = rows.map(toRecord);
      const items = records.map((record) => toInboxDto(record, timezone, nowIso));
      const version = sha256Hex(
        canonicalize(records.map((record) => [record.row.id, record.row.version, activeStamp(record.row.id, nowIso)])),
      ).slice(0, 16);
      return { version, items };
    },

    async getItem(ownerId: string, itemId: string): Promise<ItemDetailResponse> {
      const record = readOpenWorkItem(db, ownerId, itemId, clock.now().toISOString());
      if (record === null) throw new ApiError('NOT_FOUND', 'item not found');
      const context = await readContext(record);
      // Time moved while waiting for Notion: answer from the state as of now.
      const nowIso = clock.now().toISOString();
      const current = readOpenWorkItem(db, ownerId, itemId, nowIso);
      if (current === null) throw new ApiError('NOT_FOUND', 'item not found');

      const timezone = ownerTimezone(ownerId);
      const evidence: EvidenceDto[] = current.snippets.map((snippet) => ({
        ref: snippet.ref,
        authorLabel: snippet.authorLabel,
        text: snippet.text,
        at: snippet.at,
      }));
      const targets: TargetDto[] = current.targets.map((target) => ({ targetRef: target.targetRef, label: target.label }));
      const templates = listReplyTemplates().map((template) => renderTemplate(template, current.summary));
      const item = toInboxDto(current, timezone, nowIso);
      const version = sha256Hex(
        canonicalize([
          current.row.version,
          activeStamp(current.row.id, nowIso),
          context.status,
          context.tasks.map((task) => [task.id, task.title, task.status, task.dueAt]),
          aiDraft,
        ]),
      ).slice(0, 16);
      return {
        version,
        item,
        evidence,
        notionContextStatus: context.status,
        notionTasks: context.tasks,
        targets,
        templates: templates.map((template) => ({
          id: template.id,
          label: template.label,
          replyText: template.replyText,
          taskTitle: template.taskTitle,
        })),
        ...(aiDraft ? { aiDraft: true } : {}),
      };
    },
  };
  return service;
}
