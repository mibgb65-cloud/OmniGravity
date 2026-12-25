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

export function classifyUpstreamFailure(_input: UpstreamFailureInput): UpstreamFailureClassification {
  throw new Error("NOT_IMPLEMENTED: classifyUpstreamFailure");
}
