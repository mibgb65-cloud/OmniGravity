export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
export const MAX_QUOTA_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

const DEFAULT_COOLDOWN_MS = 60_000;

export function parseRetryAfter(
  value: string | number | null | undefined,
  now: number,
  maxMs: number = MAX_RETRY_AFTER_MS,
): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    const ms = value * 1000;
    if (!Number.isFinite(ms) || ms > maxMs) return null;
    return ms;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^-/.test(trimmed)) return null;
  if (/^\d+$/.test(trimmed)) {
    if (trimmed.length > 15) return null;
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return null;
    const ms = seconds * 1000;
    if (!Number.isFinite(ms) || ms > maxMs) return null;
    return ms;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  const delta = parsedDate - now;
  if (delta <= 0 || delta > maxMs) return null;
  return delta;
}

export function resolveRateLimitCooldown(input: {
  retryAfter?: string | number | null;
  quotaResetAt?: number | null;
  now: number;
}): number {
  const fromHeader = parseRetryAfter(input.retryAfter, input.now, MAX_RETRY_AFTER_MS);
  if (fromHeader !== null && fromHeader > 0) return fromHeader;
  const resetAt = input.quotaResetAt;
  if (typeof resetAt === "number" && Number.isFinite(resetAt)) {
    const delta = resetAt - input.now;
    if (delta > 0 && delta <= MAX_QUOTA_WINDOW_MS) return delta;
  }
  return DEFAULT_COOLDOWN_MS;
}
