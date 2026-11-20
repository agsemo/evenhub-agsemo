// HTTP client for the agsemo server. Types come from the shared contract and are imported as types only.
// The bearer token goes in the Authorization header and nowhere else: never in a URL, never in a log.

import type {
  AudioTurnRequest,
  AudioTurnResponse,
  ConfirmRequest,
  ConfirmResponse,
  CreatePairingSessionRequest,
  CreatePairingSessionResponse,
  InboxResponse,
  ItemDetailResponse,
  PairingStatusResponse,
  ProposalDto,
  ReceiptDto,
  TurnRequest,
  TurnResponse,
} from '../../../contracts/api.types.ts';

export type ApiFailureCode =
  | 'NETWORK'
  | 'TIMEOUT'
  | 'BAD_RESPONSE'
  // Codes of the server contract that the client reacts to. Any other code is passed through as text.
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'SERVICE_UNAVAILABLE'
  | 'NOT_IMPLEMENTED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROPOSAL_EXPIRED'
  | 'PROPOSAL_STALE'
  | 'PROPOSAL_NOT_CONFIRMABLE'
  | 'PROPOSAL_INVALIDATED'
  | 'CONSENT_REQUIRED'
  | 'TARGET_UNKNOWN'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | (string & {});

export type ApiResult<T> =
  | { ok: true; notModified: false; status: number; data: T }
  | { ok: true; notModified: true; status: 304 }
  | { ok: false; status: number; code: ApiFailureCode; message: string };

export interface ApiOptions {
  /** API base without a trailing slash. */
  base: string;
  fetch: typeof fetch;
  /** The current device token, or null when the device is not paired. */
  getToken: () => string | null;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const CONFIRM_TIMEOUT_MS = 15_000;
const AUDIO_TIMEOUT_MS = 40_000;
/** A drafted turn waits for a model: the server allows it up to 25 seconds. */
const DRAFT_TIMEOUT_MS = 35_000;

function failure(status: number, code: ApiFailureCode, message: string): ApiResult<never> {
  return { ok: false, status, code, message };
}

function errorOf(body: unknown): { code: string; message: string } | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string') return null;
  return { code, message: typeof message === 'string' ? message : '' };
}

/** Reads the body, and gives up as soon as the signal aborts even if the body stream ignores it. */
function readText(response: Response, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    response.text().then(
      (text) => {
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface ApiClient {
  createPairingSession(body?: CreatePairingSessionRequest): Promise<ApiResult<CreatePairingSessionResponse>>;
  pollPairing(sessionId: string, pollSecret: string): Promise<ApiResult<PairingStatusResponse>>;
  inbox(version: string | null): Promise<ApiResult<InboxResponse>>;
  item(id: string, version: string | null): Promise<ApiResult<ItemDetailResponse>>;
  createTurn(body: TurnRequest): Promise<ApiResult<TurnResponse>>;
  createAudioTurn(body: AudioTurnRequest): Promise<ApiResult<AudioTurnResponse>>;
  proposal(id: string, version: string | null): Promise<ApiResult<ProposalDto>>;
  confirm(id: string, body: ConfirmRequest): Promise<ApiResult<ConfirmResponse>>;
  cancel(id: string): Promise<ApiResult<ProposalDto>>;
  receipt(id: string, version: string | null): Promise<ApiResult<ReceiptDto>>;
}

export function createApi(options: ApiOptions): ApiClient {
  const { base, getToken } = options;
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    init: { bearer?: string | null; body?: unknown; version?: string | null; timeoutMs?: number } = {},
  ): Promise<ApiResult<T>> {
    const bearer = init.bearer === undefined ? getToken() : init.bearer;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.version) headers['If-None-Match'] = `"${init.version}"`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? defaultTimeout);
    // The timer stays armed until the body has been read: a response whose body never ends must time out
    // too, otherwise the caller (the poll loop) would wait forever.
    try {
      let response: Response;
      try {
        response = await options.fetch(`${base}${path}`, {
          method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError';
        return failure(0, aborted ? 'TIMEOUT' : 'NETWORK', aborted ? 'request timed out' : 'server not reachable');
      }

      if (response.status === 304) return { ok: true, notModified: true, status: 304 };

      let parsed: unknown = null;
      try {
        const text = await readText(response, controller.signal);
        parsed = text === '' ? null : JSON.parse(text);
      } catch {
        if (controller.signal.aborted) return failure(0, 'TIMEOUT', 'request timed out');
        parsed = undefined;
      }

      if (!response.ok) {
        const error = errorOf(parsed);
        return failure(response.status, error?.code ?? `HTTP_${response.status}`, error?.message ?? '');
      }
      if (parsed === undefined || parsed === null) return failure(response.status, 'BAD_RESPONSE', 'unreadable response');
      return { ok: true, notModified: false, status: response.status, data: parsed as T };
    } finally {
      clearTimeout(timer);
    }
  }

  const id = encodeURIComponent;
  return {
    createPairingSession: (body = {}) => call('POST', '/v1/pairing/sessions', { bearer: null, body }),
    pollPairing: (sessionId, pollSecret) => call('GET', `/v1/pairing/sessions/${id(sessionId)}`, { bearer: pollSecret }),
    inbox: (version) => call('GET', '/v1/inbox', { version }),
    item: (itemId, version) => call('GET', `/v1/items/${id(itemId)}`, { version }),
    createTurn: (body) => call('POST', '/v1/turns', body.kind === 'TEMPLATE' ? { body } : { body, timeoutMs: DRAFT_TIMEOUT_MS }),
    createAudioTurn: (body) => call('POST', '/v1/audio-turns', { body, timeoutMs: AUDIO_TIMEOUT_MS }),
    proposal: (proposalId, version) => call('GET', `/v1/proposals/${id(proposalId)}`, { version }),
    confirm: (proposalId, body) =>
      call('POST', `/v1/proposals/${id(proposalId)}/confirm`, { body, timeoutMs: CONFIRM_TIMEOUT_MS }),
    cancel: (proposalId) => call('POST', `/v1/proposals/${id(proposalId)}/cancel`, { body: {} }),
    receipt: (receiptId, version) => call('GET', `/v1/receipts/${id(receiptId)}`, { version }),
  };
}
