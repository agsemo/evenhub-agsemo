// The speech API key travels in every request, so the base URL must not send it in cleartext.

/** Used when STT_API_BASE_URL is empty: the hosted OpenAI API. */
export const DEFAULT_STT_BASE_URL = 'https://api.openai.com';

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || host.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export interface CheckedSttBase {
  /** Origin plus path, no trailing slash, no trailing /v1. */
  base: string;
  hostname: string;
  loopback: boolean;
}

/**
 * Validates and normalizes a speech base URL. https is required; plain http is accepted only on a loopback
 * host (a self-hosted server on the same machine, or the local fake). Credentials, a query or a fragment in
 * the URL are rejected. A trailing `/v1` or `/v1/audio/transcriptions` is dropped so that the route is always
 * built the same way. Throws RangeError.
 */
export function checkedSttBaseUrl(raw: string): CheckedSttBase {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RangeError('STT_API_BASE_URL must be an absolute URL');
  }
  if (url.username !== '' || url.password !== '') throw new RangeError('STT_API_BASE_URL must not contain credentials');
  if (url.search !== '' || url.hash !== '') throw new RangeError('STT_API_BASE_URL must not contain a query or fragment');
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new RangeError('STT_API_BASE_URL must use https, or http only on a loopback host');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1\/audio\/transcriptions$/, '').replace(/\/v1$/, '');
  return { base: `${url.origin}${path}`, hostname: url.hostname, loopback };
}
