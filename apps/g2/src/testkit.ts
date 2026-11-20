// Synthetic data and helpers shared by the tests. Not part of the app bundle.

import type {
  InboxItemDto,
  InboxResponse,
  ItemDetailResponse,
  ProposalDto,
  ReceiptDto,
} from '../../../contracts/api.types.ts';
import { initialState, step } from './machine.ts';
import type { Action, AppState, Effect, Screen } from './machine.ts';
import type { IntentKind } from './input.ts';
import type { ApiResult } from './api.ts';

export function inboxItem(overrides: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    id: 'item_1',
    summary: 'Please send the Orion demo by 16:00 today.',
    sourceLabel: 'Demo Group',
    dueAt: '2026-11-27T15:00:00.000Z',
    timezone: 'Europe/Berlin',
    receivedAt: '2026-11-27T09:00:00.000Z',
    status: 'OPEN',
    activeProposalId: null,
    ...overrides,
  };
}

export function inbox(items: InboxItemDto[] = [inboxItem()], version = 'v1'): InboxResponse {
  return { version, items };
}

export function detail(overrides: Partial<ItemDetailResponse> = {}): ItemDetailResponse {
  return {
    version: 'd1',
    item: inboxItem(),
    evidence: [{ ref: 'e1', authorLabel: 'Demo Owner', text: 'Please send the Orion demo by 16:00 today.', at: '2026-11-27T09:00:00.000Z' }],
    notionContextStatus: 'OK',
    notionTasks: [{ id: 't1', title: 'Prepare Orion demo', status: 'In progress', dueAt: '2026-11-27T14:00:00.000Z', url: null }],
    targets: [{ targetRef: 'tgt_1', label: 'Demo Group' }],
    templates: [
      { id: 'ack_and_task', label: 'Got it, add a task', replyText: 'Got it. I will take care of this.', taskTitle: 'Follow up: demo' },
      { id: 'received', label: 'Received', replyText: 'Received, thank you.', taskTitle: null },
    ],
    ...overrides,
  };
}

export function proposal(overrides: Partial<ProposalDto> = {}): ProposalDto {
  return {
    id: 'prop_1',
    workItemId: 'item_1',
    revision: 1,
    state: 'AWAITING_CONFIRMATION',
    canonicalHash: 'a'.repeat(64),
    nonce: 'nonce_1',
    createdAt: '2026-11-27T09:01:00.000Z',
    expiresAt: '2026-11-27T09:03:00.000Z',
    steps: [
      {
        stepId: 's1',
        type: 'notion.create_task',
        title: 'Follow up: Please send the Orion demo by 16:00 today.',
        due: { at: '2026-11-27T15:00:00.000Z', timezone: 'Europe/Berlin' },
        project: null,
        sourceUrl: null,
        requestId: 'req_1',
      },
      {
        stepId: 's2',
        type: 'telegram.reply',
        targetRef: 'tgt_1',
        text: 'Got it. I will take care of this.\n\nSent by agsemo, approved by Demo Owner',
        attribution: 'Sent by agsemo, approved by Demo Owner',
      },
    ],
    dueLabel: 'Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)',
    targets: [{ targetRef: 'tgt_1', label: 'Demo Group' }],
    receiptId: null,
    version: '1.AWAITING_CONFIRMATION',
    ...overrides,
  };
}

export function receipt(outcome: ReceiptDto['outcome'], steps: Array<[ReceiptDto['steps'][number]['type'], ReceiptDto['steps'][number]['status']]>): ReceiptDto {
  return {
    id: 'prop_1',
    proposalId: 'prop_1',
    outcome,
    steps: steps.map(([type, status], i) => ({
      stepId: `s${i + 1}`,
      type,
      status,
      providerRef: null,
      errorCode: null,
      finishedAt: null,
    })),
    version: `${outcome}.${steps.map(([, s]) => s).join('')}`,
  };
}

export function okResult<T>(data: T): ApiResult<T> {
  return { ok: true, notModified: false, status: 200, data };
}

export const NOT_MODIFIED: ApiResult<never> = { ok: true, notModified: true, status: 304 };

export function failed(code: string, status = 500): ApiResult<never> {
  return { ok: false, status, code, message: '' };
}

/** Drives the state machine and records every effect, so a test reads like a user session. */
export class Driver {
  state: AppState = initialState();
  effects: Effect[] = [];
  clock = 1_000;
  /** When the current view reached the glasses, as the renderer would report it. */
  shownAt = 1_000;

  dispatch(action: Action): Effect[] {
    const result = step(this.state, action);
    if (result.state.rev !== this.state.rev) this.shownAt = this.clock;
    this.state = result.state;
    this.effects.push(...result.effects);
    return result.effects;
  }

  /** A gesture on the view that is currently on screen. */
  input(kind: IntentKind, index: number | null = null, at?: number): Effect[] {
    this.clock = at ?? this.clock + 1_000;
    return this.dispatch({
      type: 'input',
      intent: { kind, index, viewRevision: this.state.rev, viewShownAt: this.shownAt, at: this.clock },
    });
  }

  fetched(target: Extract<Action, { type: 'fetched' }>['target'], result: ApiResult<unknown>): Effect[] {
    return this.dispatch({ type: 'fetched', target, result, at: (this.clock += 10) });
  }

  /** The current screen. A call, so that assertions on earlier values do not narrow it. */
  screen(): Screen {
    return this.state.screen;
  }

  recording(): AppState['recording'] {
    return this.state.recording;
  }

  confirmEffects(): Effect[] {
    return this.effects.filter((e) => e.type === 'confirm');
  }

  /** Walks boot, inbox, item, templates and the draft turn up to the first preview page. */
  toPreview(options: { proposal?: ProposalDto; detail?: ItemDetailResponse } = {}): void {
    const p = options.proposal ?? proposal();
    this.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: this.clock });
    this.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
    this.input('click'); // root -> inbox
    this.input('click', 0); // open the first row
    this.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(options.detail ?? detail()));
    this.input('click'); // detail -> templates
    this.input('click', 0); // first template
    const turn = this.effects.filter((e) => e.type === 'turn').at(-1);
    if (turn === undefined || turn.type !== 'turn') throw new Error('no turn effect');
    this.dispatch({ type: 'turn_done', seq: turn.seq, result: okResult({ status: 'PROPOSAL', proposal: p }) });
  }
}

/** A field of the current screen, read without narrowing the type. */
export function prop(driver: Driver, key: string): unknown {
  return (driver.state.screen as unknown as Record<string, unknown>)[key];
}
