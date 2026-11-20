import type { IncomingMessage } from 'node:http';
import type { Clock } from '../../../../src/agsemo/core/ports.ts';

export interface RateLimit {
  /** Requests allowed per window and key. */
  max: number;
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the window resets. Only meaningful when not allowed. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string, limit: RateLimit): RateLimitDecision;
}

interface Bucket {
  windowStart: number;
  count: number;
}

/**
 * In-memory fixed-window limiter. State is per process, which is enough for one small VPS.
 * The table is bounded: expired windows are dropped first, then the oldest keys.
 */
export function createRateLimiter(clock: Clock, maxKeys = 10_000): RateLimiter {
  const buckets = new Map<string, Bucket>();

  const prune = (now: number, windowMs: number) => {
    for (const [key, bucket] of buckets) {
      if (now - bucket.windowStart >= windowMs) buckets.delete(key);
    }
    for (const key of buckets.keys()) {
      if (buckets.size <= maxKeys) break;
      buckets.delete(key);
    }
  };

  return {
    check(key, limit) {
      const now = clock.nowMs();
      let bucket = buckets.get(key);
      if (bucket === undefined || now - bucket.windowStart >= limit.windowMs) {
        if (buckets.size >= maxKeys) prune(now, limit.windowMs);
        bucket = { windowStart: now, count: 0 };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.windowStart + limit.windowMs - now) / 1000));
      return { allowed: bucket.count <= limit.max, retryAfterSeconds };
    },
  };
}

/**
 * The address a rate limit is keyed by. Behind one trusted reverse proxy that is the last
 * X-Forwarded-For entry (the one the proxy appended); otherwise the socket peer.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const value = Array.isArray(header) ? header[header.length - 1] : header;
    const last = value?.split(',').pop()?.trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}
