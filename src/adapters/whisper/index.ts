// Speech-to-text over the OpenAI-compatible route POST {base}/v1/audio/transcriptions. The hosted OpenAI API
// and common self-hosted Whisper servers expose it, so one adapter covers both.
//
// Wiring (done by the server composition code, not here):
//
//   createWhisperTranscriber({
//     apiBaseUrl: config.stt.apiBaseUrl ?? DEFAULT_STT_BASE_URL,   // STT_API_BASE_URL, empty means hosted OpenAI
//     apiKey: config.stt.apiKey ?? undefined,                      // STT_API_KEY, optional for a self-hosted server
//     model: config.stt.model,                                     // STT_MODEL, required
//     timeoutMs: 15_000,
//     logger,
//   })
//
// It throws RangeError at construction when the base URL is unsafe (see base-url.ts), the model is empty, or
// the hosted OpenAI host is configured without a key. When STT_MODEL is not set the server should not build
// this adapter and should keep answering ADAPTER_NOT_CONFIGURED for voice turns.
//
// Result mapping (the Transcriber contract returns codes, it never throws for provider trouble):
//   2xx with a JSON string `text`     ok, text NFC-normalized, trimmed and capped at MAX_TRANSCRIPT_CHARS
//   400, 413, 415, 422                STT_REJECTED
//   401, 403                          STT_AUTH
//   429                               STT_RATE_LIMITED
//   any other status, a redirect, a timeout, a dropped connection, an unreadable body, a body without text
//                                     STT_UNAVAILABLE
//   audio not a 16 kHz mono WAV, or over 480000 PCM bytes (15 s), rejected before any network call
//                                     STT_INVALID_AUDIO or STT_AUDIO_TOO_LARGE
//
// Retry: transcription has no side effect, so one retry is safe. It happens only after a dropped connection
// or a 500, 502, 503 or 504, after a short pause, and only while at least a second of the overall timeout is
// left. A timeout, a 429 and every 4xx are not retried, so a voice turn never waits longer than timeoutMs.
//
// Logging: only sizes, durations, status and codes. The audio, the transcript, the prompt and the key are
// never passed to the logger.

import type { Logger, TranscribeRequest, TranscribeResult, Transcriber } from '../../agsemo/core/ports.ts';
import { MAX_PCM_BYTES, MAX_WAV_BYTES, inspectWav } from '../../agsemo/packs/work/audio.ts';
import { DEFAULT_STT_BASE_URL, checkedSttBaseUrl } from './base-url.ts';

export { DEFAULT_STT_BASE_URL, checkedSttBaseUrl, isLoopbackHost } from './base-url.ts';

/** A transcript is cut to this many characters (code points). */
export const MAX_TRANSCRIPT_CHARS = 2000;
/** Response bodies larger than this are treated as unreadable. */
export const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_PROMPT_CHARS = 1000;
const MIN_RETRY_BUDGET_MS = 1000;
const DEFAULT_RETRY_DELAY_MS = 250;

export const STT_ERROR = {
  INVALID_AUDIO: 'STT_INVALID_AUDIO',
  AUDIO_TOO_LARGE: 'STT_AUDIO_TOO_LARGE',
  REJECTED: 'STT_REJECTED',
  AUTH: 'STT_AUTH',
  RATE_LIMITED: 'STT_RATE_LIMITED',
  UNAVAILABLE: 'STT_UNAVAILABLE',
} as const;

export interface WhisperTranscriberOptions {
  /** STT_API_BASE_URL, or DEFAULT_STT_BASE_URL. https, or http on a loopback host only. */
  apiBaseUrl: string;
  /** Sent as a bearer token. Optional for a self-hosted server, required for api.openai.com. */
  apiKey?: string | undefined;
  /** Exact model id, for example the value of STT_MODEL. */
  model: string;
  /** Overall budget for one transcription, retry included. */
  timeoutMs: number;
  fetch?: typeof fetch;
  logger: Logger;
  /** ISO 639-1 hint such as `en`. Unset lets the provider detect the language. */
  language?: string;
  /** Optional vocabulary hint sent to the provider, at most 1000 characters. Never logged. */
  prompt?: string;
  /** Pause before the single retry. Default 250 ms. */
  retryDelayMs?: number;
  /** Monotonic milliseconds, for the timeout budget and logged durations. Default performance.now. */
  nowMs?: () => number;
}

type Attempt = { kind: 'response'; status: number; body: string | null } | { kind: 'timeout' } | { kind: 'network' };

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** Reads at most MAX_RESPONSE_BYTES. Returns null when the body is larger, or cannot be read. */
async function readBody(response: Response): Promise<string | null> {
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

function extractText(body: string | null): string | null {
  if (body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const text = (parsed as Record<string, unknown>).text;
  return typeof text === 'string' ? text : null;
}

function cleanTranscript(raw: string): { text: string; truncated: boolean } {
  const normalized = raw.toWellFormed().normalize('NFC').trim();
  const points = Array.from(normalized);
  if (points.length <= MAX_TRANSCRIPT_CHARS) return { text: normalized, truncated: false };
  return { text: points.slice(0, MAX_TRANSCRIPT_CHARS).join('').trim(), truncated: true };
}

function failureFor(status: number): string {
  if (status === 400 || status === 413 || status === 415 || status === 422) return STT_ERROR.REJECTED;
  if (status === 401 || status === 403) return STT_ERROR.AUTH;
  if (status === 429) return STT_ERROR.RATE_LIMITED;
  return STT_ERROR.UNAVAILABLE;
}

function isTransientStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

export function createWhisperTranscriber(options: WhisperTranscriberOptions): Transcriber {
  const endpoint = checkedSttBaseUrl(options.apiBaseUrl);
  const model = options.model.trim();
  if (model === '') throw new RangeError('STT_MODEL must not be empty');
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new RangeError('timeoutMs must be a positive number');
  const apiKey = options.apiKey?.trim() || null;
  if (apiKey === null && endpoint.hostname.toLowerCase() === 'api.openai.com') {
    throw new RangeError('STT_API_KEY is required for api.openai.com');
  }
  if (options.language !== undefined && !/^[a-z]{2,3}$/.test(options.language)) throw new RangeError('language must be a lowercase ISO 639 code such as "en"');
  if (options.prompt !== undefined && Array.from(options.prompt).length > MAX_PROMPT_CHARS) {
    throw new RangeError(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  }
  const doFetch = options.fetch ?? fetch;
  const logger = options.logger;
  const nowMs = options.nowMs ?? (() => performance.now());
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const url = `${endpoint.base}/v1/audio/transcriptions`;

  async function attempt(blob: Blob, budgetMs: number): Promise<Attempt> {
    const form = new FormData();
    form.set('file', blob, 'audio.wav');
    form.set('model', model);
    form.set('response_format', 'json');
    if (options.language !== undefined) form.set('language', options.language);
    if (options.prompt !== undefined) form.set('prompt', options.prompt);
    const signal = AbortSignal.timeout(Math.max(1, Math.floor(budgetMs)));
    try {
      const response = await doFetch(url, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { Accept: 'application/json', ...(apiKey === null ? {} : { Authorization: `Bearer ${apiKey}` }) },
        body: form,
      });
      let body: string | null = null;
      if (response.status >= 200 && response.status < 300) body = await readBody(response);
      else await response.body?.cancel().catch(() => undefined);
      if (signal.aborted) return { kind: 'timeout' };
      return { kind: 'response', status: response.status, body };
    } catch (error) {
      return isTimeout(error) || signal.aborted ? { kind: 'timeout' } : { kind: 'network' };
    }
  }

  async function transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    const audio = request.audio;
    if (request.mimeType !== 'audio/wav') return { ok: false, errorCode: STT_ERROR.INVALID_AUDIO };
    if (audio.byteLength > MAX_WAV_BYTES) {
      logger.warn('stt.rejected_before_call', { errorCode: STT_ERROR.AUDIO_TOO_LARGE, audioBytes: audio.byteLength, maxPcmBytes: MAX_PCM_BYTES });
      return { ok: false, errorCode: STT_ERROR.AUDIO_TOO_LARGE };
    }
    const check = inspectWav(audio);
    if (!check.ok) {
      const errorCode = check.reason === 'TOO_LONG' ? STT_ERROR.AUDIO_TOO_LARGE : STT_ERROR.INVALID_AUDIO;
      logger.warn('stt.rejected_before_call', { errorCode, audioBytes: audio.byteLength, reason: check.reason });
      return { ok: false, errorCode };
    }
    // 16 kHz, 16-bit mono is 32 bytes per millisecond.
    const audioMs = Math.round(check.pcmBytes / 32);
    // The upload body is a copy of the caller's buffer. The caller wipes its own; this copy is left to the garbage collector.
    const blob = new Blob([Uint8Array.from(audio)], { type: 'audio/wav' });
    const started = nowMs();
    let attempts = 0;
    let last: Attempt = { kind: 'network' };
    while (attempts < 2) {
      const remaining = options.timeoutMs - (nowMs() - started);
      if (attempts > 0 && remaining < MIN_RETRY_BUDGET_MS) break;
      attempts += 1;
      last = await attempt(blob, remaining);
      const transient = last.kind === 'network' || (last.kind === 'response' && isTransientStatus(last.status));
      if (!transient || attempts === 2) break;
      if (options.timeoutMs - (nowMs() - started) - retryDelayMs < MIN_RETRY_BUDGET_MS) break;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    const elapsedMs = Math.round(nowMs() - started);
    const base = { audioBytes: audio.byteLength, audioMs, elapsedMs, attempts };

    if (last.kind === 'timeout') {
      logger.warn('stt.failed', { ...base, errorCode: STT_ERROR.UNAVAILABLE, outcome: 'timeout' });
      return { ok: false, errorCode: STT_ERROR.UNAVAILABLE };
    }
    if (last.kind === 'network') {
      logger.warn('stt.failed', { ...base, errorCode: STT_ERROR.UNAVAILABLE, outcome: 'network' });
      return { ok: false, errorCode: STT_ERROR.UNAVAILABLE };
    }
    if (last.status < 200 || last.status > 299) {
      const errorCode = failureFor(last.status);
      logger.warn('stt.failed', { ...base, errorCode, status: last.status });
      return { ok: false, errorCode };
    }
    const raw = extractText(last.body);
    if (raw === null) {
      logger.warn('stt.failed', { ...base, errorCode: STT_ERROR.UNAVAILABLE, status: last.status, outcome: 'unreadable_body' });
      return { ok: false, errorCode: STT_ERROR.UNAVAILABLE };
    }
    const cleaned = cleanTranscript(raw);
    logger.info('stt.transcribed', { ...base, status: last.status, transcriptChars: Array.from(cleaned.text).length, truncated: cleaned.truncated });
    return { ok: true, text: cleaned.text };
  }

  return { transcribe };
}
