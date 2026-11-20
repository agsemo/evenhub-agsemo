import { clipUtf16Units, singleLine } from '../../core/proposal.ts';

export interface ReplyTemplate {
  id: string;
  label: string;
  /** The reply as the user reads it. The proposal adds the attribution paragraph. */
  replyText: string;
  /** Title of the Notion task, or null for a template that only replies. `{summary}` is the item summary. */
  taskTitle: string | null;
}

const SUMMARY_TOKEN = '{summary}';
/** The Notion task title limit, counted in UTF-16 units like the outbox payload. */
const MAX_TASK_TITLE = 200;

const TEMPLATES: readonly ReplyTemplate[] = [
  {
    id: 'ack_and_task',
    label: 'Got it, add a task',
    replyText: 'Got it. I will take care of this.',
    taskTitle: `Follow up: ${SUMMARY_TOKEN}`,
  },
  {
    id: 'need_time_and_task',
    label: 'Need time, add a task',
    replyText: 'Noted. I need a little more time and will follow up here.',
    taskTitle: `Follow up: ${SUMMARY_TOKEN}`,
  },
  {
    id: 'ask_details',
    label: 'Ask for details',
    replyText: 'Thanks. Could you add a few more details so I can help?',
    taskTitle: null,
  },
  {
    id: 'received',
    label: 'Received',
    replyText: 'Received, thank you. I will get back to you.',
    taskTitle: null,
  },
];

/** Fixed, safe replies the user can pick without any AI involvement. */
export function listReplyTemplates(): ReplyTemplate[] {
  return TEMPLATES.map((template) => ({ ...template }));
}

export function getReplyTemplate(id: string): ReplyTemplate | null {
  const found = TEMPLATES.find((template) => template.id === id);
  return found === undefined ? null : { ...found };
}

/** Fills the item summary into the task title so the client sees exactly what would be created. */
export function renderTemplate(template: ReplyTemplate, summary: string): ReplyTemplate {
  if (template.taskTitle === null) return { ...template };
  const clean = singleLine(summary) || '(no text)';
  const filled = template.taskTitle.replace(SUMMARY_TOKEN, clean);
  return { ...template, taskTitle: clipUtf16Units(singleLine(filled), MAX_TASK_TITLE).trimEnd() };
}
