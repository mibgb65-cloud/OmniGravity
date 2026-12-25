import type { QuotaGroup, QuotaSnapshot, UsageResult } from "../types";

export interface ParseQuotaOptions {
  now?: number;
  accountId?: string;
  authVersion?: string;
}

export interface QuotaAccountRef {
  id: string;
  authVersion: string;
}

export interface QuotaRefreshOptions {
  now?: number;
  allowAuto?: boolean;
  signal?: AbortSignal;
}

export interface UsageContext {
  plan?: string;
  user?: string;
  model?: string;
  now: number;
  modelsByGroup?: Record<string, string[]>;
}

export interface ExhaustionResult {
  blocked: boolean;
  until: number | null;
}

export function parseQuotaSummary(_raw: unknown, _options: ParseQuotaOptions = {}): QuotaSnapshot {
  throw new Error("NOT_IMPLEMENTED: parseQuotaSummary");
}

export function groupForModel(_model: string, _groups: QuotaGroup[]): string {
  throw new Error("NOT_IMPLEMENTED: groupForModel");
}

export function exhaustedUntil(_snapshot: QuotaSnapshot, _model: string, _now: number): ExhaustionResult {
  throw new Error("NOT_IMPLEMENTED: exhaustedUntil");
}

export function toUsageResult(_snapshot: QuotaSnapshot, _context: UsageContext): UsageResult {
  throw new Error("NOT_IMPLEMENTED: toUsageResult");
}

export class QuotaStore {
  constructor(_initial?: QuotaSnapshot[]) {}

  record(_snapshot: QuotaSnapshot): void {
    throw new Error("NOT_IMPLEMENTED: QuotaStore.record");
  }

  get(_accountId: string, _authVersion?: string): QuotaSnapshot | undefined {
    throw new Error("NOT_IMPLEMENTED: QuotaStore.get");
  }

  async refresh(
    _account: QuotaAccountRef,
    _fetchRaw: () => Promise<unknown>,
    _options: QuotaRefreshOptions = {},
  ): Promise<QuotaSnapshot> {
    throw new Error("NOT_IMPLEMENTED: QuotaStore.refresh");
  }

  invalidate(_accountId: string): void {
    throw new Error("NOT_IMPLEMENTED: QuotaStore.invalidate");
  }

  blockedUntil(_accountId: string, _authVersion: string, _model: string, _now: number): ExhaustionResult {
    throw new Error("NOT_IMPLEMENTED: QuotaStore.blockedUntil");
  }
}
