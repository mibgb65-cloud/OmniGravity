import { PROVIDER_ID, PROVIDER_API, buildProviderConfigEntry } from "./config";
import type { PluginSettings } from "./config";
import { failure, isPluginError } from "./errors";
import type { PluginError } from "./errors";
import { resolveRuntime } from "./runtime";
import type { ResolvedRuntime, RuntimeDeps } from "./runtime";
import { createCredentialVault } from "./auth/credentials";
import type { CredentialVault } from "./auth/credentials";
import { AccountRegistry } from "./auth/accounts";
import { startLoopbackAuthorization, refreshOAuthToken, planForTier } from "./auth/oauth";
import { CatalogStore } from "./models/catalog";
import { resolveModelForAccount } from "./models/naming";
import { groupForModel, QuotaStore, toUsageResult } from "./quota/quota";
import { CooldownStore } from "./routing/cooldown";
import { SignatureStore } from "./inference/tools";
import type { ToolCallInput } from "./inference/tools";
import { buildGenerateRequest, validateChatRequest } from "./inference/request";
import { transformUpstreamJsonToChat, transformUpstreamToChatSse } from "./inference/stream";
import type {
  AuthRecord,
  AuthorizationSession,
  ChatCompletionRequest,
  ModelEntry,
  PluginHooks,
  ProviderConfig,
  ProviderConfigEntry,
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

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message, code, type: code } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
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
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function transportWithTimeout(
  runtime: ResolvedRuntime,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await runtime.transport(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new DOMException("The operation timed out", "TimeoutError");
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

interface AccountMeta {
  authVersion: string;
  credentialRef: string;
}

export const OmniGravityPlugin = async (input: MagpiePluginInput = {}, _options?: unknown): Promise<PluginHooks> => {
  const runtime = resolveRuntime(input.runtime ?? {});
  const settings: PluginSettings = runtime.settings;
  const vault: CredentialVault = createCredentialVault(runtime.secretStore);
  const catalogs = new CatalogStore();
  const quotas = new QuotaStore();
  const cooldowns = new CooldownStore();
  const signatures = new SignatureStore();
  const registry = new AccountRegistry();
  const invalidated = new Set<string>();
  const invalidatedRefs = new Set<string>();
  const accountMeta = new Map<string, AccountMeta>();
  const refreshInFlight = new Map<string, Promise<Partial<AuthRecord> | undefined>>();
  let activeSession: AuthorizationSession | undefined;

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

  const noteAuth = (auth: AuthRecord): { accountId: string; authVersion: string } => {
    const accountId = authAccountId(auth);
    const authVersion = authVersionOf(auth);
    const credentialRef = typeof auth.credentialRef === "string" ? auth.credentialRef : "";
    const meta = accountMeta.get(accountId);
    if (meta && (meta.authVersion !== authVersion || meta.credentialRef !== credentialRef)) {
      invalidateAccountState(accountId);
      for (const key of Array.from(invalidated)) {
        if (key.startsWith(`${accountId}|`)) invalidated.delete(key);
      }
      invalidatedRefs.delete(meta.credentialRef);
      invalidatedRefs.delete(credentialRef);
    }
    accountMeta.set(accountId, { authVersion, credentialRef });
    return { accountId, authVersion };
  };

  const loadSecret = async (auth: AuthRecord): Promise<SecretRecord> => {
    const accountId = authAccountId(auth);
    const version = authVersionOf(auth);
    const secret = await vault.load(auth.credentialRef);
    if (!secret || typeof secret.accessToken !== "string" || secret.accessToken.length === 0) {
      invalidateAccountState(accountId);
      invalidated.add(`${accountId}|${version}`);
      if (typeof auth.credentialRef === "string") invalidatedRefs.add(auth.credentialRef);
      throw failure("account_removed", 404, "账号凭据不存在或已退出 account credential missing");
    }
    return secret;
  };

  const fetchCatalog = async (
    account: { id: string; project: string; authVersion: string },
    secret: SecretRecord,
    options: { force?: boolean; signal?: AbortSignal; now?: number } = {},
  ) => {
    const fetchRaw = async (): Promise<unknown> => {
      const timeoutMs = settings.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
      let response: Response;
      try {
        response = await transportWithTimeout(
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
          options.signal,
        );
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
      }
      if (!response.ok) {
        throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
      }
      try {
        return await response.json();
      } catch {
        throw failure("invalid_response", 502, "模型目录无效 invalid catalog");
      }
    };
    return catalogs.refresh(
      { id: account.id, project: account.project, authVersion: account.authVersion },
      fetchRaw,
      { force: options.force, signal: options.signal, now: options.now ?? runtime.now() },
    );
  };

  const buildUsageResult = (
    snapshot: ReturnType<QuotaStore["get"]> & object,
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
    return toUsageResult(snapshot, {
      plan: auth.plan ?? planForTier(auth.tier),
      user: auth.email,
      now: runtime.now(),
      modelsByGroup,
    });
  };

  const refreshAuth = async (auth: AuthRecord, _provider?: string): Promise<Partial<AuthRecord> | undefined> => {
    if (!auth || typeof auth !== "object") {
      throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    }
    const accountId = authAccountId(auth);
    const version = authVersionOf(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const key = `${auth.credentialRef}|${version}`;
    const inFlight = refreshInFlight.get(key);
    if (inFlight) return inFlight;
    const promise = (async (): Promise<Partial<AuthRecord> | undefined> => {
      const app = runtime.oauthApp;
      if (!app || app.approved !== true || app.internalApiPermitted !== true) {
        throw failure(
          "authorization_blocked",
          403,
          "缺少云端应用授权许可 (cloud app authorization permission)",
        );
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
      const binding = await registry.get(accountId);
      if (binding && binding.authVersion !== version) return undefined;
      const meta = accountMeta.get(accountId);
      if (meta && (meta.authVersion !== version || meta.credentialRef !== auth.credentialRef)) {
        return undefined;
      }
      const updatedSecret: SecretRecord = {
        ...secret,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? secret.refreshToken,
        expiresAt: token.expiresAt,
      };
      let updated: boolean;
      try {
        updated = await vault.updateIfVersion(auth.credentialRef, version, updatedSecret);
      } catch (error) {
        throw error;
      }
      if (!updated) return undefined;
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
    const previous = activeSession;
    if (previous) {
      try {
        await previous.cancel?.("replaced");
      } catch {
        // previous session cleanup is best-effort
      }
    }
    const existing = ctx?.account;
    const session = await startLoopbackAuthorization({
      runtime,
      inputs,
      signal: ctx?.signal,
      existingAccount: existing
        ? { subject: typeof existing.subject === "string" ? existing.subject : undefined, authVersion: existing.authVersion }
        : undefined,
    });
    activeSession = session;
    return session;
  };

  const modelsHook = async (
    _p: ProviderConfigEntry,
    ctx: { auth: AuthRecord; refresh?: boolean; signal?: AbortSignal },
  ): Promise<Record<string, ModelEntry>> => {
    const auth = ctx?.auth;
    if (!auth) throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const secret = await loadSecret(auth);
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
    options: UsageOptions = {},
  ): Promise<UsageResult> => {
    const auth = await getAuth();
    if (!auth) throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const quotaMode = runtime.host?.quotaQuery ?? "allowed";
    const settingsAllow = settings.allowQuotaAutoRead !== false;
    const asked = options?.asked === true || options?.usageCmdOnly === true;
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
    const cached = quotas.get(accountId, authVersion);
    if (!asked && cached && !cached.stale) {
      return buildUsageResult(cached, auth, accountId, authVersion);
    }
    const secret = await loadSecret(auth);
    const fetchRaw = async (): Promise<unknown> => {
      const timeoutMs = settings.quotaTimeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
      let response: Response;
      try {
        response = await transportWithTimeout(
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
          options.signal,
        );
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw failure("quota_unavailable", 503, "额度查询失败 quota unavailable");
      }
      if (!response.ok) {
        throw failure("quota_unavailable", 503, "额度查询失败 quota unavailable");
      }
      try {
        return await response.json();
      } catch {
        throw failure("invalid_response", 502, "额度响应无效 invalid quota response");
      }
    };
    let snapshot;
    try {
      snapshot = await quotas.refresh(
        { id: accountId, authVersion },
        fetchRaw,
        { now: runtime.now(), allowAuto: true, signal: options.signal },
      );
    } catch (error) {
      throw toPluginFailure(error);
    }
    return buildUsageResult(snapshot, auth, accountId, authVersion);
  };

  const loaderHook = async (getAuth: () => Promise<AuthRecord>, _provider?: unknown) => {
    const auth = await getAuth();
    if (!auth) throw failure("invalid_auth", 401, "登录信息无效 invalid auth record");
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const { accountId, authVersion } = noteAuth(auth);
    const accountKey = accountKeyOf(auth);

    const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      void input;
      if (isInvalidated(auth)) {
        throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
      }
      const secret = await loadSecret(auth);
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
          const pluginError = toPluginFailure(error);
          if (isAbortError(error)) throw error;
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

      let upstream: Response;
      try {
        upstream = await runtime.transport(built.endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret.accessToken}`,
            "content-type": "application/json",
            accept: stream ? "text/event-stream" : "application/json",
          },
          body: built.body,
          signal: init?.signal ?? undefined,
          redirect: "manual",
        });
      } catch (error) {
        if (init?.signal?.aborted || isAbortError(error)) throw error;
        return errorResponse(502, "upstream_unavailable", "上游请求失败 upstream request failed");
      }

      if (upstream.status >= 300 && upstream.status < 400) {
        return errorResponse(502, "invalid_upstream_response", "上游重定向被拒绝 upstream redirect rejected");
      }
      if (upstream.status < 200 || upstream.status >= 300) {
        const status = upstream.status;
        let code = "upstream_error";
        let message = "上游错误 upstream error";
        if (status === 429) {
          code = "rate_limited";
          message = "上游账号限流 upstream rate limited";
        } else if (status === 400) {
          code = "invalid_request";
          message = "上游拒绝请求 invalid request";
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
        return errorResponse(status >= 400 ? status : 502, code, message);
      }

      const onToolCalls = (calls: unknown[]): void => {
        signatures.remember(accountKey, resolved.upstreamModel, calls as ToolCallInput[]);
      };

      if (stream) {
        try {
          return transformUpstreamToChatSse(upstream, {
            model: request.model,
            family: resolved.family,
            signal: init?.signal ?? undefined,
            now: runtime.now,
            onToolCalls,
          });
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
        });
      } catch (error) {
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
