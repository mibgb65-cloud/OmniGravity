export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
export const MAX_QUOTA_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

export function parseRetryAfter(
  _value: string | number | null | undefined,
  _now: number,
  _maxMs: number = MAX_RETRY_AFTER_MS,
): number | null {
  throw new Error("NOT_IMPLEMENTED: parseRetryAfter");
}

export function resolveRateLimitCooldown(_input: {
  retryAfter?: string | number | null;
  quotaResetAt?: number | null;
  now: number;
}): number {
  throw new Error("NOT_IMPLEMENTED: resolveRateLimitCooldown");
}
