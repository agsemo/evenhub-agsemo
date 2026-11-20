// Minimal Telegram Bot API client. It performs one HTTP call and classifies the outcome without
// deciding what the caller does with it: callers map the outcome to their own result type.

export interface BotApiOptions {
  botToken: string;
  /** Bot API base URL without a trailing slash. Tests point this at a local fake. */
  apiBaseUrl: string;
  fetch?: typeof fetch;
  /** Default per-call timeout in milliseconds. */
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;

export type BotApiOutcome =
  /** HTTP 200 with `ok: true`. */
  | { kind: 'ok'; result: unknown }
  /** The API answered with an error status. Whether the request had an effect depends on the status. */
  | { kind: 'error'; status: number; errorCode: number | null; description: string | null; retryAfter: number | null }
  /** The request may have reached Telegram but its result is not known. */
  | { kind: 'uncertain'; reason: 'timeout' | 'network' | 'bad_response'; status: number | null };

export interface BotApiCallOptions {
  timeoutMs?: number;
  /** Aborts the call. Reported as `network` because the outcome is not known. */
  signal?: AbortSignal;
}

export interface BotApiClient {
  call(method: string, params: Record<string, unknown>, options?: BotApiCallOptions): Promise<BotApiOutcome>;
}

const METHOD = /^[A-Za-z]{1,40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

export function createBotApiClient(options: BotApiOptions): BotApiClient {
  const doFetch = options.fetch ?? fetch;
  const base = options.apiBaseUrl.replace(/\/+$/, '');
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async call(method, params, callOptions = {}) {
      if (!METHOD.test(method)) throw new TypeError('invalid Bot API method name');
      const timeoutMs = callOptions.timeoutMs ?? defaultTimeout;
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onAbort = () => controller.abort();
      callOptions.signal?.addEventListener('abort', onAbort, { once: true });
      if (callOptions.signal?.aborted) controller.abort();

      let status: number | null = null;
      try {
        const response = await doFetch(`${base}/bot${options.botToken}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          signal: controller.signal,
          redirect: 'error',
        });
        status = response.status;
        const raw = await response.text();
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          body = undefined;
        }
        if (response.status === 200) {
          if (isRecord(body) && body.ok === true && 'result' in body) return { kind: 'ok', result: body.result };
          return { kind: 'uncertain', reason: 'bad_response', status };
        }
        const parameters = isRecord(body) && isRecord(body.parameters) ? body.parameters : null;
        return {
          kind: 'error',
          status: response.status,
          errorCode: isRecord(body) ? integer(body.error_code) : null,
          description: isRecord(body) && typeof body.description === 'string' ? body.description.slice(0, 200) : null,
          retryAfter: parameters === null ? null : integer(parameters.retry_after),
        };
      } catch {
        return { kind: 'uncertain', reason: timedOut ? 'timeout' : 'network', status };
      } finally {
        clearTimeout(timer);
        callOptions.signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
