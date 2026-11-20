import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Random URL-safe token. Default 32 bytes (256 bits). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Opaque identifier such as `prop_3kX...`. 128 bits of randomness. */
export function newId(prefix: string): string {
  return `${prefix}_${randomToken(16)}`;
}

/** Single-use confirmation nonce. */
export function newNonce(): string {
  return randomToken(16);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Bearer tokens, poll secrets and pairing codes are stored only in this form. */
export const hashSecret = sha256Hex;

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
