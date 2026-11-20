// Paged content of the detail card and the preview. Pure.
//
// The preview carries everything that will be written: the reply target, the exact reply text with its
// attribution, the task title and the due date with its zone (or an explicit no-due line). Each section
// is paginated by UTF-8 byte size and estimated lines, so nothing required is cut off.

import type { ItemDetailResponse, ProposalDto } from '../../../contracts/api.types.ts';
import { cardDueLine, itemDueLine, previewDueLine } from './format.ts';
import { clipToLines, displayPage, fitLine, paginateText, toLine } from './text.ts';

export interface Page {
  /** Short section name shown in the header, for example `Telegram`. */
  title: string;
  /** Text of the body container. */
  body: string;
}

function sectionPages(title: string, text: string): Page[] {
  return paginateText(text).map((page) => ({ title, body: displayPage(page) }));
}

/** For a draft written by the model: a first page saying so, with the claims it rests on and any assumptions. */
function aiNote(proposal: ProposalDto): Page[] {
  if (proposal.draft?.source !== 'AI') return [];
  const lines = ['Written by AI. Read every line before you confirm.'];
  for (const claim of proposal.draft.claims) {
    lines.push(`■ ${toLine(claim.text)}\n   ${claim.assumption ? 'assumption, no source' : 'from the request'}`);
  }
  return sectionPages('AI draft', lines.join('\n'));
}

/** Pages of the preview, Telegram first and Notion last, so the due line sits on the last page. */
export function previewPages(proposal: ProposalDto): Page[] {
  const telegram: Page[] = [];
  const notion: Page[] = [];
  const other: Page[] = [];
  for (const step of proposal.steps) {
    if (step.type === 'telegram.reply') {
      const target = proposal.targets.find((t) => t.targetRef === step.targetRef);
      const to = target === undefined ? 'unknown target' : toLine(target.label);
      telegram.push(...sectionPages('Telegram', `To: ${to}\n\n${step.text}`));
    } else if (step.type === 'notion.create_task') {
      const lines = [`Task: ${step.title}`, previewDueLine(proposal, step)];
      if (step.project !== null) lines.push(`Project: ${step.project}`);
      notion.push(...sectionPages('Notion', lines.join('\n')));
    } else {
      const unknown = step as { type: string };
      other.push(...sectionPages('Step', `Unsupported step: ${unknown.type}`));
    }
  }
  const pages = [...aiNote(proposal), ...telegram, ...notion, ...other];
  return pages.length === 0 ? [{ title: 'Draft', body: 'The draft is empty.' }] : pages;
}

/**
 * True when every write in the draft is one the client knows and shows, and the draft is waiting for a
 * confirmation. Anything else is shown but never confirmed from the glasses.
 */
export function confirmableProposal(proposal: ProposalDto): boolean {
  if (proposal.state !== 'AWAITING_CONFIRMATION' || proposal.nonce === null) return false;
  if (proposal.steps.length === 0) return false;
  return proposal.steps.every((step) => {
    if (step.type === 'notion.create_task') return true;
    if (step.type === 'telegram.reply') return proposal.targets.some((t) => t.targetRef === step.targetRef);
    return false;
  });
}

/** Pages of the detail card: the card itself, then related Notion tasks and evidence. */
export function detailPages(detail: ItemDetailResponse, draftWaiting: boolean): Page[] {
  const { item } = detail;
  const summary = clipToLines(item.summary, 2);
  const card = [summary.text, cardDueLine(item), `From: ${fitLine(item.sourceLabel, 440)}`];
  if (draftWaiting) card.push('● Draft waiting');
  const pages: Page[] = [{ title: 'Request', body: card.join('\n') }];

  if (summary.clipped) pages.push(...sectionPages('Full request', toLine(item.summary)));

  if (detail.notionContextStatus === 'OK') {
    if (detail.notionTasks.length === 0) {
      pages.push({ title: 'Related tasks', body: 'No related open tasks.' });
    } else {
      const lines = detail.notionTasks.map((task) => {
        const due = task.dueAt === null ? '' : `, ${itemDueLine(task.dueAt, item.timezone).replace('Due: ', 'due ')}`;
        return `■ ${toLine(task.title)}\n   ${toLine(task.status)}${due}`;
      });
      pages.push(...sectionPages('Related tasks', lines.join('\n')));
    }
  } else {
    const text =
      detail.notionContextStatus === 'UNAVAILABLE' ? 'Notion tasks are unavailable right now.' : 'Notion is not connected.';
    pages.push({ title: 'Related tasks', body: text });
  }

  if (detail.evidence.length > 0) {
    const text = detail.evidence.map((e) => `${toLine(e.authorLabel)}: ${toLine(e.text)}`).join('\n\n');
    pages.push(...sectionPages('Evidence', text));
  }
  return pages;
}
