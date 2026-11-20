// The Notion bearer token travels in every request, so the base URL must not send it in cleartext.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when a bearer token may be sent to this base URL: https, or plain http on a loopback host. */
export function isSafeApiBaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Returns the base URL without trailing slashes, or throws when it is not a safe place for the
 * token: https is required, and plain http is accepted only for a loopback host (the local fake).
 */
export function checkedApiBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RangeError('NOTION_API_BASE_URL must be an absolute URL');
  }
  const safe = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!safe) {
    throw new RangeError('NOTION_API_BASE_URL must use https, or http only for localhost, 127.0.0.1 or [::1]');
  }
  return raw.replace(/\/+$/, '');
}
