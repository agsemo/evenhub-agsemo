import type { CandidatePlan, CandidateStep } from '../../../../contracts/agsemo.types.ts';
import type { ReplyTemplate } from './templates.ts';

export interface TemplatePlanContext {
  /**
   * Local due date or date-time of the item in the owner's time zone, or null. The task only gets a
   * due date when the item carries an explicit one. Nothing is guessed from the text.
   */
  due: string | null;
  /** Evidence refs the plan relies on. They must exist on the item. */
  evidenceRefs: string[];
}

/**
 * Maps a rendered template and a server-issued targetRef to an untrusted CandidatePlan: the Notion
 * task first when the template has one, then the Telegram reply.
 */
export function planFromTemplate(
  template: ReplyTemplate,
  targetRef: string,
  context: TemplatePlanContext = { due: null, evidenceRefs: [] },
): CandidatePlan {
  const steps: CandidateStep[] = [];
  if (template.taskTitle !== null) {
    steps.push({ type: 'notion.create_task', title: template.taskTitle, due: context.due });
  }
  steps.push({ type: 'telegram.reply', targetRef, text: template.replyText });
  return { steps, evidenceRefs: [...context.evidenceRefs], ambiguityFlags: [], needsClarification: false };
}
