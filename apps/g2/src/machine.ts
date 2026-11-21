// Screen state machine. Pure: `step(state, action)` returns the next state and a list of effects for the
// runtime to perform. Nothing here touches the bridge, the network, the clock or storage.
//
// Safety properties kept here:
// - A click never confirms. Only a long press on the last preview page of the current proposal does, and
//   only with the id, revision, hash and nonce of the proposal that is on screen.
// - Every intent carries the revision of the view it was made on. An intent from an older view is dropped,
//   so a gesture aimed at a previous screen cannot act on a new card.
// - A restored session never confirms by itself: a draft that is still waiting opens on its detail card.

import type {
  ConfirmRequest,
  InboxResponse,
  ItemDetailResponse,
  ProposalDto,
  ReceiptDto,
  ReplyTemplateDto,
  TurnRequest,
} from '../../../contracts/api.types.ts';
import type { ApiFailureCode, ApiResult } from './api.ts';
import { errorText } from './format.ts';
import type { Intent } from './input.ts';
import { confirmableProposal, detailPages, previewPages } from './pages.ts';
import { limitReached } from './recording.ts';
import { clipToLines } from './text.ts';

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export type BackTo = 'root' | 'inbox' | 'detail' | 'templates' | 'preview';

export type BusyStage = 'load' | 'open_item' | 'open_proposal' | 'draft' | 'ai_draft' | 'voice' | 'confirm_check';

export type Screen =
  | { kind: 'boot' }
  | {
      kind: 'pairing';
      phase: 'creating' | 'waiting' | 'expired' | 'failed';
      code: string | null;
      sessionId: string | null;
      expiresAtMs: number | null;
      pollMs: number;
    }
  | { kind: 'root' }
  | { kind: 'inbox' }
  | { kind: 'detail'; itemId: string; page: number }
  | { kind: 'templates'; itemId: string }
  | { kind: 'targets'; itemId: string; templateId: string }
  | { kind: 'busy'; seq: number; stage: BusyStage; label: string; back: BackTo; itemId: string | null }
  | { kind: 'preview'; page: number }
  | { kind: 'confirming'; seq: number }
  | { kind: 'receipt'; receiptId: string }
  | { kind: 'notice'; text: string; next: BackTo; itemId: string | null }
  /**
   * The server could not settle the due date of the task and says so. A click is the explicit "no due
   * date": the same request goes out again with that choice, and the draft it returns is still reviewed
   * and confirmed on its own. Leaving the screen sends nothing.
   */
  | { kind: 'due_choice'; text: string; itemId: string; request: TurnRequest };

export interface RecordingInfo {
  itemId: string;
  startedAt: number;
  elapsedMs: number;
}

export interface AppState {
  /** Revision of the view. Bumped whenever what a gesture would act on changes. */
  rev: number;
  semantic: string;
  screen: Screen;
  paired: boolean;
  online: boolean;
  now: number;
  /** Item to reopen after a restart, as remembered by the previous run. */
  resumeItemId: string | null;
  inbox: InboxResponse | null;
  detail: ItemDetailResponse | null;
  /** The draft shown in the preview, or the draft waiting on the detail card. */
  proposal: ProposalDto | null;
  receipt: ReceiptDto | null;
  recording: RecordingInfo | null;
  seq: number;
  /** The turn request in flight, kept so that a due question can be answered with the same request. */
  lastTurn?: TurnRequest | null;
}

export type PollTarget =
  | { kind: 'inbox'; version: string | null }
  | { kind: 'item'; id: string; version: string | null }
  | { kind: 'proposal'; id: string; version: string | null }
  | { kind: 'receipt'; id: string; version: string | null }
  | { kind: 'pairing'; sessionId: string };

export type Effect =
  | { type: 'fetch'; target: PollTarget }
  | { type: 'create_pairing' }
  | { type: 'clear_token' }
  | { type: 'turn'; seq: number; request: TurnRequest }
  | { type: 'confirm'; seq: number; proposalId: string; body: ConfirmRequest }
  | { type: 'cancel_proposal'; proposalId: string }
  | { type: 'start_recording'; itemId: string }
  | { type: 'finish_recording'; seq: number; itemId: string }
  | { type: 'cancel_recording' }
  | { type: 'shutdown' };

export type Action =
  | { type: 'boot'; paired: boolean; resumeItemId: string | null; at: number }
  | { type: 'input'; intent: Intent }
  | { type: 'fetched'; target: PollTarget; result: ApiResult<unknown>; at: number }
  | {
      type: 'pairing_created';
      at: number;
      result:
        | { ok: true; sessionId: string; code: string; expiresAtMs: number; pollMs: number }
        | { ok: false };
    }
  | { type: 'paired'; at: number }
  | { type: 'pairing_ended'; reason: 'expired' | 'lost' }
  | { type: 'tick'; at: number }
  | { type: 'turn_done'; seq: number; result: ApiResult<unknown> }
  | { type: 'audio_done'; seq: number; result: ApiResult<unknown> | { ok: false; status: 0; code: 'TOO_SHORT'; message: string } }
  | { type: 'confirm_done'; seq: number; result: ApiResult<unknown> }
  | { type: 'recording_limit' }
  | { type: 'mic_failed' }
  | { type: 'foreground_exit' };

export interface StepResult {
  state: AppState;
  effects: Effect[];
}

interface Reduced {
  state: AppState;
  effects: Effect[];
}

export const MAX_LIST_ROWS = 20;

/** Label of the first row of the reply list when the server can draft with AI. */
export const AI_DRAFT_LABEL = 'AI draft';

export type ReplyRow = { kind: 'ai' } | { kind: 'template'; template: ReplyTemplateDto };

/**
 * Rows of the reply list. The "AI draft" row comes first and only when the server said that drafting is
 * available for this item. Without it the list is exactly the server's templates.
 */
export function replyRows(detail: ItemDetailResponse | null): ReplyRow[] {
  if (detail === null) return [];
  const rows: ReplyRow[] = detail.aiDraft === true ? [{ kind: 'ai' }] : [];
  for (const template of detail.templates) rows.push({ kind: 'template', template });
  return rows.slice(0, MAX_LIST_ROWS);
}

const CONFIRMED_STATES: ReadonlySet<string> = new Set([
  'CONFIRMED',
  'EXECUTING',
  'SUCCEEDED',
  'PARTIAL',
  'FAILED',
  'UNKNOWN',
]);

const RECEIPT_TERMINAL: ReadonlySet<string> = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN']);

export function initialState(): AppState {
  const state: AppState = {
    rev: 0,
    semantic: '',
    screen: { kind: 'boot' },
    paired: false,
    online: true,
    now: 0,
    resumeItemId: null,
    inbox: null,
    detail: null,
    proposal: null,
    receipt: null,
    recording: null,
    seq: 0,
  };
  return { ...state, semantic: semanticKey(state) };
}

// ---------------------------------------------------------------------------
// Derived values
// ---------------------------------------------------------------------------

/** Rows of the inbox list that can be shown and selected. */
export function inboxRows(state: AppState): ItemRow[] {
  return (state.inbox?.items ?? []).slice(0, MAX_LIST_ROWS);
}
type ItemRow = InboxResponse['items'][number];

export function draftWaiting(state: AppState): boolean {
  return state.proposal !== null && state.proposal.state === 'AWAITING_CONFIRMATION' && state.proposal.nonce !== null;
}

/** A draft that is waiting and that the client can show in full. Only such a draft can be confirmed. */
export function confirmable(state: AppState): boolean {
  return state.proposal !== null && confirmableProposal(state.proposal);
}

/** A confirming press that arrives sooner than this after the view was drawn is ignored. */
export const CONFIRM_SETTLE_MS = 700;

export function detailPageCount(state: AppState): number {
  return state.detail === null ? 1 : detailPages(state.detail, draftWaiting(state)).length;
}

export function previewPageCount(state: AppState): number {
  return state.proposal === null ? 1 : previewPages(state.proposal).length;
}

/** What identifies the view for gesture purposes. When it changes, older gestures no longer apply. */
export function semanticKey(state: AppState): string {
  const { screen } = state;
  switch (screen.kind) {
    case 'boot':
      return 'boot';
    case 'pairing':
      return `pairing:${screen.phase}:${screen.code ?? ''}`;
    case 'root':
      return 'root';
    case 'inbox':
      return `inbox:${state.inbox?.version ?? ''}`;
    case 'detail':
      return `detail:${screen.itemId}:${screen.page}:${state.detail?.version ?? ''}:${state.proposal?.version ?? ''}`;
    case 'templates':
      return `templates:${screen.itemId}:${state.detail?.version ?? ''}`;
    case 'targets':
      return `targets:${screen.itemId}:${screen.templateId}`;
    case 'busy':
      return `busy:${screen.seq}:${screen.stage}`;
    case 'preview': {
      const p = state.proposal;
      return p === null
        ? 'preview:none'
        : `preview:${p.id}:${p.revision}:${p.canonicalHash}:${p.state}:${p.nonce === null ? 0 : 1}:${screen.page}`;
    }
    case 'confirming':
      return `confirming:${screen.seq}`;
    case 'receipt':
      return `receipt:${screen.receiptId}:${state.receipt?.version ?? ''}`;
    case 'notice':
      return `notice:${screen.text}:${screen.next}`;
    case 'due_choice':
      return `due_choice:${screen.itemId}:${screen.text}`;
  }
}

/** The item the user is working on, remembered so that a restart can come back to it. */
export function resumeItemId(state: AppState): string | null {
  const { screen } = state;
  switch (screen.kind) {
    case 'detail':
    case 'templates':
    case 'targets':
      return screen.itemId;
    case 'preview':
      return state.proposal?.workItemId ?? null;
    case 'receipt':
      return state.proposal?.workItemId ?? state.detail?.item.id ?? null;
    case 'busy':
      // The first answer of the inbox has not come yet: keep the pointer the previous run left.
      return screen.stage === 'load' ? state.resumeItemId : screen.itemId;
    case 'confirming':
      return state.proposal?.workItemId ?? null;
    case 'notice':
      return screen.itemId;
    case 'due_choice':
      return screen.itemId;
    default:
      return null;
  }
}

function sameTarget(a: PollTarget, b: PollTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'inbox') return true;
  if (a.kind === 'pairing' && b.kind === 'pairing') return a.sessionId === b.sessionId;
  if ('id' in a && 'id' in b) return a.id === b.id;
  return false;
}

/** Every target whose result the current screen is waiting for or polling. */
function wantedTargets(state: AppState): PollTarget[] {
  const { screen } = state;
  switch (screen.kind) {
    case 'pairing':
      return screen.phase === 'waiting' && screen.sessionId !== null
        ? [{ kind: 'pairing', sessionId: screen.sessionId }]
        : [];
    case 'root':
    case 'inbox':
      return [{ kind: 'inbox', version: state.inbox?.version ?? null }];
    case 'detail': {
      const targets: PollTarget[] = [{ kind: 'item', id: screen.itemId, version: state.detail?.version ?? null }];
      const active = state.detail?.item.activeProposalId ?? null;
      if (active !== null) targets.push({ kind: 'proposal', id: active, version: state.proposal?.id === active ? state.proposal.version : null });
      return targets;
    }
    case 'preview':
      return state.proposal === null ? [] : [{ kind: 'proposal', id: state.proposal.id, version: state.proposal.version }];
    case 'receipt':
      return [{ kind: 'receipt', id: screen.receiptId, version: state.receipt?.version ?? null }];
    case 'busy':
      switch (screen.stage) {
        case 'load':
          return [{ kind: 'inbox', version: null }];
        case 'open_item':
          return screen.itemId === null ? [] : [{ kind: 'item', id: screen.itemId, version: null }];
        case 'open_proposal': {
          const active = state.detail?.item.activeProposalId ?? null;
          return active === null ? [] : [{ kind: 'proposal', id: active, version: null }];
        }
        case 'confirm_check':
          return state.proposal === null ? [] : [{ kind: 'proposal', id: state.proposal.id, version: null }];
        default:
          return [];
      }
    default:
      return [];
  }
}

/** What to poll every couple of seconds on the active screen, or null when nothing changes by itself. */
export function pollPlan(state: AppState): PollTarget | null {
  const { screen } = state;
  if (screen.kind === 'busy' || screen.kind === 'confirming' || screen.kind === 'notice' || screen.kind === 'due_choice') return null;
  if (screen.kind === 'receipt' && state.receipt !== null && RECEIPT_TERMINAL.has(state.receipt.outcome)) return null;
  return wantedTargets(state)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

const ok = (state: AppState, effects: Effect[] = []): Reduced => ({ state, effects });

function toPairing(state: AppState): Reduced {
  return {
    state: {
      ...state,
      paired: false,
      inbox: null,
      detail: null,
      proposal: null,
      receipt: null,
      recording: null,
      screen: { kind: 'pairing', phase: 'creating', code: null, sessionId: null, expiresAtMs: null, pollMs: 2000 },
    },
    effects: [{ type: 'clear_token' }, { type: 'create_pairing' }],
  };
}

function isUnauthorized(result: ApiResult<unknown>): boolean {
  return !result.ok && result.status === 401;
}

function notice(state: AppState, text: string, next: BackTo, itemId: string | null = null): Reduced {
  return ok({ ...state, recording: null, screen: { kind: 'notice', text, next, itemId } });
}

function goRoot(state: AppState): Reduced {
  return ok({ ...state, screen: { kind: 'root' } }, [{ type: 'fetch', target: { kind: 'inbox', version: state.inbox?.version ?? null } }]);
}

function goInbox(state: AppState): Reduced {
  return ok({ ...state, screen: { kind: 'inbox' } }, [{ type: 'fetch', target: { kind: 'inbox', version: state.inbox?.version ?? null } }]);
}

function openItem(state: AppState, itemId: string): Reduced {
  const seq = state.seq + 1;
  return ok(
    {
      ...state,
      seq,
      proposal: null,
      receipt: null,
      screen: { kind: 'busy', seq, stage: 'open_item', label: 'Opening...', back: 'inbox', itemId },
    },
    [{ type: 'fetch', target: { kind: 'item', id: itemId, version: null } }],
  );
}

function goDetail(state: AppState, itemId: string): Reduced {
  if (state.detail !== null && state.detail.item.id === itemId) {
    return ok({ ...state, screen: { kind: 'detail', itemId, page: 0 } }, [
      { type: 'fetch', target: { kind: 'item', id: itemId, version: state.detail.version } },
    ]);
  }
  return openItem(state, itemId);
}

function navigate(state: AppState, to: BackTo, itemId: string | null): Reduced {
  switch (to) {
    case 'root':
      return goRoot(state);
    case 'inbox':
      return goInbox(state);
    case 'detail':
      return itemId === null ? goInbox(state) : goDetail(state, itemId);
    case 'templates':
      return itemId !== null && state.detail !== null && state.detail.item.id === itemId
        ? ok({ ...state, screen: { kind: 'templates', itemId } })
        : navigate(state, 'detail', itemId);
    case 'preview':
      return state.proposal !== null && draftWaiting(state)
        ? ok({ ...state, screen: { kind: 'preview', page: previewPageCount(state) - 1 } })
        : navigate(state, 'detail', itemId);
  }
}

function startTurn(state: AppState, itemId: string, templateId: string, targetRef: string | null): Reduced {
  const seq = state.seq + 1;
  const request: TurnRequest =
    targetRef === null ? { kind: 'TEMPLATE', itemId, templateId } : { kind: 'TEMPLATE', itemId, templateId, targetRef };
  return ok(
    { ...state, seq, lastTurn: request, screen: { kind: 'busy', seq, stage: 'draft', label: 'Drafting reply...', back: 'templates', itemId } },
    [{ type: 'turn', seq, request }],
  );
}

/** Asks the server for an AI draft. No text is sent: the draft comes from the request on the card. */
function startAiDraft(state: AppState, itemId: string): Reduced {
  const seq = state.seq + 1;
  const request: TurnRequest = { kind: 'AI_DRAFT', itemId };
  return ok(
    { ...state, seq, lastTurn: request, screen: { kind: 'busy', seq, stage: 'ai_draft', label: 'AI is drafting...', back: 'templates', itemId } },
    [{ type: 'turn', seq, request }],
  );
}

/** The same request again, with the person's explicit "no due date". Never sent twice for one answer. */
function resendWithoutDue(state: AppState, itemId: string, request: TurnRequest): Reduced {
  const seq = state.seq + 1;
  const retried: TurnRequest = { ...request, noDueDate: true };
  const ai = request.kind === 'AI_DRAFT';
  return ok(
    {
      ...state,
      seq,
      lastTurn: retried,
      screen: {
        kind: 'busy',
        seq,
        stage: ai ? 'ai_draft' : 'draft',
        label: ai ? 'AI is drafting...' : 'Drafting reply...',
        back: 'detail',
        itemId,
      },
    },
    [{ type: 'turn', seq, request: retried }],
  );
}

function finishRecording(state: AppState): Reduced {
  const recording = state.recording;
  if (recording === null) return ok(state);
  const seq = state.seq + 1;
  return ok(
    {
      ...state,
      seq,
      recording: null,
      screen: { kind: 'busy', seq, stage: 'voice', label: 'Sending voice...', back: 'detail', itemId: recording.itemId },
    },
    [{ type: 'finish_recording', seq, itemId: recording.itemId }],
  );
}

function enterReceipt(state: AppState, receiptId: string): Reduced {
  return ok({ ...state, receipt: null, screen: { kind: 'receipt', receiptId } }, [
    { type: 'fetch', target: { kind: 'receipt', id: receiptId, version: null } },
  ]);
}

/** Routes a proposal that was loaded while opening an item. */
function routeOpenedProposal(state: AppState, proposal: ProposalDto): Reduced {
  const itemId = proposal.workItemId;
  if (proposal.state === 'AWAITING_CONFIRMATION' && proposal.nonce !== null) {
    // A restored draft waits on the detail card. It is shown again, never confirmed by itself.
    return ok({ ...state, proposal, screen: { kind: 'detail', itemId, page: 0 } });
  }
  if (CONFIRMED_STATES.has(proposal.state)) {
    return enterReceipt({ ...state, proposal }, proposal.receiptId ?? proposal.id);
  }
  return ok({ ...state, proposal: null, screen: { kind: 'detail', itemId, page: 0 } });
}

function ended(state: ProposalDto['state']): string {
  if (state === 'EXPIRED') return errorText('PROPOSAL_EXPIRED');
  if (state === 'INVALIDATED') return errorText('PROPOSAL_INVALIDATED');
  return 'The draft was cancelled.';
}

// ---------------------------------------------------------------------------
// Fetch results
// ---------------------------------------------------------------------------

function onFetched(state: AppState, target: PollTarget, result: ApiResult<unknown>, at: number): Reduced {
  if (!wantedTargets(state).some((wanted) => sameTarget(wanted, target))) return ok({ ...state, now: at });
  if (isUnauthorized(result)) return toPairing({ ...state, now: at });

  const offline = !result.ok && (result.code === 'NETWORK' || result.code === 'TIMEOUT');
  let base: AppState = { ...state, now: at, online: !offline };
  const screen = base.screen;
  const failedCode: ApiFailureCode | null = result.ok ? null : result.code;

  switch (target.kind) {
    case 'inbox': {
      if (result.ok && !result.notModified) base = { ...base, inbox: result.data as InboxResponse };
      if (screen.kind === 'busy' && screen.stage === 'load') {
        const resume = base.resumeItemId;
        base = { ...base, resumeItemId: null };
        if (resume !== null && base.inbox?.items.some((item) => item.id === resume)) return openItem(base, resume);
        return ok({ ...base, screen: { kind: 'root' } });
      }
      return ok(base);
    }

    case 'item': {
      if (failedCode !== null) {
        if (screen.kind === 'busy') return notice(base, errorText(failedCode), 'inbox');
        return ok(base);
      }
      if (result.ok && result.notModified) return ok(base);
      const detail = (result as { data: ItemDetailResponse }).data;
      base = { ...base, detail };
      const active = detail.item.activeProposalId;
      if (screen.kind === 'busy' && screen.stage === 'open_item') {
        if (active === null) return ok({ ...base, proposal: null, screen: { kind: 'detail', itemId: detail.item.id, page: 0 } });
        return ok(
          { ...base, screen: { ...screen, stage: 'open_proposal', label: 'Loading draft...' } },
          [{ type: 'fetch', target: { kind: 'proposal', id: active, version: null } }],
        );
      }
      if (screen.kind === 'detail') {
        if ((base.proposal?.id ?? null) !== active) {
          base = { ...base, proposal: null };
          if (active !== null) return ok(base, [{ type: 'fetch', target: { kind: 'proposal', id: active, version: null } }]);
        }
      }
      return ok(base);
    }

    case 'proposal': {
      if (failedCode !== null) {
        if (screen.kind === 'busy' && screen.stage === 'confirm_check') {
          // The confirm may have gone through. Say so, and make the user look at the item first.
          return notice({ ...base, proposal: null }, 'Could not check the result. Open the item before drafting again.', 'detail', screen.itemId);
        }
        if (screen.kind === 'busy') return notice(base, errorText(failedCode), 'inbox');
        if (screen.kind === 'preview' && failedCode === 'NOT_FOUND') return notice({ ...base, proposal: null }, errorText(failedCode), 'inbox');
        return ok(base);
      }
      if (result.ok && result.notModified) return ok(base);
      const proposal = (result as { data: ProposalDto }).data;

      if (screen.kind === 'busy' && screen.stage === 'open_proposal') return routeOpenedProposal(base, proposal);

      if (screen.kind === 'busy' && screen.stage === 'confirm_check') {
        if (CONFIRMED_STATES.has(proposal.state)) return enterReceipt({ ...base, proposal }, proposal.receiptId ?? proposal.id);
        if (proposal.state === 'AWAITING_CONFIRMATION' && proposal.nonce !== null) {
          const seen = base.proposal;
          const changed = seen === null || proposal.revision !== seen.revision || proposal.canonicalHash !== seen.canonicalHash;
          const next = { ...base, proposal };
          // A draft that changed meanwhile was not read: it is reviewed again from its first page.
          if (changed) return notice(next, 'The draft changed. Review it again.', 'detail', proposal.workItemId);
          return notice(next, 'Not confirmed. Review the draft and hold again.', 'preview', proposal.workItemId);
        }
        return notice({ ...base, proposal: null }, ended(proposal.state), 'detail', proposal.workItemId);
      }

      if (screen.kind === 'detail') {
        const waiting = proposal.state === 'AWAITING_CONFIRMATION' && proposal.nonce !== null;
        return ok({ ...base, proposal: waiting ? proposal : null });
      }

      if (screen.kind === 'preview' && base.proposal !== null) {
        if (CONFIRMED_STATES.has(proposal.state)) return enterReceipt({ ...base, proposal }, proposal.receiptId ?? proposal.id);
        if (proposal.state === 'AWAITING_CONFIRMATION' && proposal.nonce !== null) {
          const changed = proposal.revision !== base.proposal.revision || proposal.canonicalHash !== base.proposal.canonicalHash;
          const next = { ...base, proposal };
          const last = previewPageCount(next) - 1;
          // A new revision starts again at the first page: nothing seen before counts for it.
          return ok({ ...next, screen: { kind: 'preview', page: changed ? 0 : Math.min(screen.page, last) } });
        }
        return notice({ ...base, proposal: null }, ended(proposal.state), 'detail', proposal.workItemId);
      }
      return ok(base);
    }

    case 'receipt': {
      if (failedCode !== null) {
        return failedCode === 'NOT_FOUND' ? notice(base, errorText(failedCode), 'inbox') : ok(base);
      }
      if (result.ok && result.notModified) return ok(base);
      return ok({ ...base, receipt: (result as { data: ReceiptDto }).data });
    }

    case 'pairing':
      return ok(base);
  }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function onInput(state: AppState, intent: Intent): Reduced {
  // The release that ends a hold is harmless on any view. Everything else must match the view on screen.
  if (intent.kind !== 'long_press_release' && intent.viewRevision !== state.rev) return ok(state);
  const withNow = { ...state, now: intent.at };

  // Anything but the release cancels a running recording and does nothing else: the microphone must not
  // outlive its gesture, and a stray touch must not also act on the screen.
  if (state.recording !== null && intent.kind !== 'long_press_release') {
    return ok({ ...withNow, recording: null }, [{ type: 'cancel_recording' }]);
  }

  const { screen } = withNow;
  const { kind } = intent;

  switch (screen.kind) {
    case 'boot':
      return kind === 'double_click' ? ok(withNow, [{ type: 'shutdown' }]) : ok(withNow);

    case 'pairing':
      if (kind === 'double_click') return ok(withNow, [{ type: 'shutdown' }]);
      if (kind === 'click' && (screen.phase === 'expired' || screen.phase === 'failed')) {
        return ok({ ...withNow, screen: { ...screen, phase: 'creating', code: null, sessionId: null, expiresAtMs: null } }, [
          { type: 'create_pairing' },
        ]);
      }
      return ok(withNow);

    case 'root':
      if (kind === 'double_click') return ok(withNow, [{ type: 'shutdown' }]);
      if (kind === 'click') return goInbox(withNow);
      return ok(withNow);

    case 'inbox': {
      if (kind === 'double_click') return goRoot(withNow);
      if (kind !== 'click') return ok(withNow);
      const rows = inboxRows(withNow);
      if (rows.length === 0) return goInbox(withNow);
      const row = intent.index === null ? undefined : rows[intent.index];
      return row === undefined ? ok(withNow) : openItem(withNow, row.id);
    }

    case 'detail': {
      if (kind === 'double_click') return goInbox(withNow);
      if (kind === 'scroll_down') {
        return ok({ ...withNow, screen: { ...screen, page: Math.min(screen.page + 1, detailPageCount(withNow) - 1) } });
      }
      if (kind === 'scroll_up') return ok({ ...withNow, screen: { ...screen, page: Math.max(screen.page - 1, 0) } });
      if (kind === 'click') {
        if (draftWaiting(withNow)) return ok({ ...withNow, screen: { kind: 'preview', page: 0 } });
        if (replyRows(withNow.detail).length === 0) {
          return notice(withNow, 'No replies are available for this item.', 'detail', screen.itemId);
        }
        return ok({ ...withNow, screen: { kind: 'templates', itemId: screen.itemId } });
      }
      if (kind === 'long_press') {
        return ok({ ...withNow, recording: { itemId: screen.itemId, startedAt: intent.at, elapsedMs: 0 } }, [
          { type: 'start_recording', itemId: screen.itemId },
        ]);
      }
      if (kind === 'long_press_release') return finishRecording(withNow);
      return ok(withNow);
    }

    case 'templates': {
      if (kind === 'double_click') return goDetail(withNow, screen.itemId);
      if (kind !== 'click' || withNow.detail === null) return ok(withNow);
      const row = intent.index === null ? undefined : replyRows(withNow.detail)[intent.index];
      if (row === undefined) return ok(withNow);
      if (row.kind === 'ai') return startAiDraft(withNow, screen.itemId);
      const template = row.template;
      const targets = withNow.detail.targets;
      if (targets.length > 1) return ok({ ...withNow, screen: { kind: 'targets', itemId: screen.itemId, templateId: template.id } });
      return startTurn(withNow, screen.itemId, template.id, targets[0]?.targetRef ?? null);
    }

    case 'targets': {
      if (kind === 'double_click') return ok({ ...withNow, screen: { kind: 'templates', itemId: screen.itemId } });
      if (kind !== 'click' || withNow.detail === null) return ok(withNow);
      const target = intent.index === null ? undefined : withNow.detail.targets[intent.index];
      return target === undefined ? ok(withNow) : startTurn(withNow, screen.itemId, screen.templateId, target.targetRef);
    }

    case 'busy':
      if (kind === 'double_click' && screen.stage !== 'load' && screen.stage !== 'confirm_check') {
        // Leaving a pending request discards its answer: the sequence number no longer matches.
        return navigate({ ...withNow, seq: withNow.seq + 1 }, screen.back, screen.itemId);
      }
      return ok(withNow);

    case 'preview': {
      const proposal = withNow.proposal;
      if (proposal === null) return goInbox(withNow);
      const last = previewPageCount(withNow) - 1;
      if (kind === 'double_click') {
        // Rejecting a draft sends nothing. The draft is withdrawn and the card comes back.
        const next = navigate({ ...withNow, proposal: null }, 'detail', proposal.workItemId);
        return { state: next.state, effects: [{ type: 'cancel_proposal', proposalId: proposal.id }, ...next.effects] };
      }
      if (kind === 'scroll_up') return ok({ ...withNow, screen: { kind: 'preview', page: Math.max(screen.page - 1, 0) } });
      if (kind === 'scroll_down' || kind === 'click') {
        // A click moves forward and stops on the last page. It never confirms.
        return ok({ ...withNow, screen: { kind: 'preview', page: Math.min(screen.page + 1, last) } });
      }
      if (kind === 'long_press') {
        if (screen.page !== last) return ok(withNow);
        if (!confirmable(withNow) || proposal.nonce === null) return ok(withNow);
        // The press has no container to check, so it must also come well after the view was drawn.
        if (intent.at - intent.viewShownAt < CONFIRM_SETTLE_MS) return ok(withNow);
        const seq = withNow.seq + 1;
        return ok({ ...withNow, seq, screen: { kind: 'confirming', seq } }, [
          {
            type: 'confirm',
            seq,
            proposalId: proposal.id,
            body: { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce },
          },
        ]);
      }
      return ok(withNow);
    }

    case 'confirming':
      return ok(withNow);

    case 'receipt':
      return kind === 'click' || kind === 'double_click' ? goInbox({ ...withNow, proposal: null }) : ok(withNow);

    case 'notice':
      return kind === 'click' || kind === 'double_click' ? navigate(withNow, screen.next, screen.itemId) : ok(withNow);

    case 'due_choice':
      if (kind === 'double_click') return goDetail(withNow, screen.itemId);
      if (kind === 'click') return resendWithoutDue(withNow, screen.itemId, screen.request);
      return ok(withNow);
  }
}

// ---------------------------------------------------------------------------
// Everything else
// ---------------------------------------------------------------------------

const AI_FAILED_TEXT = 'The AI draft did not work. Pick a reply from the list.';

/** What to tell the person when the AI draft failed. The reply list follows, so a template is one click away. */
function aiFailureText(code: ApiFailureCode): string {
  switch (code) {
    case 'RATE_LIMITED':
      return 'The daily AI limit is used up. Pick a reply from the list.';
    case 'NETWORK':
    case 'TIMEOUT':
      return 'The AI draft took too long. Pick a reply from the list.';
    default:
      return AI_FAILED_TEXT;
  }
}

function onTurnDone(state: AppState, seq: number, result: ApiResult<unknown>): Reduced {
  const screen = state.screen;
  if (screen.kind !== 'busy' || screen.seq !== seq || (screen.stage !== 'draft' && screen.stage !== 'ai_draft')) return ok(state);
  if (isUnauthorized(result)) return toPairing(state);
  if (!result.ok) {
    if (screen.stage === 'ai_draft') {
      // Anything that is about the item or the consent keeps its own message and leaves the card.
      if (result.code === 'NOT_FOUND' || result.code === 'CONSENT_REQUIRED') return notice(state, errorText(result.code), 'detail', screen.itemId);
      return notice(state, aiFailureText(result.code), 'templates', screen.itemId);
    }
    return notice(state, errorText(result.code), 'detail', screen.itemId);
  }
  if (result.notModified) return ok(state);
  const data = result.data as TurnData;
  return fromTurnResponse(state, data, screen.itemId, state.lastTurn ?? null);
}

interface TurnData {
  status: string;
  proposal?: ProposalDto;
  question?: string;
  /** DUE: the question is about the due date, and "no due date" is an answer the person can give. */
  field?: string;
  reason?: string;
}

/** What the server accepts as the text of a typed turn. A longer transcript is cut, never refused. */
const MAX_RETRY_TEXT = 500;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function fromTurnResponse(state: AppState, data: TurnData, itemId: string | null, request: TurnRequest | null): Reduced {
  if (data.status === 'PROPOSAL' && data.proposal !== undefined) {
    return ok({ ...state, proposal: data.proposal, screen: { kind: 'preview', page: 0 } });
  }
  if (data.status === 'DRAFT_FAILED') {
    // Nothing was proposed. The templates are the way on.
    const text = data.reason === 'NOT_CONFIGURED' ? 'AI drafting is not available. Pick a reply from the list.' : AI_FAILED_TEXT;
    return notice(state, text, 'templates', itemId);
  }
  const question = clipToLines(data.question ?? 'More detail is needed.', 5).text;
  if (data.field === 'DUE' && request !== null && request.noDueDate !== true && itemId !== null) {
    return ok({ ...state, lastTurn: null, screen: { kind: 'due_choice', text: question, itemId, request } });
  }
  return notice(state, question, 'detail', itemId);
}

function onAudioDone(state: AppState, seq: number, result: Extract<Action, { type: 'audio_done' }>['result']): Reduced {
  const screen = state.screen;
  if (screen.kind !== 'busy' || screen.seq !== seq || screen.stage !== 'voice') return ok(state);
  if (!result.ok) {
    if (result.status === 401) return toPairing(state);
    if (result.code === 'TOO_SHORT') return notice(state, 'Too short. Hold longer while you speak.', 'detail', screen.itemId);
    if (result.code === 'SERVICE_UNAVAILABLE' || result.code === 'NOT_IMPLEMENTED') {
      return notice(state, 'Voice is not available. Pick a reply from the list.', 'templates', screen.itemId);
    }
    if (result.code === 'PROVIDER_UNAVAILABLE') {
      return notice(state, 'Voice is unavailable right now. Pick a reply from the list.', 'templates', screen.itemId);
    }
    return notice(state, errorText(result.code), 'detail', screen.itemId);
  }
  if (result.notModified) return ok(state);
  const data = result.data as { transcript?: string | null; result?: TurnData };
  if (data.result === undefined) return notice(state, errorText('BAD_RESPONSE'), 'detail', screen.itemId);
  // A voice turn is answered again as typed text: the server gave the transcript back, the audio is gone.
  const text = typeof data.transcript === 'string' ? Array.from(data.transcript.replace(CONTROL_CHARS, ' ').trim()).slice(0, MAX_RETRY_TEXT).join('') : '';
  const request: TurnRequest | null = text === '' || screen.itemId === null ? null : { kind: 'TEXT', itemId: screen.itemId, text };
  return fromTurnResponse(state, data.result, screen.itemId, request);
}

function onConfirmDone(state: AppState, seq: number, result: ApiResult<unknown>): Reduced {
  const screen = state.screen;
  if (screen.kind !== 'confirming' || screen.seq !== seq) return ok(state);
  const itemId = state.proposal?.workItemId ?? null;
  if (isUnauthorized(result)) return toPairing(state);
  if (result.ok && !result.notModified) {
    const data = result.data as { receiptId: string };
    return enterReceipt(state, data.receiptId);
  }
  if (!result.ok && result.status === 0) {
    // The request may have reached the server. Ask what happened instead of guessing.
    const next = state.seq + 1;
    return ok(
      { ...state, seq: next, screen: { kind: 'busy', seq: next, stage: 'confirm_check', label: 'Checking...', back: 'detail', itemId } },
      state.proposal === null ? [] : [{ type: 'fetch', target: { kind: 'proposal', id: state.proposal.id, version: null } }],
    );
  }
  const code = result.ok ? 'BAD_RESPONSE' : result.code;
  const message = code === 'RATE_LIMITED'
    ? 'Demo limit reached. No actions started. Return after 00:00 UTC or choose a reply without a task.'
    : errorText(code);
  return notice({ ...state, proposal: null }, message, 'detail', itemId);
}

export function reduce(state: AppState, action: Action): Reduced {
  switch (action.type) {
    case 'boot': {
      const base: AppState = { ...state, now: action.at, paired: action.paired, resumeItemId: action.resumeItemId };
      if (!action.paired) {
        return ok({ ...base, screen: { kind: 'pairing', phase: 'creating', code: null, sessionId: null, expiresAtMs: null, pollMs: 2000 } }, [
          { type: 'create_pairing' },
        ]);
      }
      return ok(
        { ...base, screen: { kind: 'busy', seq: base.seq, stage: 'load', label: 'Loading...', back: 'root', itemId: null } },
        [{ type: 'fetch', target: { kind: 'inbox', version: null } }],
      );
    }

    case 'input':
      return onInput(state, action.intent);

    case 'fetched':
      return onFetched(state, action.target, action.result, action.at);

    case 'pairing_created': {
      if (state.screen.kind !== 'pairing') return ok(state);
      if (!action.result.ok) return ok({ ...state, now: action.at, screen: { ...state.screen, phase: 'failed' } });
      const { sessionId, code, expiresAtMs, pollMs } = action.result;
      return ok({ ...state, now: action.at, screen: { kind: 'pairing', phase: 'waiting', code, sessionId, expiresAtMs, pollMs } });
    }

    case 'paired': {
      if (state.screen.kind !== 'pairing') return ok(state);
      return ok(
        {
          ...state,
          paired: true,
          now: action.at,
          screen: { kind: 'busy', seq: state.seq, stage: 'load', label: 'Loading...', back: 'root', itemId: null },
        },
        [{ type: 'fetch', target: { kind: 'inbox', version: null } }],
      );
    }

    case 'pairing_ended': {
      if (state.screen.kind !== 'pairing' || state.screen.phase !== 'waiting') return ok(state);
      return ok({ ...state, screen: { ...state.screen, phase: action.reason === 'expired' ? 'expired' : 'failed' } });
    }

    case 'tick': {
      let next: AppState = { ...state, now: action.at };
      if (next.screen.kind === 'pairing' && next.screen.phase === 'waiting' && next.screen.expiresAtMs !== null && action.at >= next.screen.expiresAtMs) {
        next = { ...next, screen: { ...next.screen, phase: 'expired' } };
      }
      if (next.recording !== null) {
        const elapsedMs = Math.max(0, action.at - next.recording.startedAt);
        next = { ...next, recording: { ...next.recording, elapsedMs } };
        if (limitReached(elapsedMs, 0) !== 'none') return finishRecording(next);
      }
      return ok(next);
    }

    case 'turn_done':
      return onTurnDone(state, action.seq, action.result);

    case 'audio_done':
      return onAudioDone(state, action.seq, action.result);

    case 'confirm_done':
      return onConfirmDone(state, action.seq, action.result);

    case 'recording_limit':
      return finishRecording(state);

    case 'mic_failed': {
      if (state.recording === null) return ok(state);
      return notice(state, 'The microphone is not available. Pick a reply from the list.', 'templates', state.recording.itemId);
    }

    case 'foreground_exit':
      return state.recording === null ? ok(state) : ok({ ...state, recording: null }, [{ type: 'cancel_recording' }]);
  }
}

/**
 * Applies an action, then bumps the view revision when the view that gestures act on has changed and
 * closes the microphone when the screen no longer is the detail card of the recorded item.
 */
export function step(state: AppState, action: Action): StepResult {
  const reduced = reduce(state, action);
  let next = reduced.state;
  const effects = [...reduced.effects];

  if (next.recording !== null) {
    const { screen } = next;
    const onItem = screen.kind === 'detail' && screen.itemId === next.recording.itemId;
    if (!onItem) next = { ...next, recording: null };
  }
  // A recording that ended without being sent or cancelled explicitly must still close the microphone.
  if (state.recording !== null && next.recording === null && !effects.some((e) => e.type === 'cancel_recording' || e.type === 'finish_recording')) {
    effects.push({ type: 'cancel_recording' });
  }

  const semantic = semanticKey(next);
  const rev = semantic === state.semantic ? state.rev : state.rev + 1;
  return { state: { ...next, rev, semantic }, effects };
}
