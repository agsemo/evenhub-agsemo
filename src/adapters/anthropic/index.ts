// Planner provider on the Claude Messages API, through the official SDK.
//
// One request per call, structured output only. The model gets no tools and no extra steps: what comes back
// is text that the planner parses and validates. Nothing here logs a prompt, a source or the model's text.
//
//   createAnthropicDraftProvider({
//     apiKey: config.planner.apiKey,
//     baseURL: config.planner.apiBaseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
//     model: config.planner.model ?? DEFAULT_PLANNER_MODEL,
//   })
//
// Request shape (the provider check script sends the same one):
// - the stable system prompt is one text block with an ephemeral cache breakpoint, so the prefix is reused;
// - server-side fallback is switched on with the beta header and `fallbacks: "default"`, so a policy refusal
//   on the requested model may be answered by the model Anthropic names as its fallback. The model that
//   answered is read from the response and recorded in the planner trace;
// - `thinking` is not sent (the model always thinks), and neither is a sampling parameter or an assistant
//   prefill, all of which the model rejects with a 400.
//
// Errors are mapped from the SDK's typed classes and status codes, never from message text:
//   401, 403                          PLANNER_AUTH
//   429                               PLANNER_RATE_LIMITED
//   timeout, aborted by our deadline  PLANNER_TIMEOUT
//   connection error, 5xx, 529        PLANNER_UNAVAILABLE
//   any other 4xx                     PLANNER_REJECTED
//   stop_reason refusal               PLANNER_REFUSED
//   stop_reason max_tokens, no text   PLANNER_INVALID (the planner may ask once more)
//
// The SDK retries once on its own. Planning has no side effect, so that is safe. The caller's timeout bounds
// the whole call, retry included, through an abort signal.

import Anthropic from '@anthropic-ai/sdk';
import { PLANNER_ERROR } from '../../agsemo/core/ports.ts';
import type { DraftCallResult, DraftProvider, DraftRequest } from '../../agsemo/core/ports.ts';

export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
/** An exact model id, no date suffix. PLANNER_MODEL overrides it. */
export const DEFAULT_PLANNER_MODEL = 'claude-opus-5-5';
export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Room for the model's own reasoning plus the JSON answer. A draft itself is a few hundred tokens. */
export const PLANNER_MAX_TOKENS = 16_000;

export interface AnthropicMessagesParams {
  model: string;
  max_tokens: number;
  betas: string[];
  fallbacks: 'default';
  system: { type: 'text'; text: string; cache_control: { type: 'ephemeral' } }[];
  messages: { role: 'user'; content: string }[];
  output_config: { effort: 'medium'; format: { type: 'json_schema'; schema: Record<string, unknown> } };
}

/** The request body for one draft. Used by the server and by scripts/check-providers.ts. */
export function buildMessagesParams(input: { model: string; system: string; user: string; schema: Record<string, unknown> }): AnthropicMessagesParams {
  return {
    model: input.model,
    max_tokens: PLANNER_MAX_TOKENS,
    betas: [SERVER_SIDE_FALLBACK_BETA],
    fallbacks: 'default',
    system: [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: input.user }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: input.schema } },
  };
}

/** The planner error code for a failed SDK call. Status and class decide, never the message. */
export function plannerErrorFor(error: unknown): string {
  if (error instanceof Anthropic.APIConnectionTimeoutError || error instanceof Anthropic.APIUserAbortError) {
    return PLANNER_ERROR.TIMEOUT;
  }
  if (error instanceof Anthropic.APIConnectionError) return PLANNER_ERROR.UNAVAILABLE;
  if (error instanceof Anthropic.APIError) {
    const status = error.status;
    if (status === 401 || status === 403) return PLANNER_ERROR.AUTH;
    if (status === 429) return PLANNER_ERROR.RATE_LIMITED;
    if (status === 408) return PLANNER_ERROR.TIMEOUT;
    if (typeof status === 'number' && status >= 500) return PLANNER_ERROR.UNAVAILABLE;
    if (typeof status === 'number' && status >= 400) return PLANNER_ERROR.REJECTED;
  }
  return PLANNER_ERROR.UNAVAILABLE;
}

export interface AnthropicDraftOptions {
  apiKey: string;
  /** Defaults to the public API. Plain http is for a local fake only. */
  baseURL?: string;
  model?: string;
  /** Retries the SDK makes on its own. Default 1. */
  maxRetries?: number;
  fetch?: typeof fetch;
}

interface MessageLike {
  model?: unknown;
  stop_reason?: unknown;
  content?: unknown;
}

function textOf(message: MessageLike): string | null {
  if (!Array.isArray(message.content)) return null;
  const parts: string[] = [];
  for (const block of message.content as unknown[]) {
    // Thinking blocks and anything else that is not text are ignored.
    if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join('') : null;
}

/** Turns a finished message into a result. A refusal and a cut-off are never read as an answer. */
export function resultFromMessage(message: MessageLike, requestId: string | null, requestedModel: string): DraftCallResult {
  const stop = message.stop_reason;
  if (stop === 'refusal') return { ok: false, errorCode: PLANNER_ERROR.REFUSED };
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') {
    return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer was cut off before it was complete; keep it shorter' };
  }
  if (stop !== 'end_turn' && stop !== 'stop_sequence') {
    return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer did not finish normally' };
  }
  const text = textOf(message);
  if (text === null || text.trim() === '') {
    return { ok: false, errorCode: PLANNER_ERROR.INVALID, reason: 'the answer had no JSON text' };
  }
  // A fallback may have answered on another model: record the one the response names.
  const model = typeof message.model === 'string' && message.model !== '' ? message.model : requestedModel;
  return { ok: true, text, model, requestId };
}

export function createAnthropicDraftProvider(options: AnthropicDraftOptions): DraftProvider {
  const model = options.model ?? DEFAULT_PLANNER_MODEL;
  const baseURL = (options.baseURL ?? DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, '');
  const client = new Anthropic({
    apiKey: options.apiKey,
    baseURL,
    maxRetries: options.maxRetries ?? 1,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    // The SDK would log request details at debug level. Nothing of that is wanted here.
    logLevel: 'off',
    // The key goes only to the configured host: a redirect is an error, never followed.
    fetchOptions: { redirect: 'error' },
  });

  return {
    name: 'anthropic',
    async draft(request: DraftRequest): Promise<DraftCallResult> {
      const params = buildMessagesParams({ model, system: request.system, user: request.user, schema: request.schema });
      try {
        const { data, request_id } = await client.beta.messages
          .create(params, { timeout: request.timeoutMs, signal: AbortSignal.timeout(request.timeoutMs) })
          .withResponse();
        return resultFromMessage(data as MessageLike, request_id ?? null, model);
      } catch (error) {
        return { ok: false, errorCode: plannerErrorFor(error) };
      }
    },
  };
}
