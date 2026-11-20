import type { ErrorCode } from '../../../contracts/api.types.ts';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 422,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  FORBIDDEN_ORIGIN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  NOT_IMPLEMENTED: 501,
  SERVICE_UNAVAILABLE: 503,
  PROVIDER_UNAVAILABLE: 502,
  CONSENT_REQUIRED: 403,
  PAIRING_CODE_INVALID: 400,
  PAIRING_EXPIRED: 410,
  PAIRING_NOT_FOUND: 404,
  PROPOSAL_EXPIRED: 410,
  PROPOSAL_STALE: 409,
  PROPOSAL_NOT_CONFIRMABLE: 409,
  PROPOSAL_INVALIDATED: 409,
  TARGET_UNKNOWN: 422,
};

/** An error that maps to a stable `{"error":{"code","message"}}` HTTP response. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(code: ErrorCode, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.headers = headers;
  }
}

export function notImplemented(what: string): ApiError {
  return new ApiError('NOT_IMPLEMENTED', `${what} is not implemented yet`);
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}
