import type { IncomingMessage } from 'node:http';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';

/**
 * Reads a JSON body of at most `limit` bytes. Returns undefined for an empty body.
 * Rejects early on a declared oversize length and while streaming.
 */
export async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > limit) {
    throw new ApiError('PAYLOAD_TOO_LARGE', `request body exceeds ${limit} bytes`);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new ApiError('PAYLOAD_TOO_LARGE', `request body exceeds ${limit} bytes`);
    chunks.push(buffer);
  }
  if (size === 0) return undefined;

  const contentType = req.headers['content-type'] ?? '';
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw new ApiError('UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError('BAD_REQUEST', 'request body is not valid JSON');
  }
}
