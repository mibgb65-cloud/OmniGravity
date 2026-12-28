import { PROVIDER_ID, PROVIDER_API, UPSTREAM_USER_AGENT, buildProviderConfigEntry, normalizePluginSettings, parseAllowedCallers, isAntigravityCallerName, isClaudeModelName } from "./config";
import type { PluginSettings } from "./config";
import { failure, isPluginError } from "./errors";
import type { PluginError } from "./errors";
import { resolveRuntime } from "./runtime";
import type { ResolvedRuntime, RuntimeDeps } from "./runtime";
import { createCredentialVault } from "./auth/credentials";
import type { CredentialVault } from "./auth/credentials";
import { CredentialEnvelope } from "./auth/envelope";
import { offlineRuntime } from "./host/offline";
import { importedRuntime, waitForFileImport } from "./host/imported";
import { HostSessions } from "./host/sessions";
import { startLoopbackAuthorization, refreshOAuthToken, planForTier } from "./auth/oauth";
import type { ExistingAuthorization } from "./auth/oauth";
import { importAuthorization, isAccountEmail, parseImportEntries } from "./auth/import";
import { REQUIRED_SCOPES } from "./auth/permissions";
import { CatalogStore } from "./models/catalog";
import { publicModelId, resolveModelForAccount } from "./models/naming";
import { groupForModel, QuotaStore, toUsageResult } from "./quota/quota";
import { CooldownStore } from "./routing/cooldown";
import { parseRetryAfter } from "./routing/retry_after";
import { inspectHostCompatibility } from "./host/contract";
import { SignatureStore, signatureConversationKey } from "./inference/tools";
import type { ToolCallInput } from "./inference/tools";
import { buildGenerateRequest, validateChatRequest } from "./inference/request";
import {
  preflightUpstreamSse,
  transformUpstreamJsonToChat,
} from "./inference/stream";
import type {
  AuthCallbackResult,
  AuthRecord,
  AuthorizationSession,
  ChatCompletionRequest,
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
    lock?: (
      input: { path?: { id?: string } },
      fn: (stored: unknown) => unknown,
    ) => Promise<unknown>;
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
const GEMINI_RELAY_OPTION = "geminiRelay";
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

type HostAuthCheck = "ok" | "missing" | "changed" | "unknown";

async function checkHostAuthCurrent(client: MagpieClient | undefined, auth: AuthRecord): Promise<HostAuthCheck> {
  const lock = client?.auth?.lock;
  if (typeof lock !== "function") return "unknown";
  let stored: unknown;
  try {
    stored = await lock({ path: { id: PROVIDER_ID } }, (value) => value ?? null);
  } catch {
    return "unknown";
  }
  if (!stored || typeof stored !== "object") return "missing";
  const current = stored as AuthRecord;
  if (
    current.subject !== auth.subject ||
    current.project !== auth.project || current.accountId !== auth.accountId ||
    current.uid !== auth.uid || current.email !== auth.email ||
    current.revision !== auth.revision || current.envelope !== auth.envelope ||
    current.refresh !== auth.refresh || current.expires !== auth.expires ||
    current.authVersion !== auth.authVersion ||
    current.credentialRef !== auth.credentialRef
  ) {
    return "changed";
  }
  return "ok";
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

// Magpie 通过 x-magpie-caller-agent 告诉插件请求来自哪个代理；值经过 URL 转义。
function callerAgentOf(headers: HeadersInit | undefined): string {
  try {
    const raw = new Headers(headers).get("x-magpie-caller-agent");
    if (!raw) return "";
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // 保留原始值，后续按白名单精确匹配
    }
    return value.trim().toLowerCase();
  } catch {
    return "";
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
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
      void response.body?.cancel().catch(() => undefined);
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

const MAX_ERROR_BODY_BYTES = 64 * 1024;

async function readBoundedErrorBody(upstream: Response, timeoutMs: number, signal?: AbortSignal) {
  const reader = upstream.body?.getReader();
  if (!reader) return { text: "", complete: false, timedOut: false };
  const deadline = createDeadline(timeoutMs, signal);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0, text = "", complete = false;
  try {
    while (!signal?.aborted) {
      const { done, value } = await Promise.race([reader.read(), deadline.promise]);
      if (done) {
        text += decoder.decode();
        complete = !signal?.aborted;
        break;
      }
      if ((total += value.byteLength) > MAX_ERROR_BODY_BYTES) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // 片段仅用于识别拒绝，不允许作为轮转依据。
  } finally {
    deadline.cleanup();
    if (!complete) void reader.cancel().catch(() => undefined);
  }
  return { text, complete, timedOut: deadline.timedOut() };
}

function isAccountLimit(text: string): boolean {
  try {
    const { error } = JSON.parse(text);
    return typeof error?.message === "string" &&
      /^You have exhausted your capacity(?: on this model)?\. (?:Your )?quota will reset after (?:\d+(?:[hms]| hours?| minutes?| seconds?)\s*)+\.?$/i.test(error.message) &&
      !/permission|denied|project|shared|policy|safety|forbidden|organization|billing/i.test(text);
  } catch {
    return false;
  }
}

// 上游错误常包含原始输入。只输出已知字段的固定提示，不回显请求、账号或原始报错。
function invalidRequestHint(text: string): string {
  try {
    const error = JSON.parse(text)?.error;
    // 地区限制也返回 400。只匹配 Google 的明确提示，不能从状态码推断是账号或出口 IP 的问题。
    if (typeof error?.message === "string" &&
        /^User location is not supported for the API\b/i.test(error.message)) {
      return "当前地区不支持此 Google API，请核对网络出口和账号地区";
    }
    const fields: string[] = [];
    if (typeof error?.message === "string") fields.push(error.message);
    if (Array.isArray(error?.details)) {
      for (const detail of error.details) {
        if (!Array.isArray(detail?.fieldViolations)) continue;
        for (const item of detail.fieldViolations) {
          if (typeof item?.field === "string") fields.push(item.field);
        }
      }
    }
    const reason = fields.join(" ");
    if (/thinking[ _]?(?:config|budget|level)|include[ _]?thoughts/i.test(reason)) return "思考参数 thinkingConfig";
    if (/thought[ _]?signature/i.test(reason)) return "工具签名 thoughtSignature";
    if (/function[ _]?declarations?|tool[ _]?config/i.test(reason)) return "工具定义 tools";
    if (/\bcontents(?:\.|\[|\b)/i.test(reason)) return "消息格式 contents";
    if (/\b(?:invalid|unsupported|unknown) model\b|\bmodel (?:is )?(?:invalid|not supported|not found)\b/i.test(reason) ||
        fields.some(field => field === "model" || field === "request.model")) return "模型参数 model";
  } catch {
    // 非 JSON 错误使用通用提示。
  }
  return "";
}

async function buildUpstreamErrorResponse(upstream: Response, now: number, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const status = upstream.status;
  if (status >= 300 && status < 400) {
    try {
      void upstream.body?.cancel().catch(() => undefined);
    } catch {
      // ignore
    }
    return errorResponse(502, "invalid_upstream_response", "上游重定向被拒绝 upstream redirect rejected");
  }
  const body = await readBoundedErrorBody(upstream, timeoutMs, signal);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (body.timedOut && status !== 429) {
    return errorResponse(504, "upstream_timeout", "上游响应超时 upstream response timed out");
  }
  const text = body.text;
  let code = "upstream_error";
  let message = "上游错误 upstream error";
  const retryMs = status === 429 ? parseRetryAfter(upstream.headers.get("retry-after"), now) : null;
  const retryAfter = retryMs === null ? undefined : String(Math.max(1, Math.ceil(retryMs / 1000)));
  const policyText = /policy|safety|prohibited|blocklist|recitation|spii/i.test(text);
  if (policyText) {
    code = "policy_rejected";
    message = "上游策略拒绝 policy rejected";
  } else if (status === 429) {
    if (/shared project|project quota|quota exceeded for quota metric|project_rate/i.test(text)) {
      code = "project_rate_limited";
      message = "项目级共享限流 project rate limited";
    } else if (body.complete && isAccountLimit(text)) {
      code = "account_rate_limited";
      message = "上游账号限流 upstream account rate limited";
    } else {
      code = "upstream_rate_limited";
      message = "上游限流 upstream rate limited";
    }
  } else if (status === 400) {
    code = "invalid_request";
    const hint = body.complete ? invalidRequestHint(text) : "";
    message = hint ? `上游拒绝请求：${hint}（400）` : "上游拒绝请求 invalid request";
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

// 仅发布构建定义该常量，让打包器移除离线模拟传输和测试用回环登录。
declare const OMNIGRAVITY_DIST: boolean;

export const OmniGravityPlugin = async (input: MagpiePluginInput = {}, options?: unknown): Promise<PluginHooks> => {
  const offline = typeof OMNIGRAVITY_DIST === "undefined" && !input.runtime && offlineRuntime(input);
  const imported = !input.runtime && !offline && importedRuntime(input);
  const runtime = resolveRuntime(input.runtime ?? (offline || imported || {}));
  const allowedCallers = parseAllowedCallers(process.env.OMNIGRAVITY_ALLOWED_CALLERS);
  // 部署只提供本机端口，不接受任意代理 URL、客户端指定的地址或凭据。
  const port = process.env.OMNIGRAVITY_GEMINI_RELAY_PORT;
  const geminiRelay = port && /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535
    ? `http://127.0.0.1:${port}` : undefined;
  const sessions = new HostSessions();
  let configError: PluginError | undefined;
  let settings: PluginSettings = {};
  try {
    settings = normalizePluginSettings(options ?? {});
  } catch (error) {
    configError = isPluginError(error)
      ? error
      : failure("configuration_unavailable", 500, "配置不可用 configuration unavailable");
  }
  if (settings.oauthTimeoutMs !== undefined) runtime.oauthTimeoutMs = settings.oauthTimeoutMs;
  // 能力清单只属于显式注入的契约环境，不是原生 Magpie ABI。
  const capabilities = input.runtime?.host;
  const compatibility: HostCompatibility = (offline || imported) && !settings.routing
    ? {
        compatible: true,
        blockers: [],
        checked: [imported ? "imported-mode" : "offline-only", "account", "auth.lock", "envelope"],
      }
    : capabilities
    ? inspectHostCompatibility(capabilities)
    : {
        compatible: false,
        blockers: [
          {
            code: "host_capabilities_unavailable",
            capability: "capability/routing/credential/oauth/store",
            detail:
              "真实宿主未声明 routing、quota、credential、oauth 与受保护存储能力，无法验证兼容性 (host capabilities unavailable)",
            blocking: true,
          },
        ],
        checked: ["capabilities"],
      };
  let hostBlockerError: PluginError | undefined;
  if (!compatibility.compatible) {
    hostBlockerError = failure(
      "host_incompatible",
      501,
      `宿主不兼容 host incompatible blocked: capability/routing/credential/oauth/store ${compatibility.blockers
        .map((item) => item.code)
        .join(", ")}`,
      { blockers: compatibility.blockers.map((item) => `${item.code}:${item.capability}`) },
    );
  }

  const store = runtime.secretStore;
  const vault: CredentialVault = createCredentialVault(store && "compareExchange" in store ? store : undefined);
  const readSecret = (auth: AuthRecord) => auth.envelope !== undefined && store instanceof CredentialEnvelope && store.isProtected
    ? store.open(auth.credentialRef, auth.envelope) : vault.load(auth.credentialRef);
  const catalogs = new CatalogStore();
  const quotas = new QuotaStore();
  const cooldowns = new CooldownStore();
  const signatures = new SignatureStore();
  const invalidated = new Set<string>();
  const invalidatedRefs = new Set<string>();
  const accountMeta = new Map<string, AccountMeta>();
  const subjectGenerations = new Map<string, SubjectGeneration>();
  const refreshInFlight = new Map<string, Promise<Partial<AuthRecord> | undefined>>();
  let activeSession: AuthorizationSession | undefined;

  const checkReady = (): void => {
    if (configError) throw configError;
    if (hostBlockerError) throw hostBlockerError;
  };

  const ensureAppAuthorized = (): void => {
    // 导入模式的凭据自带 OmniProxy 的客户端配置；不新建 OAuth 客户端，也不走授权码登录。
    if (imported) return;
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

  const validateSecretForAuth = (secret: SecretRecord, auth: AuthRecord, checkExpiry: boolean): void => {
    const version = authVersionOf(auth);
    const emailLabel = auth.accountId === undefined && auth.uid === auth.subject &&
      isAccountEmail(secret.email) && secret.email === auth.email;
    if (auth.envelope !== undefined && (secret.revision !== auth.revision || auth.refresh !== auth.revision ||
        !auth.revision || secret.expiresAt !== auth.expires ||
        (auth.uid !== undefined && auth.uid !== auth.subject) ||
        (auth.accountId !== auth.subject && !emailLabel))) {
      throw failure("auth_binding_mismatch", 401, "凭据与宿主修订号不匹配");
    }
    if (typeof secret.subject !== "string" || secret.subject.length === 0 || secret.subject !== auth.subject) {
      throw failure("auth_identity_mismatch", 401, "凭据主体与登录身份不一致 credential subject mismatch", {
        category: "auth",
      });
    }
    if (typeof secret.authVersion !== "string" || secret.authVersion.length === 0 || secret.authVersion !== version) {
      throw failure("auth_version_mismatch", 401, "凭据版本与登录授权不一致 credential version mismatch", {
        category: "auth",
      });
    }
    if (typeof secret.project !== "string" || secret.project.length === 0 || secret.project !== auth.project) {
      throw failure("auth_project_mismatch", 401, "凭据项目与登录项目不一致 credential project mismatch", {
        category: "auth",
      });
    }
    if (checkExpiry) {
      if (typeof secret.expiresAt !== "number" || !Number.isFinite(secret.expiresAt) || secret.expiresAt <= runtime.now()) {
        throw failure("sign_in_expired", 401, "凭据已过期 expired credential；请重新授权", { signIn: "expired" });
      }
    }
  };

  const requireSecret = async (auth: AuthRecord): Promise<SecretRecord> => {
    const accountId = authAccountId(auth);
    const secret = await readSecret(auth);
    if (!secret || typeof secret.accessToken !== "string" || secret.accessToken.length === 0) {
      invalidateAccountState(accountId);
      markInvalidated(auth);
      throw failure("account_removed", 404, "账号凭据不存在或已退出 account credential missing");
    }
    validateSecretForAuth(secret, auth, true);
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
    noteAuth(auth);
    return requireSecret(auth);
  };

  const fetchCatalog = async (
    account: { id: string; project: string; authVersion: string },
    secret: SecretRecord,
    fetchOptions: { force?: boolean; signal?: AbortSignal; now?: number; tier?: string } = {},
  ) => {
    const fetchRaw = async (): Promise<unknown> => {
      const timeoutMs = settings.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
      const tier = typeof fetchOptions.tier === "string" ? fetchOptions.tier.trim() : "";
      const useEntitlement = tier.length > 0 && tier !== "free-tier" && tier !== "legacy-tier";
      const request = async (withEntitlement: boolean): Promise<JsonFetchResult> => {
        try {
          return await fetchJsonWithDeadline(
            runtime,
            `${runtime.endpoints.inference}/v1internal:fetchAvailableModels`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${secret.accessToken}`,
                "content-type": "application/json",
                accept: "application/json",
                "user-agent": UPSTREAM_USER_AGENT,
              },
              body: JSON.stringify({
                project: account.project,
                ...(withEntitlement ? { entitlement: { userTier: tier } } : {}),
              }),
            },
            timeoutMs,
            fetchOptions.signal,
          );
        } catch (error) {
          if (isTimeoutError(error) || isAbortError(error)) throw error;
          throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
        }
      };
      let result = await request(useEntitlement);
      if (!result.ok && useEntitlement && result.status === 400) result = await request(false);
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
        const alias = publicModelId(modelId);
        if (alias !== modelId && !modelsByGroup[groupName].includes(alias)) modelsByGroup[groupName].push(alias);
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
    const scope = input.magpie?.account;
    if (typeof scope !== "function") return undefined;
    const slot = scope(PROVIDER_ID);
    if (!slot || await checkHostAuthCurrent(input.client, auth) !== "ok") return undefined;
    const key = JSON.stringify([slot, auth.credentialRef, version, auth.revision]);
    const inFlight = refreshInFlight.get(key);
    if (inFlight) return inFlight;
    const promise = (async (): Promise<Partial<AuthRecord> | undefined> => {
      const app = runtime.oauthApp;
      if (!imported && (!app || app.approved !== true || app.internalApiPermitted !== true)) {
        throw failure("authorization_blocked", 403, "缺少云端应用授权许可 (cloud app authorization permission)");
      }
      const secret = await readSecret(auth);
      if (!secret) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("account_removed", 404, "账号凭据不存在或已退出 account credential missing");
      }
      validateSecretForAuth(secret, auth, false);
      if (typeof secret.refreshToken !== "string" || secret.refreshToken.length === 0) {
        markInvalidated(auth);
        throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
      }
      const clientId =
        typeof secret.clientId === "string" && secret.clientId.length > 0 ? secret.clientId : app?.clientId;
      const clientSecret =
        typeof secret.clientSecret === "string" && secret.clientSecret.length > 0 ? secret.clientSecret : app?.clientSecret;
      if (typeof clientId !== "string" || clientId.length === 0) {
        throw failure("authorization_blocked", 403, "缺少 OAuth 客户端配置 (missing client configuration)");
      }
      let token;
      try {
        token = await refreshOAuthToken({
          runtime,
          signal: AbortSignal.timeout(30000),
          refreshToken: secret.refreshToken,
          clientId,
          ...(typeof clientSecret === "string" && clientSecret.length > 0 ? { clientSecret } : {}),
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
        ...(typeof auth.subject === "string" ? { subject: auth.subject } : {}),
        ...(!imported && typeof auth.email === "string" ? { email: auth.email } : {}),
        ...(typeof auth.project === "string" ? { project: auth.project } : {}),
      };
      // 续期锁可重入。先重新确认槽及当前身份，宿主随后还会比较 refresh 修订号。
      if (scope(PROVIDER_ID) !== slot || await checkHostAuthCurrent(input.client, auth) !== "ok") return undefined;
      if (auth.envelope !== undefined && store instanceof CredentialEnvelope) {
        const sealed = await store.seal(auth.credentialRef, updatedSecret);
        if (await checkHostAuthCurrent(input.client, auth) !== "ok") return undefined;
        // 旧记录在宿主的续期锁内随新封套一同迁移，不在读取模型时另行覆盖账号文件。
        const label = imported && isAccountEmail(secret.email)
          ? { accountId: undefined, uid: auth.subject, email: secret.email } : {};
        return { ...sealed, expires: token.expiresAt, ...label };
      }
      if (!await vault.updateIfVersion(auth.credentialRef, version, updatedSecret, secret)) return undefined;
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

  const authorize = typeof OMNIGRAVITY_DIST !== "undefined" ? async () => {
    checkReady();
    return waitForFileImport(runtime.oauthTimeoutMs);
  } : async (
    inputs: Record<string, unknown> = {},
    ctx?: { signal?: AbortSignal; account?: AuthRecord },
  ): Promise<AuthorizationSession> => {
    checkReady();
    if (imported) return waitForFileImport(runtime.oauthTimeoutMs);
    ensureAppAuthorized();
    const previous = activeSession;
    if (previous) {
      try {
        await previous.cancel?.("replaced");
      } catch {
        // previous session cleanup is best-effort
      }
    }
    const scope = input.magpie?.account;
    const lock = input.client?.auth?.lock;
    if (typeof scope !== "function" || typeof lock !== "function") throw failure("host_incompatible", 501, "缺少账号作用域");
    const slot = scope(PROVIDER_ID);
    const readSlot = () => lock({ path: { id: PROVIDER_ID } }, value => value ?? null);
    const occupied = await readSlot() as AuthRecord | null;
    const existing = ctx?.account ?? occupied ?? undefined;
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
    });
    const complete = session.callback;
    session.callback = async (code, options) => {
      const result = await complete(code, options);
      if (result.type !== "success") return result;
      // auto 回环在独立请求处理器完成兑换，只有宿主 callback 重新进入了目标槽作用域。
      const unchanged = occupied ? await checkHostAuthCurrent(input.client, occupied) === "ok" : await readSlot() === null;
      if (!unchanged || scope(PROVIDER_ID) !== slot || options?.signal?.aborted || session !== activeSession ||
          (occupied && occupied.subject !== result.subject)) {
        return { type: "failed", code: "auth_changed", error: "登录目标已改变，请重试" };
      }
      return result;
    };
    activeSession = session;
    return session;
  };

  const importFailure = (error: unknown): AuthCallbackResult => {
    if (isPluginError(error)) {
      return {
        type: "failed",
        error: error.message,
        code: error.code,
        ...(error.blockers ? { blockers: error.blockers } : {}),
        ...(error.category === "cancelled" ? { cancelled: true } : {}),
      };
    }
    if (error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message))) {
      return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    return { type: "failed", error: "导入失败 import failed", code: "import_failed" };
  };

  const importHook = async (
    texts: string[],
    ctx?: { signal?: AbortSignal },
  ): Promise<AuthCallbackResult[]> => {
    checkReady();
    ensureAppAuthorized();
    if (!Array.isArray(texts) || texts.length === 0) {
      return [{ type: "failed", error: "没有可导入的内容 empty import", code: "invalid_import" }];
    }
    if (texts.length > 100) {
      return [{ type: "failed", error: "一次最多导入 100 个文件", code: "invalid_import" }];
    }
    // 宿主只保存前 100 个结果。在任何外联前检查整个批次，避免刷新后丢失账号。
    const batch: (Record<string, unknown>[] | AuthCallbackResult)[] = [];
    let count = 0;
    for (const text of texts) {
      try {
        const entries = parseImportEntries(text);
        batch.push(entries);
        count += entries.length;
      } catch (error) {
        batch.push(importFailure(error));
        count++;
      }
      if (count > 100) {
        return [{ type: "failed", error: "一次最多导入 100 个账号，请分批导入", code: "invalid_import" }];
      }
    }
    const results: AuthCallbackResult[] = [];
    for (const entries of batch) {
      if (ctx?.signal?.aborted) {
        results.push({ type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true });
        break;
      }
      if (!Array.isArray(entries)) {
        results.push(entries);
        continue;
      }
      for (const raw of entries) {
        try {
          results.push(
            await importAuthorization({
              runtime,
              raw,
              signal: ctx?.signal,
            }),
          );
        } catch (error) {
          results.push(importFailure(error));
        }
      }
    }
    return results;
  };

  const modelsHook = async (
    _p: ProviderConfigEntry,
    ctx: { auth: AuthRecord; local?: boolean; refresh?: boolean; signal?: AbortSignal },
  ): Promise<Record<string, ModelEntry>> => {
    checkReady();
    ensureAppAuthorized();
    const auth = ctx?.auth;
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    if (await checkHostAuthCurrent(input.client, auth) !== "ok") throw failure("auth_changed", 401, "账号已变更");
    const { accountId, authVersion } = noteAuth(auth);
    if (ctx.local) return catalogs.publishForAccount(accountId, authVersion);
    const secret = await loadCurrentSecret(auth);
    const existing = catalogs.get(accountId, authVersion);
    const force = ctx.refresh === true || (existing !== undefined && existing.project !== projectOf(auth));
    await fetchCatalog(
      { id: accountId, project: projectOf(auth), authVersion },
      secret,
      {
        force,
        signal: ctx.signal,
        now: runtime.now(),
        tier: typeof auth.tier === "string" ? auth.tier : "",
      },
    );
    const hostCheck = await checkHostAuthCurrent(input.client, auth);
    if (hostCheck !== "ok") {
      invalidateAccountState(accountId);
      if (hostCheck === "missing") markInvalidated(auth);
      throw hostCheck === "missing"
        ? failure("account_removed", 404, "账号已退出或凭据已移除 account removed")
        : failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
    }
    return catalogs.publishForAccount(accountId, authVersion);
  };

  const usageHook = async (
    getAuth: () => Promise<AuthRecord>,
    _info?: unknown,
    usageOptions: UsageOptions = {},
  ): Promise<UsageResult> => {
    if (configError) throw configError;
    const asked = usageOptions?.asked === true;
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
    if (await checkHostAuthCurrent(input.client, auth) !== "ok") throw failure("auth_changed", 401, "账号已变更");
    const { accountId, authVersion } = noteAuth(auth);
    // 普通插件的 quota refresh 不带 asked；离线读不访问网络，仍遵守显式关闭。
    const quotaMode = offline || imported ? "allowed" : capabilities?.quotaQuery ?? "forbidden";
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
              "user-agent": UPSTREAM_USER_AGENT,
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
      if (cached && await checkHostAuthCurrent(input.client, auth) === "ok") return buildUsageResult(cached, auth, accountId, authVersion);
      throw toPluginFailure(error);
    }
    const hostCheck = await checkHostAuthCurrent(input.client, auth);
    if (hostCheck !== "ok") {
      invalidateAccountState(accountId);
      if (hostCheck === "missing") markInvalidated(auth);
      throw hostCheck === "missing"
        ? failure("account_removed", 404, "账号已退出或凭据已移除 account removed")
        : failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
    }
    return buildUsageResult(snapshot, auth, accountId, authVersion);
  };

  const loaderHook = async (getAuth: () => Promise<AuthRecord>, _provider?: unknown) => {
    if (configError) throw configError;
    if (hostBlockerError) throw hostBlockerError;
    ensureAppAuthorized();
    const initial = await getAuth();
    if (!initial) {
      throw failure("account_removed", 404, "账号已退出或凭据已移除 account removed");
    }
    if (
      typeof initial.subject === "string" &&
      typeof initial.credentialRef === "string" &&
      typeof initial.authVersion === "string"
    ) {
      noteAuth(initial);
    }
    if (isInvalidated(initial)) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
    }
    const createdAuth = initial;
    const scope = input.magpie?.account;
    const slot = typeof scope === "function" ? scope(PROVIDER_ID) : undefined;
    const compat = runtime.antigravityCompat === true;

    const fetchFn = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      checkReady();
      ensureAppAuthorized();
      const caller = callerAgentOf(init?.headers);
      if (allowedCallers.size > 0) {
        if (!caller || !allowedCallers.has(caller)) {
          return errorResponse(
            403,
            "caller_not_allowed",
            "调用方不在 OMNIGRAVITY_ALLOWED_CALLERS 白名单中 caller not allowed",
          );
        }
      }
      const sessionKey = sessions.take(fetchFn, init?.headers);
      const auth = await getAuth();
      if (!auth) {
        invalidateAccountState(authAccountId(createdAuth));
        markInvalidated(createdAuth);
        throw failure("account_removed", 404, "账号已退出或凭据已移除 account removed");
      }
      if (
        auth.subject !== createdAuth.subject ||
        auth.authVersion !== createdAuth.authVersion ||
        auth.credentialRef !== createdAuth.credentialRef
      ) {
        invalidateAccountState(authAccountId(createdAuth));
        markInvalidated(createdAuth);
        throw failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
      }
      validateAuthRecord(auth);
      if (!slot || typeof scope !== "function" || scope(PROVIDER_ID) !== slot || await checkHostAuthCurrent(input.client, auth) !== "ok") {
        throw failure("auth_changed", 401, "无法确认当前账号身份 auth changed");
      }
      if (isInvalidated(auth)) {
        throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired", { signIn: "expired" });
      }
      const { accountId, authVersion } = noteAuth(auth);
      const secret = await loadCurrentSecret(auth);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      if (Buffer.byteLength(rawBody) > MAX_RESPONSE_BYTES) return errorResponse(413, "invalid_request", "请求体过大");
      let request: ChatCompletionRequest;
      try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return errorResponse(400, "invalid_request", "请求体无效 invalid request body");
        }
        // 导入模式按上游协议处理，而非依赖可能缺失的客户端标记。显式白名单已在前面校验。
        if (compat || isAntigravityCallerName(caller)) {
          const record = parsed as Record<string, unknown>;
          delete record.service_tier;
          delete record.metadata;
          delete record.store;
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
      if (isClaudeModelName(request.model) && !isAntigravityCallerName(caller)) {
        return errorResponse(
          403,
          "claude_caller_not_allowed",
          "Claude 模型仅允许 Google Antigravity Desktop 或 CLI 调用",
        );
      }
      const stream = request.stream === true;

      let catalog = catalogs.get(accountId, authVersion);
      if (catalog && catalog.project !== projectOf(auth)) {
        catalogs.invalidate(accountId);
        catalog = undefined;
      }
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
      const latestAuth = await getAuth();
      if (!latestAuth) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("account_removed", 404, "账号已退出或凭据已移除 account removed");
      }
      if (
        latestAuth.subject !== auth.subject ||
        latestAuth.authVersion !== auth.authVersion ||
        latestAuth.credentialRef !== auth.credentialRef ||
        latestAuth.project !== auth.project
      ) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("auth_changed", 401, "授权已变化 auth identity changed", { category: "auth" });
      }
      if (latestAuth.revision !== auth.revision) throw failure("auth_changed", 401, "凭据刚刚轮换");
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
          sessionKey,
          antigravityCompat: compat,
        });
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }

      const requestTimeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      let upstream: Response;
      try {
        // 宿主会复用 loader。每次发起推理时读取已保存的开关，不能修改共享 transport 或全局代理。
        const option = input.magpie?.option;
        const useRelay = resolved.family === "gemini" && typeof option === "function" &&
          option(PROVIDER_ID, GEMINI_RELAY_OPTION) === true;
        if (useRelay && !geminiRelay) {
          return errorResponse(503, "relay_unavailable", "Gemini 专用转发端口未配置或无效");
        }
        upstream = await transportWithDeadline(
          runtime,
          built.endpoint,
          {
            ...(useRelay ? { proxy: geminiRelay } : {}),
            method: "POST",
            headers: {
              authorization: `Bearer ${secret.accessToken}`,
              "content-type": "application/json",
              accept: stream ? "text/event-stream" : "application/json",
              "user-agent": UPSTREAM_USER_AGENT,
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
        return buildUpstreamErrorResponse(upstream, runtime.now(), requestTimeoutMs, init?.signal ?? undefined);
      }

      const conversationKey = compat ? "antigravity" : signatureConversationKey(sessionKey, request.messages);
      const onToolCalls = (calls: unknown[]): void => {
        if (!compat && !sessionKey) return;
        signatures.remember(accountKey, resolved.upstreamModel, calls as ToolCallInput[], {
          conversationKey,
          now: runtime.now(),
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
          privateTools: Boolean(offline),
          onToolCalls,
        };
        const preflight = await preflightUpstreamSse(upstream, transformOptions);
        if (preflight.error) {
          return errorResponse(preflight.error.status, preflight.error.code, preflight.error.message);
        }
        return preflight.response!;
      }
      try {
        return await transformUpstreamJsonToChat(upstream, {
          model: request.model,
          family: resolved.family,
          now: runtime.now,
          privateTools: Boolean(offline),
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

    sessions.register(fetchFn);
    return {
      apiKey: "omnigravity-oauth",
      baseURL: PROVIDER_API,
      fetch: fetchFn,
    };
  };

  return {
    config: configHook,
    "chat.headers": sessions.headers,
    auth: {
      provider: PROVIDER_ID,
      options: [{
        key: GEMINI_RELAY_OPTION,
        label: "Gemini 使用专用出口",
        description: "仅转发 OmniGravity 的 Gemini 推理请求。需已部署本地专用转发，连接失败时不会自动改为直连。",
        default: false,
      }],
      // 邮箱可能变更或被重新分配；新旧格式都按 Google 主体合并。
      same: (a, b) => typeof a?.subject === "string" && a.subject.length > 0 && a.subject === b?.subject,
      methods: [
        {
          type: "oauth",
          label: imported ? "导入 Google 账号 JSON" : "Google",
          authorize,
        },
      ],
      refresh: refreshAuth,
      import: importHook,
      importFrom: "选择或粘贴 OmniProxy 导出的 Google 账号 JSON。导入时会向 Google 验证账号和项目，请仅在可信的 Magpie 实例中操作。",
      keepAlive: true,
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
