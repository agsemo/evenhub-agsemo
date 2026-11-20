import type { CandidatePlan } from '../../../../contracts/agsemo.types.ts';
import { notImplemented } from '../../core/errors.ts';

export interface ReplyTemplate {
  id: string;
  label: string;
  replyText: string;
  taskTitle: string | null;
}

/** Fixed, safe replies the user can pick without any AI involvement. */
export function listReplyTemplates(): ReplyTemplate[] {
  throw notImplemented('work pack templates');
}

/** Maps a template and a server-issued targetRef to an untrusted CandidatePlan. */
export function planFromTemplate(_template: ReplyTemplate, _targetRef: string): CandidatePlan {
  throw notImplemented('work pack mapping');
}
