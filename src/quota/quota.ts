import { failure, isPluginError } from "../errors";
import { MAX_QUOTA_WINDOW_MS } from "../routing/retry_after";
import type { QuotaBucket, QuotaGroup, QuotaSnapshot, UsageResult, UsageWindow } from "../types";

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

const MAX_GROUPS = 16;
const MAX_BUCKETS_PER_GROUP = 32;
const MAX_TOTAL_BUCKETS = 256;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

function invalid(message: string): never {
  throw failure("invalid_response", 502, `额度响应无效 invalid quota response: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !CONTROL_CHARS.test(value);
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) invalid("invalid text field");
  return value;
}

const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseResetTime(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0 || CONTROL_CHARS.test(value)) invalid("invalid reset time");
  const match = RFC3339_PATTERN.exec(value);
  if (!match) invalid("invalid reset time");
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    invalid("invalid reset time");
  }
  if (match[9]) {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) invalid("invalid reset time");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) invalid("invalid reset time");
  return new Date(ms).toISOString();
}

export function parseQuotaSummary(raw: unknown, options: ParseQuotaOptions = {}): QuotaSnapshot {
  if (options.now !== undefined && (typeof options.now !== "number" || !Number.isFinite(options.now))) {
    invalid("invalid now");
  }
  if (!isPlainObject(raw)) invalid("response is not an object");
  if (!Array.isArray(raw.groups)) invalid("groups missing");
  if (raw.groups.length > MAX_GROUPS) invalid("too many groups");
  const groupNames = new Set<string>();
  const bucketIds = new Set<string>();
  let totalBuckets = 0;
  const groups: QuotaGroup[] = [];

  for (const rawGroup of raw.groups) {
    if (!isPlainObject(rawGroup)) invalid("group is not an object");
    if (!validText(rawGroup.displayName)) invalid("invalid group displayName");
    const name = rawGroup.displayName;
    if (groupNames.has(name)) invalid("duplicate group name");
    groupNames.add(name);
    const description = optionalText(rawGroup.description);
    if (rawGroup.buckets !== undefined && !Array.isArray(rawGroup.buckets)) invalid("buckets is not an array");
    const rawBuckets = (rawGroup.buckets as unknown[] | undefined) ?? [];
    if (rawBuckets.length > MAX_BUCKETS_PER_GROUP) invalid("too many buckets in group");
    totalBuckets += rawBuckets.length;
    if (totalBuckets > MAX_TOTAL_BUCKETS) invalid("too many total buckets");

    const buckets: QuotaBucket[] = [];
    for (const rawBucket of rawBuckets) {
      if (!isPlainObject(rawBucket)) invalid("bucket is not an object");
      if (!validText(rawBucket.bucketId)) invalid("invalid bucketId");
      const id = rawBucket.bucketId;
      if (bucketIds.has(id)) invalid("duplicate bucketId");
      bucketIds.add(id);
      const bucketName = rawBucket.displayName === undefined ? id : optionalText(rawBucket.displayName);
      if (bucketName !== undefined && bucketName.length === 0) invalid("empty bucket displayName");
      const windowName = rawBucket.window === undefined ? "" : optionalText(rawBucket.window) ?? "";
      let remainingFraction: number | null | undefined;
      let remainingPercent: number | null | undefined;
      if (rawBucket.remainingFraction !== undefined && rawBucket.remainingFraction !== null) {
        const fraction = rawBucket.remainingFraction;
        if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
          invalid("remainingFraction out of range");
        }
        remainingFraction = fraction;
        remainingPercent = fraction * 100;
      } else {
        remainingFraction = undefined;
        remainingPercent = undefined;
      }
      const resetsAt = parseResetTime(rawBucket.resetTime ?? rawBucket.resetsAt);
      const bucket: QuotaBucket = {
        id,
        name: bucketName ?? id,
        window: windowName,
        remainingFraction,
        remainingPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
      buckets.push(bucket);
    }
    groups.push({
      name,
      ...(description !== undefined ? { description } : {}),
      buckets,
    });
  }

  return {
    accountId: options.accountId ?? "",
    authVersion: options.authVersion ?? "",
    fetchedAt: options.now ?? Date.now(),
    stale: false,
    groups,
  };
}

export function groupForModel(model: string, groups: QuotaGroup[]): string {
  if (typeof model !== "string" || model.length === 0) return "";
  const lower = model.toLowerCase();
  if (lower.includes("argon")) {
    const argonGroup = groups.find((group) => /argon/i.test(group.name));
    return argonGroup ? argonGroup.name : "";
  }
  if (lower.startsWith("claude-") || lower.startsWith("gpt-oss-")) {
    const group = groups.find((candidate) => /claude|gpt/i.test(candidate.name));
    return group ? group.name : "";
  }
  if (lower.startsWith("gemini-")) {
    const group = groups.find((candidate) => /gemini/i.test(candidate.name) && !/argon/i.test(candidate.name));
    return group ? group.name : "";
  }
  return "";
}

function trustedResetAt(bucket: QuotaBucket, now: number): number | null {
  if (!bucket.resetsAt) return null;
  const resetMs = Date.parse(bucket.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  if (resetMs <= now) return null;
  if (resetMs - now > MAX_QUOTA_WINDOW_MS) return null;
  return resetMs;
}

export function exhaustedUntil(snapshot: QuotaSnapshot, model: string, now: number): ExhaustionResult {
  if (!snapshot) return { blocked: false, until: null };
  const groupName = groupForModel(model, snapshot.groups);
  if (!groupName) return { blocked: false, until: null };
  const group = snapshot.groups.find((candidate) => candidate.name === groupName);
  if (!group) return { blocked: false, until: null };
  let latest: number | null = null;
  for (const bucket of group.buckets) {
    if (bucket.remainingFraction !== 0) continue;
    const resetMs = trustedResetAt(bucket, now);
    if (resetMs === null) continue;
    if (latest === null || resetMs > latest) latest = resetMs;
  }
  return latest === null ? { blocked: false, until: null } : { blocked: true, until: latest };
}

// Magpie 还用窗口名匹配限额。只缩写已知周期，保留自定义窗口的区别；
// 不用 pool 合并行，否则宿主会按池成员而非现有 models 列表匹配请求。
function windowPeriod(bucket: QuotaBucket): string {
  const name = bucket.name.trim().replace(/\s+/g, " ");
  if (/^(?:5h|(?:5|five)[ -]?hours?)(?: limit remaining)?$/i.test(name)) return "5h";
  if (/^(?:7d|7 days?|week(?:ly)?)(?: limit remaining)?$/i.test(name)) return "7d";
  if (bucket.name === bucket.id) {
    if (/^5h$/i.test(bucket.window)) return "5h";
    if (/^(?:weekly|7d)$/i.test(bucket.window)) return "7d";
  }
  return name;
}

function windowGroup(name: string): string {
  return name.replace(/^Gemini Models$/i, "Gemini")
    .replace(/^Claude (?:and|&) GPT Models$/i, "Claude/GPT");
}

export function toUsageResult(snapshot: QuotaSnapshot, context: UsageContext): UsageResult {
  const windows: UsageWindow[] = [];
  const distinctGroups = new Set(snapshot.groups.map(group => windowGroup(group.name))).size === snapshot.groups.length;
  for (const group of snapshot.groups) {
    const groupModels = context.modelsByGroup?.[group.name];
    if (group.buckets.length === 0) {
      if (group.description) {
        windows.push({
          name: group.name,
          used: null,
          aside: true,
          description: group.description,
          display: group.description,
          ...(groupModels ? { models: [...groupModels] } : {}),
        });
      }
      continue;
    }
    const label = distinctGroups ? windowGroup(group.name) : group.name;
    const rows = group.buckets.map(bucket => ({ bucket, period: windowPeriod(bucket) }));
    const distinctPeriods = new Set(rows.map(row => row.period)).size === rows.length;
    const rank = (period: string) => period === "5h" ? 0 : period === "7d" ? 1 : 2;
    rows.sort((a, b) => rank(a.period) - rank(b.period));
    for (const { bucket, period } of rows) {
      const hasFraction = typeof bucket.remainingFraction === "number";
      let used: number | null = null;
      let aside = !groupModels?.length || !hasFraction;
      if (hasFraction) {
        const fraction = bucket.remainingFraction as number;
        // 极小正数在浮点减法中可能被舍入到 100%，不能变成耗尽证据。
        used = fraction === 0 ? 100 : Math.min(99.99999999999999, (1 - fraction) * 100);
        if (fraction === 0) {
          if (!groupModels || groupModels.length === 0) aside = true;
          if (trustedResetAt(bucket, context.now) === null) aside = true;
        }
      }
      const window: UsageWindow = {
        name: `${label} · ${distinctPeriods ? period : bucket.name}`,
        used,
        ...(bucket.resetsAt ? { resetsAt: bucket.resetsAt } : {}),
        ...(aside ? { aside: true } : {}),
        ...(groupModels ? { models: [...groupModels] } : {}),
      };
      // display 会被加粗拼在每个百分比前。模型清单已由 models 表达，不重复占行。
      if (group.description && !/^\s*models within this group\s*:/i.test(group.description)) {
        window.display = group.description;
      }
      windows.push(window);
    }
  }
  return {
    kind: "subscription",
    ...(context.plan !== undefined ? { plan: context.plan } : {}),
    ...(context.user !== undefined ? { user: context.user } : {}),
    windows,
  };
}

function isValidSnapshot(snapshot: QuotaSnapshot | undefined): snapshot is QuotaSnapshot {
  return Boolean(
    snapshot &&
      typeof snapshot.accountId === "string" &&
      typeof snapshot.authVersion === "string" &&
      typeof snapshot.fetchedAt === "number" &&
      Number.isFinite(snapshot.fetchedAt) &&
      Array.isArray(snapshot.groups),
  );
}

export class QuotaStore {
  private readonly snapshots = new Map<string, QuotaSnapshot>();

  constructor(initial?: QuotaSnapshot[]) {
    for (const snapshot of initial ?? []) {
      if (isValidSnapshot(snapshot)) this.snapshots.set(snapshot.accountId, snapshot);
    }
  }

  record(snapshot: QuotaSnapshot): void {
    if (!isValidSnapshot(snapshot)) return;
    this.snapshots.set(snapshot.accountId, snapshot);
  }

  get(accountId: string, authVersion?: string): QuotaSnapshot | undefined {
    const snapshot = this.snapshots.get(accountId);
    if (!isValidSnapshot(snapshot)) return undefined;
    if (authVersion !== undefined && snapshot.authVersion !== authVersion) return undefined;
    return snapshot;
  }

  async refresh(
    account: QuotaAccountRef,
    fetchRaw: () => Promise<unknown>,
    options: QuotaRefreshOptions = {},
  ): Promise<QuotaSnapshot> {
    const existing = this.get(account.id, account.authVersion);
    const allowAuto = options.allowAuto ?? true;
    if (!allowAuto) {
      if (existing) return existing;
      throw failure(
        "quota_auto_read_not_allowed",
        403,
        "未允许自动读取额度 quota auto read not permitted",
      );
    }
    const now = options.now ?? Date.now();
    let raw: unknown;
    try {
      raw = await fetchRaw();
    } catch (error) {
      if (existing) {
        this.snapshots.set(account.id, { ...existing, stale: true });
      }
      if (isPluginError(error)) throw error;
      throw failure("quota_unavailable", 503, "额度查询失败 quota unavailable");
    }
    const parsed = parseQuotaSummary(raw, {
      now,
      accountId: account.id,
      authVersion: account.authVersion,
    });
    this.snapshots.set(account.id, parsed);
    return parsed;
  }

  invalidate(accountId: string): void {
    this.snapshots.delete(accountId);
  }

  blockedUntil(accountId: string, authVersion: string, model: string, now: number): ExhaustionResult {
    const snapshot = this.get(accountId, authVersion);
    if (!snapshot) return { blocked: false, until: null };
    return exhaustedUntil(snapshot, model, now);
  }
}
