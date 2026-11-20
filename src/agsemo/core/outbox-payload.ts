// The exact request an outbox step sends. Proposal confirmation writes it, the worker reads it.
// Both sides use this module, so the stored JSON has one shape: the adapter request itself, with the
// destination already resolved by the server. The step type lives in outbox_steps.step_type.

import type { ActionType, ProposalStep, ResolvedTarget } from '../../../contracts/agsemo.types.ts';
import type { NotionCreateTaskRequest, TelegramReplyRequest } from './ports.ts';

export type OutboxPayload =
  | { stepType: 'notion.create_task'; request: NotionCreateTaskRequest }
  | { stepType: 'telegram.reply'; request: TelegramReplyRequest };

export class OutboxPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboxPayloadError';
  }
}

const NOTION_KEYS = ['due', 'project', 'requestId', 'sourceUrl', 'title'];
const TELEGRAM_KEYS = ['chatId', 'replyToMessageId', 'text', 'threadId'];
const CHAT_ID = /^-?[1-9][0-9]{0,19}$/;
const MESSAGE_ID = /^[1-9][0-9]{0,19}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function record(value: unknown, keys: string[], what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new OutboxPayloadError(`${what} must be an object`);
  const actual = Object.keys(value).sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new OutboxPayloadError(`${what} must have exactly the fields ${keys.join(', ')}`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new OutboxPayloadError(`${field} must be a string of ${min} to ${max} characters`);
  }
  return value;
}

function nullableString(value: unknown, field: string, max: number): string | null {
  return value === null ? null : string(value, field, 1, max);
}

function matching(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new OutboxPayloadError(`${field} has the wrong format`);
  return value;
}

function validateNotion(value: unknown): NotionCreateTaskRequest {
  const raw = record(value, NOTION_KEYS, 'notion request');
  let due: NotionCreateTaskRequest['due'] = null;
  if (raw.due !== null) {
    const parts = record(raw.due, ['at', 'timezone'], 'due');
    due = { at: matching(parts.at, 'due.at', TIMESTAMP), timezone: string(parts.timezone, 'due.timezone', 1, 64) };
  }
  return {
    title: string(raw.title, 'title', 1, 200),
    due,
    project: nullableString(raw.project, 'project', 80),
    sourceUrl: nullableString(raw.sourceUrl, 'sourceUrl', 2008),
    requestId: string(raw.requestId, 'requestId', 8, 64),
  };
}

function validateTelegram(value: unknown): TelegramReplyRequest {
  const raw = record(value, TELEGRAM_KEYS, 'telegram request');
  return {
    chatId: matching(raw.chatId, 'chatId', CHAT_ID),
    threadId: raw.threadId === null ? null : matching(raw.threadId, 'threadId', MESSAGE_ID),
    replyToMessageId: raw.replyToMessageId === null ? null : matching(raw.replyToMessageId, 'replyToMessageId', MESSAGE_ID),
    text: string(raw.text, 'text', 1, 4096),
  };
}

/** The request for one proposal step, with the Telegram destination looked up in the resolved targets. */
export function buildOutboxPayload(step: ProposalStep, targets: readonly ResolvedTarget[]): OutboxPayload {
  if (step.type === 'notion.create_task') {
    return {
      stepType: step.type,
      request: validateNotion({
        title: step.title,
        due: step.due === null ? null : { at: step.due.at, timezone: step.due.timezone },
        project: step.project,
        sourceUrl: step.sourceUrl,
        requestId: step.requestId,
      }),
    };
  }
  const target = targets.find((candidate) => candidate.targetRef === step.targetRef);
  if (target === undefined) throw new OutboxPayloadError('targetRef is not among the resolved targets');
  return {
    stepType: step.type,
    request: validateTelegram({
      chatId: target.chatId,
      threadId: target.threadId,
      replyToMessageId: target.replyToMessageId,
      text: step.text,
    }),
  };
}

/** The JSON stored in outbox_steps.payload_json. Validates before serializing. */
export function serializeOutboxPayload(payload: OutboxPayload): string {
  const request = payload.stepType === 'notion.create_task' ? validateNotion(payload.request) : validateTelegram(payload.request);
  return JSON.stringify(request);
}

/** Reads outbox_steps.payload_json back. Throws OutboxPayloadError when it is missing or malformed. */
export function parseOutboxPayload(stepType: ActionType, json: string | null): OutboxPayload {
  if (json === null) throw new OutboxPayloadError('payload was purged');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new OutboxPayloadError('payload is not JSON');
  }
  return stepType === 'notion.create_task'
    ? { stepType, request: validateNotion(value) }
    : { stepType, request: validateTelegram(value) };
}
