import { parseRetryAfter } from "./retry_after";

export type FailureCategory =
  | "input"
  | "auth"
  | "permission"
  | "model"
  | "policy"
  | "rate_limit"
  | "upstream"
  | "transport_unknown"
  | "cancelled";

export interface UpstreamFailureInput {
  status?: number;
  body?: string;
  bodyKind?: string;
  retryAfter?: string | number | null;
  code?: string;
  acceptedBeforeFailure?: boolean;
}

export interface UpstreamFailureClassification {
  category: FailureCategory;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  accountScopedRateLimit?: boolean;
}

function looksLikePolicy(text: string): boolean {
  return /policy|safety|prohibited|recitation|blocklist|spii/i.test(text);
}

export function classifyUpstreamFailure(input: UpstreamFailureInput): UpstreamFailureClassification {
  if (input.acceptedBeforeFailure) {
    return { category: "upstream", code: "upstream_stream_failed", retryable: false };
  }
  const status = input.status ?? 0;
  const kind = input.bodyKind ?? "";
  const body = input.body ?? "";

  if (status === 0 || kind === "transport_unknown") {
    return { category: "transport_unknown", code: "upstream_result_unknown", retryable: false };
  }
  if (kind === "policy_refusal") {
    return { category: "policy", code: "policy_rejected", retryable: false };
  }
  if (kind === "invalid_request") {
    return { category: "input", code: "invalid_request", retryable: false };
  }
  if (status === 400) {
    if (kind === "policy_refusal" || looksLikePolicy(body)) {
      return { category: "policy", code: "policy_rejected", retryable: false };
    }
    return { category: "input", code: "invalid_request", retryable: false };
  }
  if (status === 401) {
    return { category: "auth", code: "authentication_failed", retryable: false };
  }
  if (status === 403) {
    return { category: "permission", code: "permission_denied", retryable: false };
  }
  if (status === 404) {
    return { category: "model", code: "model_unavailable", retryable: false };
  }
  if (status === 429) {
    if (kind === "subscription_rate_limit") {
      const retryAfterMs = parseRetryAfter(input.retryAfter, 0) ?? undefined;
      return {
        category: "rate_limit",
        code: "rate_limited",
        retryable: true,
        accountScopedRateLimit: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (kind === "shared_project_rate_limit") {
      return { category: "rate_limit", code: "project_rate_limited", retryable: false };
    }
    return { category: "rate_limit", code: "upstream_rate_limited", retryable: false };
  }
  if (status >= 500) {
    return { category: "upstream", code: "upstream_unavailable", retryable: false };
  }
  if (kind === "rate_limit") {
    return { category: "rate_limit", code: "upstream_rate_limited", retryable: false };
  }
  return { category: "upstream", code: "upstream_error", retryable: false };
}
