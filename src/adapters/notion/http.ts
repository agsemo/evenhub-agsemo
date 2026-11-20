// One JSON request to the Notion API with a hard timeout. It never throws: the caller decides what
// each outcome means, because the meaning of a timeout differs between a read and a write.

export type NotionHttpOutcome =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'timeout' }
  | { kind: 'network' };

export interface NotionHttpOptions {
  token: string;
  apiBaseUrl: string;
  apiVersion: string;
  fetch: typeof fetch;
  timeoutMs: number;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export async function notionRequest(
  options: NotionHttpOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<NotionHttpOutcome> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let response: Response;
  try {
    response = await options.fetch(`${options.apiBaseUrl}${path}`, {
      method,
      redirect: 'manual',
      signal,
      headers: {
        Authorization: `Bearer ${options.token}`,
        'Notion-Version': options.apiVersion,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    return isTimeout(error) || signal.aborted ? { kind: 'timeout' } : { kind: 'network' };
  }
  let parsed: unknown;
  try {
    const text = await response.text();
    parsed = text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { kind: 'response', status: response.status, body: parsed };
}
