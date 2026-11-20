export { MAX_AUDIO_BASE64_CHARS, MAX_PCM_BYTES, MAX_WAV_BYTES, MAX_WAV_HEADER_BYTES, inspectWav } from './audio.ts';
export type { WavCheck } from './audio.ts';
export { planFromTemplate } from './plan.ts';
export type { TemplatePlanContext } from './plan.ts';
export { describeDue } from './preview.ts';
export { getReplyTemplate, listReplyTemplates, renderTemplate } from './templates.ts';
export type { ReplyTemplate } from './templates.ts';

/** Most Notion tasks shown with an item. */
export const NOTION_CONTEXT_LIMIT = 30;
/** Longest free-text intent a turn accepts, in code points. */
export const MAX_TEXT_INTENT = 500;
