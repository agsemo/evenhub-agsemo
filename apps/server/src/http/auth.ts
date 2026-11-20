import type { IncomingHttpHeaders } from 'node:http';
import type { Principal } from '../../../../contracts/agsemo.types.ts';

/** Who is calling: the principal behind a valid, unexpired, unrevoked device token. */
export interface AuthContext {
  principal: Principal;
  sessionId: string;
  expiresAt: string;
}

/** Resolves a raw bearer token to an auth context, or null. Implemented by the session service. */
export type Authenticate = (token: string) => AuthContext | null;

/** Extracts the token from `Authorization: Bearer <token>`. Tokens are never read from URLs. */
export function bearerToken(headers: IncomingHttpHeaders): string | null {
  const header = headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}
