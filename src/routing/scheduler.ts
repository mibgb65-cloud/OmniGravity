import { failure, isPluginError } from "../errors";
import type { PluginError } from "../errors";
import type {
  AttemptContext,
  AttemptOutcome,
  CandidateAccount,
  ChatCompletionRequest,
  ResolvedModel,
  RoutingConfig,
  SchedulerAttempt,
  SchedulerResult,
} from "../types";
import { resolveModelForAccount } from "../models/naming";
import type { CatalogStore } from "../models/catalog";
import type { QuotaStore } from "../quota/quota";
import type { CooldownStore } from "./cooldown";
import { classifyUpstreamFailure } from "./classification";
import { parseRetryAfter, resolveRateLimitCooldown } from "./retry_after";

export interface SchedulerDeps {
  now: () => number;
  catalogs: CatalogStore;
  quotas: QuotaStore;
  cooldowns: CooldownStore;
  generate: (ctx: AttemptContext) => Promise<AttemptOutcome>;
  refreshQuota?: (account: CandidateAccount, resolvedModel: ResolvedModel) => Promise<void>;
  maxAttempts?: number;
}

export interface SchedulerRunInput {
  request: ChatCompletionRequest;
  accounts: CandidateAccount[];
  config: RoutingConfig;
  signal?: AbortSignal;
  context?: Record<string, unknown>;
}

const VALID_MODES = new Set(["queue", "balanced"]);
const VALID_TIERS = new Set(["ultra-20x", "ultra-5x", "pro", "free"]);
const PROVIDER_ID = "omnigravity";
const ALLOWED_SOURCES = new Set(["magpie", "host", "omnigravity", "plugin"]);
const ALLOWED_BILLING = new Set(["subscription", "plan", "oauth", "quota"]);
const ALLOWED_REGIONS = new Set(["global", "default", "auto", "any"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateRoutingConfig(raw: unknown): RoutingConfig {
  if (!isPlainObject(raw)) {
    throw failure("configuration_unavailable", 500, "配置不可用：调度配置缺失或无法读取 (configuration unavailable)");
  }
  if (typeof raw.mode !== "string" || !VALID_MODES.has(raw.mode)) {
    throw failure("configuration_unavailable", 500, "配置不可用：无效调度模式 (configuration unavailable)");
  }
  const config: RoutingConfig = { mode: raw.mode as RoutingConfig["mode"] };
  if (raw.preferredTier !== undefined) {
    if (typeof raw.preferredTier !== "string" || !VALID_TIERS.has(raw.preferredTier)) {
      throw failure("configuration_unavailable", 500, "配置不可用：无效套餐偏好 (configuration unavailable)");
    }
    config.preferredTier = raw.preferredTier;
  }
  if (raw.fixedAccount !== undefined) {
    if (typeof raw.fixedAccount !== "string" || raw.fixedAccount.trim().length === 0) {
      throw failure("configuration_unavailable", 500, "配置不可用：固定账号无效 (configuration unavailable)");
    }
    config.fixedAccount = raw.fixedAccount;
  }
  if (raw.autoSwitch !== undefined) {
    if (typeof raw.autoSwitch !== "boolean") {
      throw failure("configuration_unavailable", 500, "配置不可用：自动切换设置无效 (configuration unavailable)");
    }
    config.autoSwitch = raw.autoSwitch;
  }
  return config;
}

function tierOfPlan(plan: string | undefined): string | null {
  if (typeof plan !== "string") return null;
  const normalized = plan.trim().toLowerCase().replace(/\s+/g, " ");
  if (["ultra 20x", "ultra-20x", "ultra20x", "g1-ultra-tier"].includes(normalized)) return "ultra-20x";
  if (["ultra 5x", "ultra-5x", "ultra5x", "g1-ultra-lite-tier", "g1-ultra-5x-tier"].includes(normalized)) return "ultra-5x";
  if (["pro", "g1-pro-tier"].includes(normalized)) return "pro";
  if (["free", "free-tier", "g1-free-tier"].includes(normalized)) return "free";
  return null;
}

function inSamePool(account: CandidateAccount): boolean {
  if (account.providerId !== undefined && account.providerId !== PROVIDER_ID) return false;
  if (account.apiKey === true) return false;
  if (account.source !== undefined && !ALLOWED_SOURCES.has(String(account.source))) return false;
  if (account.billingMode !== undefined && !ALLOWED_BILLING.has(String(account.billingMode))) return false;
  if (account.region !== undefined && !ALLOWED_REGIONS.has(String(account.region))) return false;
  return true;
}

function errorMessageFor(code: string): string {
  switch (code) {
    case "invalid_request":
      return "上游拒绝请求 invalid request";
    case "authentication_failed":
      return "上游认证失败 authentication failed";
    case "permission_denied":
      return "上游权限不足 permission denied";
    case "model_unavailable":
      return "上游模型不可用 model unavailable";
    case "policy_rejected":
      return "上游策略拒绝 policy rejected";
    case "rate_limited":
      return "上游限流 upstream rate limited";
    case "project_rate_limited":
      return "项目级共享限流 project rate limited";
    case "upstream_unavailable":
      return "上游服务不可用 upstream unavailable";
    case "upstream_result_unknown":
      return "上游传输结果不明 upstream result unknown";
    default:
      return "上游错误 upstream error";
  }
}

function cancelledError(): PluginError {
  return failure("cancelled", 499, "请求已取消 request cancelled", { category: "cancelled" });
}

function resolveSchedulerModel(
  catalog: Parameters<typeof resolveModelForAccount>[0],
  request: ChatCompletionRequest,
): ResolvedModel {
  return resolveModelForAccount(catalog, {
    model: request.model,
    effort: request.reasoning_effort,
    bodyEffort: request.reasoning_effort,
  });
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
  return false;
}

export class SingleScheduler {
  private readonly deps: SchedulerDeps;
  private balancedCursor = 0;
  private readonly quotaRefreshes = new Map<string, { promise: Promise<void>; at: number }>();

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  async run(input: SchedulerRunInput): Promise<SchedulerResult> {
    let config: RoutingConfig;
    try {
      config = validateRoutingConfig(input.config);
    } catch (error) {
      return { ok: false, error: error as PluginError, attempts: [] };
    }

    if (config.fixedAccount) {
      return this.runFixed(input, config);
    }
    return this.runPool(input, config);
  }

  private async runFixed(input: SchedulerRunInput, config: RoutingConfig): Promise<SchedulerResult> {
    const attempts: SchedulerAttempt[] = [];
    const fixedId = config.fixedAccount as string;
    const account = input.accounts.find((candidate) => candidate.id === fixedId);
    if (!account) {
      return {
        ok: false,
        error: failure("fixed_account_missing", 404, `固定账号不存在 fixed account missing: ${fixedId}`),
        attempts,
      };
    }
    if (!inSamePool(account) || account.enabled === false) {
      return {
        ok: false,
        error: failure("fixed_account_disabled", 403, `固定账号已禁用 fixed account disabled: ${fixedId}`),
        attempts,
      };
    }
    if (account.authorized === false) {
      return {
        ok: false,
        error: failure("fixed_account_unauthorized", 403, `固定账号未授权 fixed account unauthorized: ${fixedId}`),
        attempts,
      };
    }
    const catalog = this.deps.catalogs.get(account.id, account.authVersion);
    if (!catalog) {
      return {
        ok: false,
        error: failure("model_unavailable", 404, `固定账号目录不可用 model unavailable: ${input.request.model}`),
        attempts,
      };
    }
    if (catalog.project !== account.project) {
      return {
        ok: false,
        error: failure("route_configuration_changed", 409, "账号项目与目录不一致 route configuration changed"),
        attempts,
      };
    }
    let resolved: ResolvedModel;
    try {
      resolved = resolveSchedulerModel(catalog, input.request);
    } catch (error) {
      return { ok: false, error: error as PluginError, attempts };
    }
    if (input.signal?.aborted) return { ok: false, error: cancelledError(), attempts };
    let outcome: AttemptOutcome;
    try {
      outcome = await this.deps.generate({
        account,
        resolvedModel: resolved,
        request: input.request,
        attempt: 1,
      });
    } catch (error) {
      if (isAbortLike(error, input.signal)) return { ok: false, error: cancelledError(), attempts };
      if (isPluginError(error)) return { ok: false, error, attempts };
      return {
        ok: false,
        error: failure("upstream_error", 502, "上游错误 upstream error", { category: "upstream" }),
        attempts,
      };
    }
    if (input.signal?.aborted && outcome.kind !== "success") {
      attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: "cancelled" });
      return { ok: false, error: cancelledError(), attempts };
    }
    if (outcome.kind === "success") {
      attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "success" });
      return { ok: true, response: outcome.response, attempts };
    }
    attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: outcome.error?.code ?? "error" });
    const classification = classifyUpstreamFailure({
      status: outcome.status,
      bodyKind: outcome.bodyKind,
      retryAfter: outcome.retryAfter,
      code: outcome.error?.code,
      acceptedBeforeFailure: outcome.acceptedBeforeFailure,
    });
    const now = this.deps.now();
    if (classification.accountScopedRateLimit) {
      const cooldownMs = resolveRateLimitCooldown({ retryAfter: outcome.retryAfter, quotaResetAt: outcome.resetAt, now });
      this.deps.cooldowns.set({
        accountId: account.id,
        authVersion: account.authVersion,
        model: resolved.upstreamModel,
        until: now + cooldownMs,
        code: "rate_limited",
      });
      return {
        ok: false,
        error: failure("rate_limited", 429, "上游账号限流 upstream rate limited", {
          category: "rate_limit",
          retryAfter: Math.ceil(cooldownMs / 1000),
        }),
        attempts,
      };
    }
    return {
      ok: false,
      error: failure(
        classification.code,
        outcome.status && outcome.status > 0 ? outcome.status : 502,
        errorMessageFor(classification.code),
        { category: classification.category },
      ),
      attempts,
    };
  }

  private async runPool(input: SchedulerRunInput, config: RoutingConfig): Promise<SchedulerResult> {
    const attempts: SchedulerAttempt[] = [];
    const snapshot = input.accounts.map((account) => ({
      ref: account,
      id: account.id,
      authVersion: account.authVersion,
      project: account.project,
      plan: account.plan,
      credentialRef: account.credentialRef,
      enabled: account.enabled,
      authorized: account.authorized,
    }));
    const rawConfig = input.config as unknown as Record<string, unknown>;
    const configSnapshot = {
      mode: rawConfig?.mode,
      preferredTier: rawConfig?.preferredTier,
      fixedAccount: rawConfig?.fixedAccount,
      autoSwitch: rawConfig?.autoSwitch,
    };
    const configChanged = (): boolean =>
      snapshot.some(
        (item) =>
          item.ref.id !== item.id ||
          item.ref.authVersion !== item.authVersion ||
          item.ref.project !== item.project ||
          item.ref.plan !== item.plan ||
          item.ref.credentialRef !== item.credentialRef ||
          item.ref.enabled !== item.enabled ||
          item.ref.authorized !== item.authorized,
      ) ||
      rawConfig?.mode !== configSnapshot.mode ||
      rawConfig?.preferredTier !== configSnapshot.preferredTier ||
      rawConfig?.fixedAccount !== configSnapshot.fixedAccount ||
      rawConfig?.autoSwitch !== configSnapshot.autoSwitch;

    const seen = new Set<string>();
    const pool: CandidateAccount[] = [];
    for (const account of input.accounts) {
      if (seen.has(account.id)) continue;
      seen.add(account.id);
      if (!inSamePool(account)) continue;
      if (account.enabled === false || account.authorized === false) continue;
      pool.push(account);
    }
    if (pool.length === 0) {
      return {
        ok: false,
        error: failure("no_accounts_available", 503, "没有可用账号 no accounts available"),
        attempts,
      };
    }

    const now = this.deps.now();
    interface Eligible {
      account: CandidateAccount;
      resolved: ResolvedModel;
    }
    const eligible: Eligible[] = [];
    let modelError: PluginError | undefined;
    const coolingWaits: number[] = [];
    const quotaBlocked: Array<{ until: number }> = [];

    for (const account of pool) {
      const catalog = this.deps.catalogs.get(account.id, account.authVersion);
      if (!catalog) {
        if (!modelError) modelError = failure("catalog_unavailable", 404, `模型目录不可用 catalog unavailable: ${account.id}`);
        continue;
      }
      if (catalog.project !== account.project) {
        if (!modelError) modelError = failure("route_configuration_changed", 409, "账号项目与目录不一致 route configuration changed");
        continue;
      }
      let resolved: ResolvedModel;
      try {
        resolved = resolveSchedulerModel(catalog, input.request);
      } catch (error) {
        if (!modelError && isPluginError(error)) modelError = error;
        continue;
      }
      const quotaBlock = this.deps.quotas.blockedUntil(account.id, account.authVersion, resolved.upstreamModel, now);
      if (quotaBlock.blocked) {
        quotaBlocked.push({ until: quotaBlock.until ?? now });
        continue;
      }
      const waitMs = this.deps.cooldowns.wait(account.id, account.authVersion, resolved.upstreamModel, now);
      if (waitMs > 0) {
        coolingWaits.push(waitMs);
        continue;
      }
      eligible.push({ account, resolved });
    }

    if (eligible.length === 0) {
      if (coolingWaits.length > 0) {
        const minWait = Math.min(...coolingWaits);
        return {
          ok: false,
          error: failure("account_pool_cooling", 429, "账号池冷却中 account pool cooling", {
            category: "rate_limit",
            retryAfter: Math.max(1, Math.ceil(minWait / 1000)),
          }),
          attempts,
        };
      }
      if (quotaBlocked.length > 0) {
        return {
          ok: false,
          error: failure("account_pool_exhausted", 429, "账号额度已耗尽 account pool exhausted", { category: "rate_limit" }),
          attempts,
        };
      }
      if (modelError) return { ok: false, error: modelError, attempts };
      return {
        ok: false,
        error: failure("no_accounts_available", 503, "没有可用账号 no accounts available"),
        attempts,
      };
    }

    let primary = eligible;
    let secondary: Eligible[] = [];
    if (config.preferredTier) {
      const preferred = eligible.filter((item) => tierOfPlan(item.account.plan) === config.preferredTier);
      if (preferred.length > 0) {
        primary = preferred;
        secondary = eligible.filter((item) => !preferred.includes(item));
      }
    }

    let ordered: Eligible[];
    if (config.mode === "balanced") {
      const start = this.balancedCursor % primary.length;
      this.balancedCursor += 1;
      ordered = [...primary.slice(start), ...primary.slice(0, start), ...secondary];
    } else {
      ordered = [...primary, ...secondary];
    }

    const maxAttempts =
      config.autoSwitch === false
        ? 1
        : Math.max(1, Math.min(this.deps.maxAttempts ?? 3, 3));
    let lastError: PluginError | undefined;

    for (const item of ordered) {
      if (attempts.length >= maxAttempts) break;
      if (input.signal?.aborted) {
        return { ok: false, error: cancelledError(), attempts };
      }
      if (attempts.length > 0 && configChanged()) {
        return {
          ok: false,
          error: failure("route_configuration_changed", 409, "配置或授权已变化 route configuration changed"),
          attempts,
        };
      }
      const account = item.account;
      const resolved = item.resolved;
      const attemptNow = this.deps.now();
      let outcome: AttemptOutcome;
      try {
        outcome = await this.deps.generate({
          account,
          resolvedModel: resolved,
          request: input.request,
          attempt: attempts.length + 1,
        });
      } catch (error) {
        if (isAbortLike(error, input.signal)) {
          attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: "cancelled" });
          return { ok: false, error: cancelledError(), attempts };
        }
        if (isPluginError(error)) {
          attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: error.code });
          return { ok: false, error, attempts };
        }
        attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: "upstream_error" });
        return {
          ok: false,
          error: failure("upstream_error", 502, "上游错误 upstream error", { category: "upstream" }),
          attempts,
        };
      }

      if (input.signal?.aborted) {
        attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: "cancelled" });
        return { ok: false, error: cancelledError(), attempts };
      }

      if (outcome.kind === "success") {
        attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "success" });
        return { ok: true, response: outcome.response, attempts };
      }

      const classification = classifyUpstreamFailure({
        status: outcome.status,
        bodyKind: outcome.bodyKind,
        retryAfter: outcome.retryAfter,
        code: outcome.error?.code,
        acceptedBeforeFailure: outcome.acceptedBeforeFailure,
      });

      if (classification.accountScopedRateLimit) {
        const cooldownMs = resolveRateLimitCooldown({
          retryAfter: outcome.retryAfter,
          quotaResetAt: outcome.resetAt,
          now: attemptNow,
        });
        this.deps.cooldowns.set({
          accountId: account.id,
          authVersion: account.authVersion,
          model: resolved.upstreamModel,
          until: attemptNow + cooldownMs,
          code: "rate_limited",
        });
        if (this.deps.refreshQuota) {
          const refreshKey = `${account.id}|${account.authVersion}|${resolved.upstreamModel}`;
          const existing = this.quotaRefreshes.get(refreshKey);
          if (!existing || (existing.at !== attemptNow && attemptNow - existing.at >= 1000)) {
            const refreshPromise = Promise.resolve()
              .then(() => this.deps.refreshQuota?.(account, resolved))
              .then(() => undefined)
              .catch(() => undefined);
            this.quotaRefreshes.set(refreshKey, { promise: refreshPromise, at: attemptNow });
            await refreshPromise;
          } else if (existing.promise) {
            await existing.promise;
          }
        }
        const error = failure(outcome.error?.code ?? "rate_limited", 429, "上游账号限流 upstream rate limited", {
          category: "rate_limit",
          retryAfter: Math.ceil(cooldownMs / 1000),
        });
        lastError = error;
        attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: error.code });
        continue;
      }

      const retryAfterMs =
        classification.code === "rate_limited" || classification.code === "project_rate_limited"
          ? parseRetryAfter(outcome.retryAfter, attemptNow)
          : null;
      const error = failure(
        classification.code,
        outcome.status && outcome.status > 0 ? outcome.status : 502,
        errorMessageFor(classification.code),
        {
          category: classification.category,
          ...(retryAfterMs !== null ? { retryAfter: Math.ceil(retryAfterMs / 1000) } : {}),
        },
      );
      attempts.push({ accountId: account.id, authVersion: account.authVersion, upstreamModel: resolved.upstreamModel, outcome: "error", code: error.code });
      return { ok: false, error, attempts };
    }

    if (lastError) return { ok: false, error: lastError, attempts };
    return {
      ok: false,
      error: failure("no_accounts_available", 503, "没有可用账号 no accounts available"),
      attempts,
    };
  }
}
