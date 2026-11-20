// Planner provider on OpenRouter chat completions, used as the backup when the primary provider is down.
//
//   POST {base}/v1/chat/completions
//   response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }
//   provider: { require_parameters: true, data_collection: "deny" }
//
// `require_parameters` keeps a request away from endpoints that would ignore the schema, and `data_collection:
// "deny"` keeps it away from providers that retain prompts. The answer goes through the same parsing and
// validation as any other provider's, so nothing about a backup is trusted more.
//
// Error mapping (status decides, never message text):
//   401, 402, 403                     PLANNER_AUTH
//   429                               PLANNER_RATE_LIMITED
//   timeout, 408                      PLANNER_TIMEOUT
//   network error, 5xx, redirect      PLANNER_UNAVAILABLE
//   any other 4xx                     PLANNER_REJECTED
//   finish_reason content_filter or a refusal field   PLANNER_REFUSED
//   finish_reason length, empty text  PLANNER_INVALID
//
// Redirects are never followed, so the key cannot be sent to another host. Nothing here logs a prompt, a
// source or the model's text.

import { isSafeApiBaseUrl } from '../notion/base-url.ts';
import { PLANNER_ERROR } from '../../agsemo/core/ports.ts';
import type { DraftCallResult, DraftProvider, DraftRequest } from '../../agsemo/core/ports.ts';

export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api';
export const OPENROUTER_MAX_TOKENS = 8000;
const MAX_RESPONSE_BYTES = 1_000_000;

export interface OpenRouterDraftOptions {
  apiKey: string;
  /** Exact model id as OpenRouter names it. Required: there is no sensible default. */
  model: string;
  /** Defaults to the public API. A trailing /v1 is ignored. https, or http on loopback only. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Strips trailing slashes and a trailing /v1, and refuses a place the key must not be sent to. */
export function checkedOpenRouterBase(raw: string): string {
  if (!isSafeApiBaseUrl(raw)) throw new RangeError('the OpenRouter base URL must use https, or http only for localhost, 127.0.0.1 or [::1]');
  const url = new URL(raw);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new RangeError('the OpenRouter base URL must not carry credentials, a query or a fragment');
  }
  return raw.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export function buildChatBody(input: { model: string; system: string; user: string; schema: Record<string, unknown> }): Record<string, unknown> {
  return {
    model: input.model,
    max_tokens: OPENROUTER_MAX_TOKENS,
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: input.user },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'planner_draft', strict: true, schema: input.schema } },
    provider: { require_parameters: true, data_collection: 'deny' },
  };
}

export function plannerErrorForStatus(status: number): string {
  if (status === 401 || status === 402 || status === 403) return PLANNER_ERROR.AUTH;
  if (status === 429) return PLANNER_ERROR.RATE_LIMITED;
  if (status === 408) return PLANNER_ERROR.TIMEOUT;
  if (status >= 500 || (status >= 300 && status < 400)) return PLANNER_ERROR.UNAVAILABLE;
  if (status >= 400) return PLANNER_ERROR.REJECTED;
  return PLANNER_ERROR.UNAVAILABLE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readText(response: Response): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Reads a chat completion. Exported for tests. */
export function resultFromCompletion(json: unknown, requestId: string | null, requestedModel: string): DraftCallResult {
  if (!isRecord(json)) return { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE };
  // OpenRouter can answer 200 with an error object when an upstream provider failed.
  if (isRecord(json.error)) {
    const code = json.error.code;
    return { ok: false, errorCode: typeof code === 'number' ? plannerErrorForStatus(code) : PLANNER_ERROR.UNAVAILABLE };
  }
  const choice = Array.isArray(json.choices) && isRecord(json.choices[0]) ? json.choices[0] : null;
  if (choice === null) return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer had no choices' };
  const message = isRecord(choice.message) ? choice.message : null;
  if (choice.finish_reason === 'content_filter' || (message !== null && typeof message.refusal === 'string' && message.refusal !== '')) {
    return { ok: false, errorCode: PLANNER_ERROR.REFUSED };
  }
  if (choice.finish_reason === 'length') {
    return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer was cut off before it was complete; keep it shorter' };
  }
  const content = message?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer had no JSON text' };
  }
  const model = typeof json.model === 'string' && json.model !== '' ? json.model : requestedModel;
  const id = requestId ?? (typeof json.id === 'string' ? json.id : null);
  return { ok: true, text: content, model, requestId: id };
}

export function createOpenRouterDraftProvider(options: OpenRouterDraftOptions): DraftProvider {
  if (options.model.trim() === '') throw new RangeError('the OpenRouter model id is required');
  if (options.apiKey.trim() === '') throw new RangeError('the OpenRouter API key is required');
  const endpoint = `${checkedOpenRouterBase(options.baseUrl ?? DEFAULT_OPENROUTER_BASE_URL)}/v1/chat/completions`;
  const doFetch = options.fetch ?? fetch;

  return {
    name: 'openrouter',
    async draft(request: DraftRequest): Promise<DraftCallResult> {
      const body = buildChatBody({ model: options.model, system: request.system, user: request.user, schema: request.schema });
      let response: Response;
      let text: string | null;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(request.timeoutMs),
        });
        text = await readText(response);
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        return { ok: false, errorCode: timedOut ? PLANNER_ERROR.TIMEOUT : PLANNER_ERROR.UNAVAILABLE };
      }
      if (!response.ok) return { ok: false, errorCode: plannerErrorForStatus(response.status) };
      if (text === null) return { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE };
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, errorCode: PLANNER_ERROR.UNAVAILABLE };
      }
      return resultFromCompletion(json, response.headers.get('x-request-id'), options.model);
    },
  };
}
