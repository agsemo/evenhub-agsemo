// Screen model to display model. Pure: no bridge, no SDK classes. The renderer turns a ViewSpec into
// containers and decides between a text update and a rebuild.
//
// Only these symbols are used for status and controls: ● ○ ■ □ ▶ ◀ ━. The check mark is never used.

import type { AppState } from './machine.ts';
import { AI_DRAFT_LABEL, MAX_LIST_ROWS, confirmable, detailPageCount, draftWaiting, inboxRows, previewPageCount, replyRows } from './machine.ts';
import { receiptHeadline, receiptStepLine } from './format.ts';
import { detailPages, previewPages } from './pages.ts';
import { recIndicator } from './recording.ts';
import { fitLine, listItem } from './text.ts';

export interface TextBoxSpec {
  id: number;
  /** Logical name; the renderer adds a serial so every rebuilt page has fresh container names. */
  name: 'hdr' | 'body' | 'ftr';
  x: number;
  y: number;
  w: number;
  h: number;
  content: string;
  capture: boolean;
}

export interface ListSpec {
  id: number;
  name: 'list';
  x: number;
  y: number;
  w: number;
  h: number;
  items: string[];
}

export interface ViewSpec {
  texts: TextBoxSpec[];
  list: ListSpec | null;
  /** Logical name of the container that captures input. */
  capture: { name: 'body' | 'list'; kind: 'text' | 'list'; itemCount: number };
}

export const IDS = { hdr: 1, main: 2, ftr: 3 } as const;
const HEADER = { x: 0, y: 0, w: 576, h: 36 };
const MAIN = { x: 0, y: 40, w: 576, h: 208 };
const FOOTER = { x: 0, y: 252, w: 576, h: 36 };

const SEP = ' ━ ';

function textView(header: string, body: string, footer: string): ViewSpec {
  return {
    texts: [
      { id: IDS.hdr, name: 'hdr', ...HEADER, content: fitLine(header), capture: false },
      { id: IDS.main, name: 'body', ...MAIN, content: body, capture: true },
      { id: IDS.ftr, name: 'ftr', ...FOOTER, content: fitLine(footer), capture: false },
    ],
    list: null,
    capture: { name: 'body', kind: 'text', itemCount: 0 },
  };
}

function listView(header: string, items: string[], footer: string): ViewSpec {
  return {
    texts: [
      { id: IDS.hdr, name: 'hdr', ...HEADER, content: fitLine(header), capture: false },
      { id: IDS.ftr, name: 'ftr', ...FOOTER, content: fitLine(footer), capture: false },
    ],
    list: { id: IDS.main, name: 'list', ...MAIN, items },
    capture: { name: 'list', kind: 'list', itemCount: items.length },
  };
}

function title(state: AppState, name: string): string {
  return `agsemo${SEP}${name}${state.online ? '' : ' ○ offline'}`;
}

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function buildView(state: AppState): ViewSpec {
  const { screen } = state;
  switch (screen.kind) {
    case 'boot':
      return textView('agsemo', 'Starting...', '');

    case 'pairing': {
      if (screen.phase === 'waiting' && screen.code !== null) {
        const left = screen.expiresAtMs === null ? '' : `\nThe code expires in ${countdown(screen.expiresAtMs - state.now)}.`;
        return textView(
          title(state, 'pair'),
          `Send this to the agsemo bot in a private chat:\n\n/pair ${screen.code}${left}`,
          'Double click: exit',
        );
      }
      if (screen.phase === 'expired') {
        return textView(title(state, 'pair'), 'The code expired.', 'Click: new code');
      }
      if (screen.phase === 'failed') {
        return textView(title(state, 'pair'), 'Could not get a pairing code. Check the connection.', 'Click: try again');
      }
      return textView(title(state, 'pair'), 'Getting a pairing code...', 'Double click: exit');
    }

    case 'root': {
      const items = state.inbox?.items ?? [];
      const drafts = items.filter((item) => item.activeProposalId !== null).length;
      const lines: string[] = [];
      if (state.inbox === null) {
        lines.push(state.online ? '● Paired' : '○ Server not reachable');
      } else {
        lines.push('● Paired');
        lines.push(items.length === 0 ? 'Inbox is empty.' : `${items.length} open ${items.length === 1 ? 'item' : 'items'}`);
        if (drafts > 0) lines.push(`${drafts} ${drafts === 1 ? 'draft' : 'drafts'} in progress`);
      }
      return textView(title(state, 'ready'), lines.join('\n'), 'Click: inbox ━ Double click: exit');
    }

    case 'inbox': {
      const rows = inboxRows(state);
      if (rows.length === 0) {
        const body = state.inbox === null ? (state.online ? 'Loading...' : 'Server not reachable.') : 'Inbox is empty.\nHandoffs from Telegram show up here.';
        return textView(title(state, 'inbox'), body, 'Click: refresh ━ Double click: back');
      }
      const items = rows.map((row) => listItem(`${row.activeProposalId === null ? '○' : '●'} ${row.summary}`));
      const total = state.inbox?.items.length ?? rows.length;
      const label = total > rows.length ? `inbox ${rows.length} (${total - rows.length} more)` : `inbox ${rows.length}`;
      return listView(title(state, label), items, 'Click: open ━ Double click: back');
    }

    case 'detail': {
      if (state.detail === null) return textView(title(state, 'item'), 'Loading...', '');
      const pages = detailPages(state.detail, draftWaiting(state));
      const index = Math.min(screen.page, pages.length - 1);
      const page = pages[index]!;
      const footer =
        state.recording !== null
          ? `${recIndicator(state.recording.elapsedMs)}${SEP}Release to send`
          : draftWaiting(state)
            ? 'Click: review draft ━ Hold: speak'
            : pages.length > 1
              ? 'Swipe: more ━ Click: reply ━ Hold: speak'
              : 'Click: reply ━ Hold: speak';
      return textView(title(state, `${page.title} ${index + 1}/${detailPageCount(state)}`), page.body, footer);
    }

    case 'templates': {
      const rows = replyRows(state.detail);
      return listView(title(state, 'reply'), rows.map((row) => listItem(row.kind === 'ai' ? AI_DRAFT_LABEL : row.template.label)), 'Click: preview ━ Double click: back');
    }

    case 'targets': {
      const targets = state.detail?.targets ?? [];
      return listView(title(state, 'send to'), targets.slice(0, MAX_LIST_ROWS).map((t) => listItem(t.label)), 'Click: preview ━ Double click: back');
    }

    case 'busy': {
      const cancellable = screen.stage !== 'load' && screen.stage !== 'confirm_check';
      return textView(title(state, 'working'), screen.label, cancellable ? 'Double click: cancel' : '');
    }

    case 'preview': {
      const proposal = state.proposal;
      if (proposal === null) return textView(title(state, 'review'), 'No draft.', 'Double click: back');
      const pages = previewPages(proposal);
      const index = Math.min(screen.page, pages.length - 1);
      const page = pages[index]!;
      const last = index === pages.length - 1;
      const footer = !confirmable(state)
        ? 'This draft cannot be confirmed.'
        : last
          ? 'Hold to confirm ━ Double click: reject'
          : 'Swipe: pages ━ Double click: reject';
      return textView(`Review ${index + 1}/${previewPageCount(state)} · ${page.title}`, page.body, footer);
    }

    case 'confirming':
      return textView(title(state, 'confirm'), 'Confirming...', '');

    case 'receipt': {
      const receipt = state.receipt;
      if (receipt === null) return textView(title(state, 'receipt'), '○ Working\nWaiting for the server...', 'Click: inbox');
      const lines = [receiptHeadline(receipt.outcome), ...receipt.steps.map((step) => receiptStepLine(step))];
      return textView(title(state, 'receipt'), lines.join('\n'), 'Click: inbox');
    }

    case 'notice':
      return textView(title(state, 'note'), screen.text, 'Click: continue');

    case 'due_choice':
      return textView(title(state, 'due date'), screen.text, 'Click: no due date ━ Double click: back');
  }
}
