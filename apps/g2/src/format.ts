// Date and status wording shown on the glasses. Pure. English only, ASCII plus the Latin-1 middle dot.

import type { InboxItemDto, ProposalDto, StepReceiptDto } from '../../../contracts/api.types.ts';
import type { ProposalStep } from '../../../contracts/agsemo.types.ts';

export interface InstantOptions {
  year: boolean;
  zoneName: boolean;
}

/**
 * Absolute date and time in the given IANA zone with its UTC offset, for example
 * `Nov 27, 16:00 UTC+01:00`. An unknown zone falls back to UTC and says so.
 */
export function formatInstant(iso: string, timeZone: string, options: InstantOptions): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown time';
  const render = (zone: string): string | null => {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'longOffset',
      }).formatToParts(date);
      const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
      const offset = get('timeZoneName').replace('GMT', 'UTC');
      const utcOffset = offset === 'UTC' ? 'UTC+00:00' : offset;
      const day = options.year ? `${get('month')} ${get('day')}, ${get('year')}` : `${get('month')} ${get('day')}`;
      const named = options.zoneName ? ` (${zone})` : '';
      return `${day}, ${get('hour')}:${get('minute')} ${utcOffset}${named}`;
    } catch {
      return null;
    }
  };
  return render(timeZone) ?? render('UTC') ?? 'unknown time';
}

/** The due line of a work item card. */
export function itemDueLine(dueAt: string | null, timezone: string): string {
  if (dueAt === null) return 'No due date';
  return `Due: ${formatInstant(dueAt, timezone, { year: false, zoneName: false })}`;
}

/**
 * The due line of the card. The server builds it, with the absolute date and zone or the reason there is
 * none, so it is used verbatim. Without it the client states the due date from the instant itself.
 */
export function cardDueLine(item: InboxItemDto): string {
  if (typeof item.dueLabel === 'string' && item.dueLabel !== '') return item.dueLabel;
  if (item.dueStatus === 'NEEDS_CLARIFICATION') return 'Due: needs clarification';
  return itemDueLine(item.dueAt, item.timezone);
}

export const NO_DUE_LINE = 'No due date will be set';

/**
 * The due line of a preview. The server builds it, so it is used verbatim when present. Without it the
 * client states the due date from the step itself, or says that none will be set.
 */
export function previewDueLine(proposal: ProposalDto, task: Extract<ProposalStep, { type: 'notion.create_task' }>): string {
  if (typeof proposal.dueLabel === 'string' && proposal.dueLabel !== '') return proposal.dueLabel;
  if (task.due === null) return NO_DUE_LINE;
  return `Due: ${formatInstant(task.due.at, task.due.timezone, { year: true, zoneName: true })}`;
}

const STEP_NAME: Record<StepReceiptDto['type'], string> = {
  'notion.create_task': 'Notion',
  'telegram.reply': 'Telegram',
};

const STEP_DONE: Record<StepReceiptDto['type'], string> = {
  'notion.create_task': 'created',
  'telegram.reply': 'sent',
};

const REF_LABEL: Record<StepReceiptDto['type'], string> = {
  'notion.create_task': 'page',
  'telegram.reply': 'msg',
};

/**
 * A short, display-safe form of the provider reference: the Notion page ID without dashes cut to 8
 * characters, the Telegram message ID as is (up to 12). Anything else than ASCII letters, digits, `_`
 * and `-` makes it unshown, so the line never carries text from a provider.
 */
export function shortProviderRef(type: StepReceiptDto['type'], ref: string | null | undefined): string | null {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(ref)) return null;
  const compact = ref.replace(/-/g, '');
  if (compact === '') return null;
  return type === 'notion.create_task' ? compact.slice(0, 8) : compact.slice(0, 12);
}

/**
 * One receipt line per write, for example `Notion: created · page 1a2b3c4d`, `Telegram: sent · msg 512`
 * or `Telegram: failed`. The provider reference is shown for a write that went through.
 */
export function receiptStepLine(step: Pick<StepReceiptDto, 'type' | 'status'> & { providerRef?: string | null }): string {
  const name = STEP_NAME[step.type];
  switch (step.status) {
    case 'SUCCEEDED': {
      const ref = shortProviderRef(step.type, step.providerRef);
      return ref === null ? `${name}: ${STEP_DONE[step.type]}` : `${name}: ${STEP_DONE[step.type]} · ${REF_LABEL[step.type]} ${ref}`;
    }
    case 'FAILED':
      return `${name}: failed`;
    case 'UNKNOWN':
      return `${name} result unknown. Do not retry yet.`;
    case 'SENDING':
      return `${name}: sending`;
    case 'SKIPPED':
      return `${name}: skipped`;
    case 'PENDING':
    default:
      return `${name}: waiting`;
  }
}

/** Headline of a receipt. Only the symbols of the design set are used. */
export function receiptHeadline(outcome: string): string {
  switch (outcome) {
    case 'SUCCEEDED':
      return '● Done';
    case 'PARTIAL':
      return '■ Partly done';
    case 'FAILED':
      return '■ Failed';
    case 'UNKNOWN':
      return '■ Result unknown';
    default:
      return '○ Working';
  }
}

/** Plain wording for the error codes the client can show. */
export function errorText(code: string): string {
  switch (code) {
    case 'NETWORK':
    case 'TIMEOUT':
      return 'No connection to the server.';
    case 'PROPOSAL_EXPIRED':
      return 'The draft expired. Pick a reply again.';
    case 'PROPOSAL_STALE':
      return 'The draft changed. Review it again.';
    case 'PROPOSAL_NOT_CONFIRMABLE':
      return 'The draft cannot be confirmed any more.';
    case 'PROPOSAL_INVALIDATED':
      return 'The draft was withdrawn.';
    case 'CONSENT_REQUIRED':
      return 'Consent is needed. Send /start to the bot.';
    case 'TARGET_UNKNOWN':
      return 'That reply target is not available.';
    case 'RATE_LIMITED':
      return 'Too many requests. Wait a moment.';
    case 'NOT_FOUND':
      return 'That item is no longer available.';
    case 'PAYLOAD_TOO_LARGE':
      return 'The recording was too long.';
    case 'FORBIDDEN':
      return 'This device may not do that.';
    default:
      return `Server error (${code.slice(0, 24)}).`;
  }
}
