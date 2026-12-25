import { PROVIDER_ID, PROVIDER_API, buildProviderConfigEntry, normalizePluginSettings } from "./config";
import type { PluginSettings } from "./config";
import { failure, isPluginError } from "./errors";
import type { PluginError } from "./errors";
import { resolveRuntime } from "./runtime";
import type { ResolvedRuntime, RuntimeDeps } from "./runtime";
import { createCredentialVault } from "./auth/credentials";
import type { CredentialVault } from "./auth/credentials";
import { AccountRegistry } from "./auth/accounts";
import { startLoopbackAuthorization, refreshOAuthToken, planForTier } from "./auth/oauth";
import type { AuthorizedRecord, ExistingAuthorization } from "./auth/oauth";
import { REQUIRED_SCOPES } from "./auth/permissions";
import { CatalogStore } from "./models/catalog";
import { resolveModelForAccount } from "./models/naming";
import { groupForModel, QuotaStore, toUsageResult } from "./quota/quota";
import { CooldownStore } from "./routing/cooldown";
import { parseRetryAfter } from "./routing/retry_after";
import { inspectHostCompatibility } from "./host/contract";
import { SignatureStore, conversationKeyForMessages } from "./inference/tools";
import type { ToolCallInput } from "./inference/tools";
import { buildGenerateRequest, validateChatRequest } from "./inference/request";
import {
  preflightUpstreamSse,
  transformUpstreamJsonToChat,
  transformUpstreamToChatSse,
} from "./inference/stream";
import type {
  AuthRecord,
  AuthorizationSession,
  ChatCompletionRequest,
  HostCapabilities,
  HostCompatibility,
  ModelEntry,
  PluginHooks,
  ProviderConfig,
  ProviderConfigEntry,
  QuotaSnapshot,
  SecretRecord,
  UsageOptions,
  UsageResult,
} from "./types";

export interface MagpieClient {
  auth?: {
    set?: (input: { path: { id: string }; body: Record<string, unknown> }) => Promise<unknown>;
    get?: (input: { path: { id: string } }) => Promise<unknown>;
  };
  [key: string]: unknown;
}

export interface MagpiePluginInput {
  client?: MagpieClient;
  magpie?: Record<string, unknown>;
  runtime?: RuntimeDeps;
  [key: string]: unknown;
}

const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const SIGNATURE_TTL_MS = 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function authAccountId(auth: AuthRecord): string {
  return (typeof auth.accountId === "string" && auth.accountId) || (typeof auth.subject === "string" && auth.subject) || "";
}

function authVersionOf(auth: AuthRecord): string {
  return typeof auth.authVersion === "string" && auth.authVersion.length > 0 ? auth.authVersion : "v1";
}

function accountKeyOf(auth: AuthRecord): string {
  return `${authAccountId(auth)}@${authVersionOf(auth)}`;
}

function projectOf(auth: AuthRecord): string {
  return typeof auth.project === "string" ? auth.project : "";
}

function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message, code, type: code } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function toPluginFailure(error: unknown): PluginError {
  if (isPluginError(error)) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return failure("cancelled", 499, "请求已取消 request cancelled", { category: "cancelled" });
  }
  return failure("internal_error", 500, "内部错误 internal error");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function defaultCapabilities(): HostCapabilities {
  return {
    version: "0.1.7582",
    providerEnabled: true,
    hooks: {
      config: true,
      authMethods: true,
      authRefresh: true,
      authUsage: true,
      authLoader: true,
      providerModels: true,
      loopbackPaste: true,
    },
    quotaQuery: "allowed",
    routing: {
      queue: true,
      balanced: true,
      preferredTier: true,
      fixedAccount: true,
      maxAttempts: 3,
      retryClassification: true,
    },
  };
}

interface Deadline {
  signal: AbortSignal;
  promise: Promise<never>;
  timedOut: () => boolean;
  cleanup: () => void;
}

function createDeadline(ms: number, external?: AbortSignal): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  let rejectDeadline: ((reason: unknown) => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (ms > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline?.(new DOMException("The operation timed out", "TimeoutError"));
    }, ms);
  }
  const onAbort = () => {
    controller.abort();
    rejectDeadline?.(new DOMException("The operation was aborted", "AbortError"));
  };
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    promise,
    timedOut: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

async function transportWithDeadline(
  runtime: ResolvedRuntime,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const deadline = createDeadline(timeoutMs, externalSignal);
  try {
    return await Promise.race([runtime.transport(url, { ...init, signal: deadline.signal, redirect: "manual" }), deadline.promise]);
  } catch (error) {
    if (deadline.timedOut()) {
      throw failure("upstream_timeout", 504, "上游请求超时 upstream request timed out", { category: "upstream" });
    }
    if (externalSignal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    throw error;
  } finally {
    deadline.cleanup();
  }
}

interface JsonFetchResult {
  ok: boolean;
  status: number;
  json?: unknown;
}

async function fetchJsonWithDeadline(
  runtime: ResolvedRuntime,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<JsonFetchResult> {
  if (externalSignal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
  const deadline = createDeadline(timeoutMs, externalSignal);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await Promise.race([
      runtime.transport(url, { ...init, signal: deadline.signal, redirect: "manual" }),
      deadline.promise,
    ]);
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    if (!response.body) {
      throw failure("invalid_response", 502, "响应无效 invalid response");
    }
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline.promise]);
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw failure("invalid_response", 502, "响应过大 response too large");
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    } catch {
      throw failure("invalid_response", 502, "响应无效 invalid response");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw failure("invalid_response", 502, "响应无效 invalid response");
    }
    return { ok: true, status: response.status, json };
  } catch (error) {
    if (deadline.timedOut()) {
      await reader?.cancel().catch(() => undefined);
      throw new DOMException("The operation timed out", "TimeoutError");
    }
    if (externalSignal?.aborted) {
      await reader?.cancel().catch(() => undefined);
      throw new DOMException("The operation was aborted", "AbortError");
    }
    throw error;
  } finally {
    deadline.cleanup();
  }
}

async function buildUpstreamErrorResponse(upstream: Response, now: number): Promise<Response> {
  const status = upstream.status;
  if (status >= 300 && status < 400) {
    return errorResponse(502, "invalid_upstream_response", "上游重定向被拒绝 upstream redirect rejected");
  }
  let text = "";
  try {
    text = await upstream.text();
  } catch {
    text = "";
  }
  let code = "upstream_error";
  let message = "上游错误 upstream error";
  let retryAfter: string | undefined;
  if (status === 429) {
    if (/exhausted your capacity|quota will reset after/i.test(text)) {
      code = "account_rate_limited";
      message = "上游账号限流 upstream account rate limited";
      const rawHeader = upstream.headers.get("retry-after");
      const parsed = parseRetryAfter(rawHeader, now);
      if (parsed !== null) retryAfter = String(Math.max(1, Math.ceil(parsed / 1000)));
    } else if (/quota exceeded for quota metric|shared project|project quota|project_rate/i.test(text)) {
      code = "project_rate_limited";
      message = "项目级共享限流 project rate limited";
    } else {
      code = "upstream_rate_limited";
      message = "上游限流 upstream rate limited";
    }
  } else if (status === 400) {
    if (/safety|policy|blocklist|recitation|prohibited|spii/i.test(text)) {
      code = "policy_rejected";
      message = "上游策略拒绝 policy rejected";
    } else {
      code = "invalid_request";
      message = "上游拒绝请求 invalid request";
    }
  } else if (status === 401) {
    code = "authentication_failed";
    message = "上游认证失败 authentication failed";
  } else if (status === 403) {
    code = "permission_denied";
    message = "上游权限不足 permission denied";
  } else if (status === 404) {
    code = "model_unavailable";
    message = "上游模型不可用 model unavailable";
  } else if (status >= 500) {
    code = "upstream_unavailable";
    message = "上游服务不可用 upstream unavailable";
  }
  return errorResponse(status >= 400 ? status : 502, code, message, retryAfter ? { "retry-after": retryAfter } : {});
}

interface AccountMeta {
  authVersion: string;
  credentialRef: string;
}

interface SubjectGeneration {
  accountId: string;
  authVersion: string;
  credentialRef: string;
}

interface PendingRefresh {
  secret: SecretRecord;
  expiresAt: number;
}

export const OmniGravityPlugin = async (input: MagpiePluginInput = {}, options?: unknown): Promise<PluginHooks> => {
  const runtime = resolveRuntime(input.runtime ?? {});
  let configError: PluginError | undefined;
  let settings: PluginSettings = {};
  try {
    let rawSettings: unknown = options ?? {};
    const magpie = input.magpie as Record<string, unknown> | undefined;
    if (magpie && typeof magpie.options === "function") {
      rawSettings = (magpie.options as (provider: string) => unknown)(PROVIDER_ID);
    } else if (magpie && typeof magpie.option === "function") {
      rawSettings = options ?? {};
    }
    settings = normalizePluginSettings(rawSettings ?? {});
  } catch (error) {
    configError = isPluginError(error)
      ? error
      : failure("configuration_unavailable", 500, "配置不可用 configuration unavailable");
  }
  if (settings.oauthTimeoutMs !== undefined) runtime.oauthTimeoutMs = settings.oauthTimeoutMs;
  const magpieRecord = input.magpie as Record<string, unknown> | undefined;
  const hostOverride = runtime.host;
  const baseCapabilities = defaultCapabilities();
  const capabilities: HostCapabilities =
    (magpieRecord?.hostCapabilities as HostCapabilities | undefined) ??
    (hostOverride
      ? {
          ...baseCapabilities,
          ...hostOverride,
          hooks: { ...baseCapabilities.hooks, ...(hostOverride.hooks ?? {}) },
          routing: { ...baseCapabilities.routing, ...(hostOverride.routing ?? {}) },
        }
      : baseCapabilities);
  const compatibility: HostCompatibility = inspectHostCompatibility(capabilities);
  let hostBlockerError: PluginError | undefined;
  if (!compatibility.compatible) {
    hostBlockerError = failure(
      "host_incompatible",
      501,
      `宿主不兼容 host incompatible blocked: ${compatibility.blockers.map((item) => item.code).join(", ")}`,
      { blockers: compatibility.blockers.map((item) => `${item.code}:${item.capability}`) },
    );
  }

  const vault: CredentialVault = createCredentialVault(runtime.secretStore);
  const catalogs = new CatalogStore();
  const quotas = new QuotaStore();
  const cooldowns = new CooldownStore();
  const signatures = new SignatureStore();
  const registry = new AccountRegistry();
  const invalidated = new Set<string>();
  const invalidatedRefs = new Set<string>();
  const accountMeta = new Map<string, AccountMeta>();
  const subjectGenerations = new Map<string, SubjectGeneration>();
  const refreshInFlight = new Map<string, Promise<Partial<AuthRecord> | undefined>>();
  const pendingRefreshes = new Map<string, PendingRefresh>();
  const applyInFlight = new Map<string, Promise<SecretRecord>>();
  let activeSession: AuthorizationSession | undefined;

  const checkReady = (): void => {
    if (configError) throw configError;
    if (hostBlockerError) throw hostBlockerError;
  };

  const ensureAppAuthorized = (): void => {
    const app = runtime.oauthApp;
    if (!app || app.approved !== true || app.internalApiPermitted !== true) {
      throw failure(
        "authorization_blocked",
        403,
        "缺少云端应用授权许可：尚未确认独立 OAuth 应用与内部接口许可 (cloud app authorization permission)",
        {
          blockers: [
            "oauth_app_not_approved: 缺少获准的独立 OAuth 应用许可 (cloud app approval)",
            "internal_api_not_permitted: 缺少内部接口许可 (internal API permission)",
          ],
        },
      );
    }
    const scopes = app.scopes && app.scopes.length > 0 ? app.scopes : REQUIRED_SCOPES;
    const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      throw failure(
        "authorization_blocked",
        403,
        `缺少所需权限 scope/cloud-platform (permission): ${missing.join(" ")}`,
        { blockers: missing.map((scope) => `scope_missing:${scope}`) },
      );
    }
  };

  const validateAuthRecord = (auth: AuthRecord): void => {
    if (!auth || typeof auth !== "object") {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    }
    if (typeof auth.subject !== "string" || auth.subject.trim().length === 0) {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record (subject)");
    }
    if (typeof auth.project !== "string" || auth.project.trim().length === 0) {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record (project)");
    }
    if (typeof auth.credentialRef !== "string" || auth.credentialRef.length === 0) {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record (credentialRef)");
    }
    if (typeof auth.authVersion !== "string" || auth.authVersion.length === 0) {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record (authVersion)");
    }
    const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
    const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      throw failure("scope_mismatch", 403, `缺少所需权限 scope/cloud-platform (permission): ${missing.join(" ")}`);
    }
    if (typeof auth.expires !== "number" || !Number.isFinite(auth.expires)) {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record (expires)");
    }
  };

  const invalidateAccountState = (accountId: string): void => {
    catalogs.invalidate(accountId);
    quotas.invalidate(accountId);
    cooldowns.clear(accountId);
    signatures.invalidateAccount(accountId);
  };

  const isInvalidated = (auth: AuthRecord): boolean => {
    const id = authAccountId(auth);
    const version = authVersionOf(auth);
    if (invalidated.has(`${id}|${version}`)) return true;
    if (typeof auth.credentialRef === "string" && invalidatedRefs.has(auth.credentialRef)) return true;
    return false;
  };

  const markInvalidated = (auth: AuthRecord): void => {
    const id = authAccountId(auth);
    const version = authVersionOf(auth);
    invalidated.add(`${id}|${version}`);
    if (typeof auth.credentialRef === "string") invalidatedRefs.add(auth.credentialRef);
  };

  const noteAuth = (auth: AuthRecord): { accountId: string; authVersion: string; subject: string } => {
    const accountId = authAccountId(auth);
    const authVersion = authVersionOf(auth);
    const credentialRef = typeof auth.credentialRef === "string" ? auth.credentialRef : "";
    const subject = typeof auth.subject === "string" ? auth.subject : "";
    const meta = accountMeta.get(accountId);
    if (meta && (meta.authVersion !== authVersion || meta.credentialRef !== credentialRef)) {
      invalidateAccountState(accountId);
    }
    accountMeta.set(accountId, { authVersion, credentialRef });
    if (subject) {
      const previous = subjectGenerations.get(subject);
      if (!previous || previous.authVersion !== authVersion || previous.credentialRef !== credentialRef) {
        subjectGenerations.set(subject, { accountId, authVersion, credentialRef });
      }
    }
    return { accountId, authVersion, subject };
  };

  const requireSecret = async (auth: AuthRecord): Promise<SecretRecord> => {
    const accountId = authAccountId(auth);
    const secret = await vault.load(auth.credentialRef);
    if (!secret || typeof secret.accessToken !== "string" || secret.accessToken.length === 0) {
      invalidateAccountState(accountId);
      markInvalidated(auth);
      throw failure("account_removed", 404, "账号凭据不存在或已退出 account credential missing");
    }
    return secret;
  };

  const loadCurrentSecret = async (auth: AuthRecord): Promise<SecretRecord> => {
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    if (auth.expires <= runtime.now()) {
      throw failure("sign_in_expired", 401, "凭据已过期 expired credential；请重新授权", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const key = `${auth.credentialRef}|${authVersion}`;
    const applying = applyInFlight.get(key);
    if (applying) return applying;
    const pending = pendingRefreshes.get(key);
    if (!pending) return requireSecret(auth);
    const applyPromise = (async (): Promise<SecretRecord> => {
      try {
        const meta = accountMeta.get(accountId);
        if (isInvalidated(auth) || (meta && (meta.authVersion !== authVersion || meta.credentialRef !== auth.credentialRef))) {
          return await requireSecret(auth);
        }
        const updated = await vault.updateIfVersion(auth.credentialRef, authVersion, pending.secret);
        pendingRefreshes.delete(key);
        if (updated) return pending.secret;
        return await requireSecret(auth);
      } finally {
        applyInFlight.delete(key);
      }
    })();
    applyInFlight.set(key, applyPromise);
    return applyPromise;
  };

  const fetchCatalog = async (
    account: { id: string; project: string; authVersion: string },
    secret: SecretRecord,
    fetchOptions: { force?: boolean; signal?: AbortSignal; now?: number } = {},
  ) => {
    const fetchRaw = async (): Promise<unknown> => {
      const timeoutMs = settings.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
      let result: JsonFetchResult;
      try {
        result = await fetchJsonWithDeadline(
          runtime,
          `${runtime.endpoints.inference}/v1internal:fetchAvailableModels`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${secret.accessToken}`,
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify({ project: account.project }),
          },
          timeoutMs,
          fetchOptions.signal,
        );
      } catch (error) {
        if (isTimeoutError(error) || isAbortError(error)) throw error;
        throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
      }
      if (!result.ok) throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
      if (result.json === undefined) throw failure("invalid_response", 502, "模型目录无效 invalid catalog");
      return result.json;
    };
    return catalogs.refresh(
      { id: account.id, project: account.project, authVersion: account.authVersion },
      fetchRaw,
      { force: fetchOptions.force, signal: fetchOptions.signal, now: fetchOptions.now ?? runtime.now() },
    );
  };

  const buildUsageResult = (
    snapshot: QuotaSnapshot,
    auth: AuthRecord,
    accountId: string,
    authVersion: string,
  ): UsageResult => {
    const catalog = catalogs.get(accountId, authVersion);
    const modelsByGroup: Record<string, string[]> = {};
    if (catalog) {
      for (const modelId of Object.keys(catalog.routable)) {
        const groupName = groupForModel(modelId, snapshot.groups);
        if (!groupName) continue;
        if (!modelsByGroup[groupName]) modelsByGroup[groupName] = [];
        if (!modelsByGroup[groupName].includes(modelId)) modelsByGroup[groupName].push(modelId);
      }
    }
    return {
      ...toUsageResult(snapshot, {
        plan: auth.plan ?? planForTier(auth.tier),
        user: auth.email,
        now: runtime.now(),
        modelsByGroup,
      }),
      stale: snapshot.stale,
      fetchedAt: snapshot.fetchedAt,
    };
  };

  const refreshAuth = async (auth: AuthRecord, _provider?: string): Promise<Partial<AuthRecord> | undefined> => {
    checkReady();
    if (!auth || typeof auth !== "object") {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    }
    ensureAppAuthorized();
    validateAuthRecord(auth);
    const accountId = authAccountId(auth);
    const version = authVersionOf(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    noteAuth(auth);
    const key = `${auth.credentialRef}|${version}`;
    const inFlight = refreshInFlight.get(key);
    if (inFlight) return inFlight;
    const promise = (async (): Promise<Partial<AuthRecord> | undefined> => {
      const app = runtime.oauthApp;
      if (!app || app.approved !== true || app.internalApiPermitted !== true) {
        throw failure("authorization_blocked", 403, "缺少云端应用授权许可 (cloud app authorization permission)");
      }
      const secret = await vault.load(auth.credentialRef);
      if (!secret) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("account_removed", 404, "账号凭据不存在或已退出 account credential missing");
      }
      if (typeof secret.refreshToken !== "string" || secret.refreshToken.length === 0) {
        markInvalidated(auth);
        throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
      }
      let token;
      try {
        token = await refreshOAuthToken({
          runtime,
          refreshToken: secret.refreshToken,
          clientId: app.clientId,
          clientSecret: app.clientSecret,
        });
      } catch (error) {
        if (isPluginError(error) && error.signIn === "expired") {
          markInvalidated(auth);
        }
        throw error;
      }
      const meta = accountMeta.get(accountId);
      const generation = auth.subject ? subjectGenerations.get(auth.subject) : undefined;
      if (
        isInvalidated(auth) ||
        (meta && (meta.authVersion !== version || meta.credentialRef !== auth.credentialRef)) ||
        (generation && (generation.authVersion !== version || generation.credentialRef !== auth.credentialRef))
      ) {
        return undefined;
      }
      const updatedSecret: SecretRecord = {
        ...secret,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? secret.refreshToken,
        expiresAt: token.expiresAt,
      };
      pendingRefreshes.set(key, { secret: updatedSecret, expiresAt: token.expiresAt });
      const binding = await registry.get(accountId);
      if (binding) {
        await registry.register({ ...binding, expires: token.expiresAt });
      }
      return { expires: token.expiresAt };
    })();
    refreshInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      refreshInFlight.delete(key);
    }
  };

  const configHook = async (cfg: ProviderConfig): Promise<void> => {
    if (configError) throw configError;
    if (hostBlockerError) throw hostBlockerError;
    if (!cfg || typeof cfg !== "object") return;
    if (!cfg.provider || typeof cfg.provider !== "object") {
      (cfg as { provider: Record<string, ProviderConfigEntry> }).provider = {};
    }
    cfg.provider[PROVIDER_ID] = buildProviderConfigEntry({});
  };

  const authorize = async (
    inputs: Record<string, unknown> = {},
    ctx?: { signal?: AbortSignal; account?: AuthRecord },
  ): Promise<AuthorizationSession> => {
    checkReady();
    ensureAppAuthorized();
    const previous = activeSession;
    if (previous) {
      try {
        await previous.cancel?.("replaced");
      } catch {
        // previous session cleanup is best-effort
      }
    }
    const existing = ctx?.account;
    const existingAccount: ExistingAuthorization | undefined = existing
      ? {
          subject: typeof existing.subject === "string" ? existing.subject : undefined,
          authVersion: existing.authVersion,
          credentialRef: existing.credentialRef,
          accountId: authAccountId(existing),
        }
      : undefined;
    const session = await startLoopbackAuthorization({
      runtime,
      inputs,
      signal: ctx?.signal,
      existingAccount,
      resolveExisting: (subject) => {
        const known = subjectGenerations.get(subject);
        return known ? { ...known } : undefined;
      },
      beforePersist: async (record: AuthorizedRecord) => {
        const setter = input.client?.auth?.set;
        if (typeof setter !== "function") return;
        try {
          await setter({
            path: { id: record.accountId ?? record.subject },
            body: {
              type: "oauth",
              credentialRef: record.credentialRef,
              expires: record.expires,
              subject: record.subject,
              email: record.email,
              project: record.project,
              plan: record.plan,
              tier: record.tier,
              authVersion: record.authVersion,
              scopes: record.scopes,
              accountId: record.accountId ?? record.subject,
            },
          });
        } catch {
          throw failure(
            "auth_store_write_failed",
            503,
            "宿主认证存储拒绝写入 (auth store write refused; 保存凭据失败)",
          );
        }
      },
      onAuthorized: async (record: AuthorizedRecord) => {
        const oldGen = subjectGenerations.get(record.subject);
        const oldAccountId = oldGen?.accountId ?? record.accountId;
        if (oldGen) {
          invalidated.add(`${oldAccountId}|${oldGen.authVersion}`);
          invalidatedRefs.add(oldGen.credentialRef);
          invalidateAccountState(oldAccountId);
        }
        if (oldAccountId && oldAccountId !== record.accountId) invalidateAccountState(oldAccountId);
        invalidateAccountState(record.accountId);
        for (const pendingKey of Array.from(pendingRefreshes.keys())) {
          if (
            (oldGen && pendingKey.startsWith(`${oldGen.credentialRef}|`)) ||
            pendingKey.startsWith(`${record.credentialRef}|`)
          ) {
            pendingRefreshes.delete(pendingKey);
          }
        }
        subjectGenerations.set(record.subject, {
          accountId: record.accountId,
          authVersion: record.authVersion,
          credentialRef: record.credentialRef,
        });
        accountMeta.set(record.accountId, {
          authVersion: record.authVersion,
          credentialRef: record.credentialRef,
        });
        if (oldGen && oldGen.credentialRef && oldGen.credentialRef !== record.credentialRef) {
          try {
            await vault.remove(oldGen.credentialRef);
          } catch {
            // old credential cleanup is best-effort
          }
        }
      },
    });
    activeSession = session;
    return session;
  };

  const modelsHook = async (
    _p: ProviderConfigEntry,
    ctx: { auth: AuthRecord; refresh?: boolean; signal?: AbortSignal },
  ): Promise<Record<string, ModelEntry>> => {
    checkReady();
    ensureAppAuthorized();
    const auth = ctx?.auth;
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const secret = await loadCurrentSecret(auth);
    await fetchCatalog(
      { id: accountId, project: projectOf(auth), authVersion },
      secret,
      { force: ctx.refresh === true, signal: ctx.signal, now: runtime.now() },
    );
    return catalogs.publishForAccount(accountId, authVersion);
  };

  const usageHook = async (
    getAuth: () => Promise<AuthRecord>,
    _info?: unknown,
    usageOptions: UsageOptions = {},
  ): Promise<UsageResult> => {
    if (configError) throw configError;
    const asked = usageOptions?.asked === true || usageOptions?.usageCmdOnly === true;
    if (hostBlockerError) {
      const onlyQuotaForbidden =
        compatibility.blockers.length === 1 && compatibility.blockers[0].code === "quota_query_forbidden";
      if (asked && onlyQuotaForbidden) {
        const auth = await getAuth();
        return {
          plan: auth?.plan ?? planForTier(auth?.tier),
          user: auth?.email,
          windows: [],
          notRead: true,
          error: "宿主不兼容：禁止额度查询 quota query forbidden (host_incompatible)",
        };
      }
      throw hostBlockerError;
    }
    ensureAppAuthorized();
    const auth = await getAuth();
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const quotaMode = capabilities.quotaQuery ?? "allowed";
    const settingsAllow = settings.allowQuotaAutoRead !== false;
    const allowFetch = asked ? quotaMode !== "forbidden" : quotaMode === "allowed" && settingsAllow;
    if (!allowFetch) {
      const cached = quotas.get(accountId, authVersion);
      if (cached) return buildUsageResult(cached, auth, accountId, authVersion);
      return {
        plan: auth.plan ?? planForTier(auth.tier),
        user: auth.email,
        windows: [],
        notRead: true,
        error: "未允许自动读取额度，请由用户主动查询 (quota auto read not permitted)",
      };
    }
    const secret = await loadCurrentSecret(auth);
    const fetchRaw = async (): Promise<unknown> => {
      const timeoutMs = settings.quotaTimeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
      let result: JsonFetchResult;
      try {
        result = await fetchJsonWithDeadline(
          runtime,
          `${runtime.endpoints.inference}/v1internal:retrieveUserQuotaSummary`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${secret.accessToken}`,
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify({ project: projectOf(auth) }),
          },
          timeoutMs,
          usageOptions.signal,
        );
      } catch (error) {
        if (isTimeoutError(error) || isAbortError(error)) throw error;
        throw failure("quota_unavailable", 503, "额度查询失败 quota unavailable");
      }
      if (!result.ok) throw failure("quota_unavailable", 503, "额度查询失败 quota unavailable");
      if (result.json === undefined) throw failure("invalid_response", 502, "额度响应无效 invalid quota response");
      return result.json;
    };
    let snapshot: QuotaSnapshot;
    try {
      snapshot = await quotas.refresh(
        { id: accountId, authVersion },
        fetchRaw,
        { now: runtime.now(), allowAuto: true, signal: usageOptions.signal },
      );
    } catch (error) {
      const cached = quotas.get(accountId, authVersion);
      if (cached) return buildUsageResult(cached, auth, accountId, authVersion);
      throw toPluginFailure(error);
    }
    return buildUsageResult(snapshot, auth, accountId, authVersion);
  };

  const loaderHook = async (getAuth: () => Promise<AuthRecord>, _provider?: unknown) => {
    if (configError) throw configError;
    if (hostBlockerError) throw hostBlockerError;
    ensureAppAuthorized();
    try {
      const initial = await getAuth();
      if (initial && typeof input.client?.auth?.get === "function") {
        const accountId = authAccountId(initial);
        if (accountMeta.has(accountId)) {
          let hostAuth: unknown;
          try {
            hostAuth = await input.client.auth.get({ path: { id: accountId } });
          } catch {
            hostAuth = undefined;
          }
          if (!hostAuth) {
            invalidateAccountState(accountId);
            markInvalidated(initial);
            throw failure("account_removed", 404, "账号已退出或凭据已移除 account removed");
          }
          const current = hostAuth as AuthRecord;
          if (
            current.subject !== initial.subject ||
            current.authVersion !== initial.authVersion ||
            current.credentialRef !== initial.credentialRef
          ) {
            invalidateAccountState(accountId);
            markInvalidated(initial);
            throw failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
          }
        }
      }
    } catch (error) {
      if (isPluginError(error) && (error.code === "account_removed" || error.code === "auth_changed")) {
        throw error;
      }
    }

    const fetchFn = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      checkReady();
      ensureAppAuthorized();
      const auth = await getAuth();
      validateAuthRecord(auth);
      if (isInvalidated(auth)) {
        throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
      }
      const { accountId, authVersion } = noteAuth(auth);
      const meta = accountMeta.get(accountId);
      if (meta && (meta.authVersion !== authVersion || meta.credentialRef !== auth.credentialRef)) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
      }
      const secret = await loadCurrentSecret(auth);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      let request: ChatCompletionRequest;
      try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return errorResponse(400, "invalid_request", "请求体无效 invalid request body");
        }
        request = parsed as ChatCompletionRequest;
      } catch {
        return errorResponse(400, "invalid_request", "请求体不是合法 JSON invalid JSON body");
      }
      try {
        validateChatRequest(request);
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
      const stream = request.stream === true;

      let catalog = catalogs.get(accountId, authVersion);
      if (!catalog) {
        try {
          catalog = await fetchCatalog(
            { id: accountId, project: projectOf(auth), authVersion },
            secret,
            { force: true, signal: init?.signal ?? undefined, now: runtime.now() },
          );
        } catch (error) {
          if (isAbortError(error)) throw error;
          const pluginError = toPluginFailure(error);
          return errorResponse(pluginError.status, pluginError.code, pluginError.message);
        }
      }
      let resolved;
      try {
        resolved = resolveModelForAccount(catalog, {
          model: request.model,
          effort: request.reasoning_effort,
          bodyEffort: request.reasoning_effort,
        });
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
      const accountKey = accountKeyOf(auth);
      let built;
      try {
        built = buildGenerateRequest({
          request,
          upstreamModel: resolved.upstreamModel,
          project: projectOf(auth),
          stream,
          effort: resolved.effort,
          accountKey,
          signatures,
          now: runtime.now(),
        });
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }

      const requestTimeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      let upstream: Response;
      try {
        upstream = await transportWithDeadline(
          runtime,
          built.endpoint,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${secret.accessToken}`,
              "content-type": "application/json",
              accept: stream ? "text/event-stream" : "application/json",
            },
            body: built.body,
            redirect: "manual",
          },
          requestTimeoutMs,
          init?.signal ?? undefined,
        );
      } catch (error) {
        if (init?.signal?.aborted || isAbortError(error)) throw error;
        if (isPluginError(error)) return errorResponse(error.status, error.code, error.message);
        return errorResponse(502, "upstream_result_unknown", "上游结果不明 upstream result unknown");
      }

      if (upstream.status < 200 || upstream.status >= 300) {
        return buildUpstreamErrorResponse(upstream, runtime.now());
      }

      const conversationKey = conversationKeyForMessages(request.messages);
      const onToolCalls = (calls: unknown[]): void => {
        signatures.remember(accountKey, resolved.upstreamModel, calls as ToolCallInput[], {
          conversationKey,
          expiresAt: runtime.now() + SIGNATURE_TTL_MS,
        });
      };

      if (stream) {
        const transformOptions = {
          model: request.model,
          family: resolved.family,
          signal: init?.signal ?? undefined,
          now: runtime.now,
          timeoutMs: requestTimeoutMs,
          onToolCalls,
        };
        const preflight = await preflightUpstreamSse(upstream, transformOptions);
        if (preflight.error) {
          return errorResponse(preflight.error.status, preflight.error.code, preflight.error.message);
        }
        try {
          return transformUpstreamToChatSse(preflight.response as Response, transformOptions);
        } catch (error) {
          const pluginError = toPluginFailure(error);
          return errorResponse(pluginError.status, pluginError.code, pluginError.message);
        }
      }
      try {
        return await transformUpstreamJsonToChat(upstream, {
          model: request.model,
          family: resolved.family,
          now: runtime.now,
          onToolCalls,
          timeoutMs: requestTimeoutMs,
          signal: init?.signal ?? undefined,
        });
      } catch (error) {
        if (init?.signal?.aborted || isAbortError(error)) throw error;
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
    };

    return {
      apiKey: "omnigravity-oauth",
      baseURL: PROVIDER_API,
      fetch: fetchFn,
    };
  };

  return {
    config: configHook,
    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "oauth",
          label: "Google",
          authorize,
        },
      ],
      refresh: refreshAuth,
      refreshLead: 5 * 60 * 1000,
      loader: loaderHook,
      usage: usageHook,
    },
    provider: {
      id: PROVIDER_ID,
      models: modelsHook,
    },
  };
};

export default OmniGravityPlugin;
