import http from "node:http";
import { createHash } from "node:crypto";
import { FIXED_ENDPOINTS } from "../config";
import { failure, isPluginError } from "../errors";
import type { AuthCallbackResult, AuthorizationSession } from "../types";
import type { LoopbackBinder, LoopbackServer, ResolvedRuntime } from "../runtime";
import { createCredentialVault } from "./credentials";
import { evaluateAuthorizationReadiness, REQUIRED_SCOPES } from "./permissions";

export interface ExistingAuthorization {
  subject?: string;
  authVersion?: string;
  credentialRef?: string;
  accountId?: string;
}

export interface AuthorizedRecord {
  credentialRef: string;
  expires: number;
  subject: string;
  email: string;
  project: string;
  plan: string;
  tier?: string;
  authVersion: string;
  scopes: string[];
  accountId: string;
}

export interface OAuthStartOptions {
  runtime: ResolvedRuntime;
  inputs?: Record<string, unknown>;
  signal?: AbortSignal;
  existingAccount?: ExistingAuthorization;
  accountKey?: string;
  resolveExisting?: (subject: string) => ExistingAuthorization | undefined;
  afterPersist?: (record: AuthorizedRecord) => Promise<void> | void;
  onAuthorized?: (record: AuthorizedRecord) => Promise<void> | void;
}

export interface TokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

const REDIRECT_PATH = "/oauth2callback";
const MAX_AUTH_SESSION_MS = 15 * 60 * 1000;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function failureResult(error: unknown): AuthCallbackResult {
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
    return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
  }
  return { type: "failed", error: "授权失败 authorization failed", code: "authorization_failed" };
}

export function planForTier(tier: string | undefined): string {
  const normalized = (tier ?? "").trim().toLowerCase();
  if (normalized === "g1-ultra-tier" || normalized === "ultra-20x" || normalized === "ultra 20x") return "Ultra 20x";
  if (normalized === "g1-ultra-5x-tier" || normalized === "ultra-5x" || normalized === "ultra 5x") return "Ultra 5x";
  if (normalized === "g1-pro-tier" || normalized === "pro") return "Pro";
  if (normalized === "free-tier" || normalized === "free") return "Free";
  return tier && tier.trim().length > 0 ? tier.trim() : "Unknown";
}

function bumpVersion(previous: string): string {
  const match = /^(.*?)(\d+)$/.exec(previous);
  if (match) {
    const next = Number.parseInt(match[2], 10) + 1;
    return `${match[1]}${next}`;
  }
  return `${previous}.2`;
}

export function buildAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: string[];
}): string {
  const url = new URL(FIXED_ENDPOINTS.auth);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

function createNodeLoopbackBinder(): LoopbackBinder {
  return {
    async bind(handler: (req: unknown, res: unknown) => void): Promise<LoopbackServer> {
      const server = http.createServer((req, res) => handler(req, res));
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.removeListener("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
      });
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      if (!port) {
        server.close();
        throw Object.assign(new Error("loopback port unavailable"), { code: "EADDRINUSE" });
      }
      return {
        port,
        close: async () => {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections?.();
            server.closeAllConnections?.();
          });
        },
      };
    },
  };
}

interface NodeLikeRequest {
  method?: string;
  url?: string;
}

interface NodeLikeResponse {
  writeHead?: (status: number, headers: Record<string, string>) => void;
  end?: (body?: string) => void;
  on?: (event: string, listener: () => void) => void;
}

async function safeJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function completeAuthorization(input: {
  runtime: ResolvedRuntime;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId: string;
  clientSecret?: string;
  signal?: AbortSignal;
  existingAccount?: ExistingAuthorization;
  existingSubject?: string;
  existingAuthVersion?: string;
  resolveExisting?: (subject: string) => ExistingAuthorization | undefined;
  afterPersist?: (record: AuthorizedRecord) => Promise<void> | void;
  onAuthorized?: (record: AuthorizedRecord) => Promise<void> | void;
}): Promise<AuthCallbackResult> {
  const { runtime } = input;
  if (!input.code) {
    return { type: "failed", error: "缺少授权码 missing authorization code", code: "missing_code" };
  }
  if (input.signal?.aborted) {
    return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
  }
  try {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      client_id: input.clientId,
    });
    if (input.clientSecret) form.set("client_secret", input.clientSecret);

    let tokenResponse: Response;
    try {
      tokenResponse = await runtime.transport(runtime.endpoints.token, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
        signal: input.signal,
        redirect: "manual",
      });
    } catch {
      if (input.signal?.aborted) {
        return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
      }
      return {
        type: "failed",
        error: "授权码兑换失败 exchange failed (token request error)；请重新授权 reauthorization required",
        code: "token_exchange_failed",
      };
    }
    if (input.signal?.aborted) {
      return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    if (!tokenResponse.ok) {
      const body = await safeJson(tokenResponse);
      const errorCode = typeof body?.error === "string" ? body.error : "";
      if (errorCode === "invalid_grant") {
        return {
          type: "failed",
          error: "授权码兑换失败 exchange failed (invalid_grant)；请重新授权 reauthorization required",
          code: "exchange_failed",
        };
      }
      return {
        type: "failed",
        error: "授权码兑换失败 exchange failed (token endpoint rejected)；请重新授权 reauthorization required",
        code: "token_exchange_failed",
      };
    }
    const tokenBody = await safeJson(tokenResponse);
    if (!tokenBody) {
      return { type: "failed", error: "授权码兑换失败 exchange failed (invalid token response)", code: "token_exchange_failed" };
    }
    const accessToken = typeof tokenBody.access_token === "string" ? tokenBody.access_token : "";
    if (!accessToken) {
      return { type: "failed", error: "授权码兑换失败 exchange failed (missing access token)", code: "token_exchange_failed" };
    }
    const refreshToken = typeof tokenBody.refresh_token === "string" ? tokenBody.refresh_token : "";
    if (!refreshToken) {
      return {
        type: "failed",
        error: "缺少离线刷新能力 missing refresh capability (offline refresh_token)；请重新授权 reauthorization required",
        code: "missing_refresh_capability",
      };
    }
    const expiresIn = tokenBody.expires_in;
    if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      return {
        type: "failed",
        error: "有效期非法 invalid expiry (expires_in)；请重新授权 reauthorization required",
        code: "invalid_expiry",
      };
    }
    const expiresAt = runtime.now() + expiresIn * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= 1e12) {
      return { type: "failed", error: "有效期非法 invalid expiry", code: "invalid_expiry" };
    }
    const tokenScopes =
      typeof tokenBody.scope === "string" && tokenBody.scope.trim().length > 0
        ? tokenBody.scope.split(/\s+/).filter(Boolean)
        : [];
    const missingTokenScopes = REQUIRED_SCOPES.filter((scope) => !tokenScopes.includes(scope));
    if (missingTokenScopes.length > 0) {
      return {
        type: "failed",
        error: `缺少所需权限 scope/cloud-platform (permission): ${missingTokenScopes.join(" ")}`,
        code: "scope_mismatch",
      };
    }
    if (input.signal?.aborted) {
      return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
    }

    let identityResponse: Response;
    try {
      identityResponse = await runtime.transport(runtime.endpoints.userInfo, {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        signal: input.signal,
        redirect: "manual",
      });
    } catch {
      return { type: "failed", error: "身份验证失败 identity verification failed (network)", code: "identity_unavailable" };
    }
    if (!identityResponse.ok) {
      return { type: "failed", error: "身份验证失败 identity verification failed", code: "identity_unavailable" };
    }
    const identity = await safeJson(identityResponse);
    const subject = typeof identity?.id === "string" ? identity.id.trim() : "";
    const email = typeof identity?.email === "string" ? identity.email.trim() : "";
    if (!subject || !email) {
      return { type: "failed", error: "身份信息不完整 identity subject/email missing", code: "invalid_identity" };
    }
    if (identity?.verified_email !== true) {
      return { type: "failed", error: "邮箱未验证 email not verified；请重新授权", code: "email_not_verified" };
    }
    if (input.existingSubject && subject !== input.existingSubject) {
      return {
        type: "failed",
        error: "身份主体变化 subject identity changed；请重新授权 reauthorization required",
        code: "subject_changed",
      };
    }

    let projectResponse: Response;
    try {
      projectResponse = await runtime.transport(`${runtime.endpoints.control}/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({}),
        signal: input.signal,
        redirect: "manual",
      });
    } catch {
      return { type: "failed", error: "项目不可用或无访问权限 project unavailable (network)", code: "project_unavailable" };
    }
    if (!projectResponse.ok) {
      return { type: "failed", error: "项目不可用或无访问权限 project unavailable/access denied", code: "project_unavailable" };
    }
    const projectBody = await safeJson(projectResponse);
    const project =
      typeof projectBody?.cloudaicompanionProject === "string" ? projectBody.cloudaicompanionProject.trim() : "";
    if (!project) {
      return {
        type: "failed",
        error: "项目不可用或无访问权限 project unavailable (no accessible project)",
        code: "project_unavailable",
      };
    }
    const paidTier = projectBody?.paidTier as Record<string, unknown> | undefined;
    const currentTier = projectBody?.currentTier as Record<string, unknown> | undefined;
    const tier =
      (typeof paidTier?.id === "string" && paidTier.id) ||
      (typeof currentTier?.id === "string" && currentTier.id) ||
      "";
    const plan = planForTier(tier);
    const scopes = tokenScopes;

    const existing: ExistingAuthorization | undefined =
      input.existingAccount && (!input.existingAccount.subject || input.existingAccount.subject === subject)
        ? input.existingAccount
        : input.resolveExisting?.(subject);
    const authVersion = existing?.authVersion ? bumpVersion(existing.authVersion) : "v1";
    const refNonce = Buffer.from(runtime.randomBytes(8)).toString("base64url");
    const credentialRef = `og-cred-${subject}-${authVersion}-${refNonce}`;
    const accountId = existing?.accountId ?? subject;
    if (input.signal?.aborted) {
      return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    const record: AuthorizedRecord = {
      credentialRef,
      expires: expiresAt,
      subject,
      email,
      project,
      plan,
      tier,
      authVersion,
      scopes,
      accountId,
    };
    const vault = createCredentialVault(runtime.secretStore);
    try {
      await vault.save(
        credentialRef,
        {
          accessToken,
          refreshToken,
          expiresAt,
          subject,
          email,
          project,
        },
        authVersion,
      );
    } catch (error) {
      return failureResult(error);
    }
    if (input.signal?.aborted) {
      try {
        await vault.remove(credentialRef);
      } catch {
        // rollback is best-effort
      }
      return { type: "failed", error: "授权已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    if (input.afterPersist) {
      try {
        await input.afterPersist(record);
      } catch (error) {
        try {
          await vault.remove(credentialRef);
        } catch {
          // rollback is best-effort
        }
        return failureResult(error);
      }
    }
    if (input.onAuthorized) {
      try {
        await input.onAuthorized(record);
      } catch {
        // post-persist bookkeeping must not turn a saved authorization into a failure
      }
    }
    return {
      type: "success",
      credentialRef,
      expires: expiresAt,
      subject,
      email,
      project,
      plan,
      tier,
      authVersion,
      scopes,
      accountId,
      refresh: "",
    };
  } catch (error) {
    return failureResult(error);
  }
}

export async function exchangeAuthorizationCode(input: {
  runtime: ResolvedRuntime;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId: string;
  clientSecret?: string;
  signal?: AbortSignal;
}): Promise<AuthCallbackResult> {
  return completeAuthorization(input);
}

export async function refreshOAuthToken(input: {
  runtime: ResolvedRuntime;
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  signal?: AbortSignal;
}): Promise<TokenResult> {
  const { runtime } = input;
  if (!input.refreshToken) {
    throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired (missing refresh token)", {
      signIn: "expired",
    });
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  });
  if (input.clientSecret) form.set("client_secret", input.clientSecret);

  let response: Response;
  try {
    response = await runtime.transport(runtime.endpoints.token, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      signal: input.signal,
      redirect: "manual",
    });
  } catch {
    throw failure("credential_temporarily_unavailable", 503, "刷新临时失败 refresh temporarily unavailable", {
      category: "auth",
    });
  }

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    const body = await safeJson(response);
    const errorCode = typeof body?.error === "string" ? body.error : "";
    if (
      errorCode === "invalid_grant" ||
      errorCode === "unauthorized_client" ||
      errorCode === "access_denied" ||
      response.status === 401 ||
      response.status === 403
    ) {
      throw failure("sign_in_expired", 401, "登录已失效，请重新授权 sign-in expired (invalid_grant)", {
        signIn: "expired",
      });
    }
    throw failure("credential_temporarily_unavailable", 503, "刷新临时失败 refresh temporarily unavailable", {
      category: "auth",
    });
  }
  if (!response.ok) {
    throw failure("credential_temporarily_unavailable", 503, "刷新临时失败 refresh temporarily unavailable", {
      category: "auth",
    });
  }
  const body = await safeJson(response);
  if (!body) {
    throw failure("credential_refresh_failed", 502, "刷新响应无效 invalid refresh response", { category: "auth" });
  }
  const refreshScopes =
    typeof body.scope === "string" && body.scope.trim().length > 0
      ? body.scope.split(/\s+/).filter(Boolean)
      : [];
  const missingRefreshScopes = REQUIRED_SCOPES.filter((scope) => !refreshScopes.includes(scope));
  if (missingRefreshScopes.length > 0) {
    throw failure(
      "scope_mismatch",
      403,
      `刷新后权限 scope 不足 (permission): ${missingRefreshScopes.join(" ")}`,
      { signIn: "expired" },
    );
  }
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  if (!accessToken) {
    throw failure("credential_refresh_failed", 502, "刷新响应无效 invalid refresh response", { category: "auth" });
  }
  const expiresIn = body.expires_in;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw failure("invalid_expiry", 502, "有效期非法 invalid expiry", { category: "auth" });
  }
  const expiresAt = runtime.now() + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= 1e12) {
    throw failure("invalid_expiry", 502, "有效期非法 invalid expiry", { category: "auth" });
  }
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? body.refresh_token : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt,
  };
}

export async function startLoopbackAuthorization(options: OAuthStartOptions): Promise<AuthorizationSession> {
  const { runtime } = options;
  const app = runtime.oauthApp;
  if (!app) {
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
  const scopes = app.scopes && app.scopes.length > 0 ? [...app.scopes] : [...REQUIRED_SCOPES];
  const readiness = evaluateAuthorizationReadiness({
    oauthAppApproved: app.approved === true,
    internalApiPermitted: app.internalApiPermitted === true,
    accountAuthorized: true,
    grantedScopes: scopes,
    requiredScopes: [...REQUIRED_SCOPES],
  });
  if (!readiness.allowed) {
    throw failure(
      "authorization_blocked",
      403,
      `授权许可不足：${readiness.blockers.map((item) => item.message).join("；")} (cloud app authorization permission)`,
      { blockers: readiness.blockers.map((item) => item.message) },
    );
  }

  const state = base64url(runtime.randomBytes(24));
  const codeVerifier = base64url(runtime.randomBytes(32));
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  let redirectUri = "";
  let result: AuthCallbackResult | undefined;
  let finalized = false;
  let cancelled = false;
  let timedOut = false;
  let exchangePromise: Promise<AuthCallbackResult> | undefined;
  let server: LoopbackServer | undefined;
  let serverClosed = false;
  let activeRequests = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sessionAbort = new AbortController();
  let resolveResult!: (value: AuthCallbackResult) => void;
  const resultPromise = new Promise<AuthCallbackResult>((resolve) => {
    resolveResult = resolve;
  });

  const closeServerIfIdle = (): void => {
    if (!server || serverClosed) return;
    if (!finalized && !cancelled && !timedOut) return;
    if (activeRequests > 0) return;
    serverClosed = true;
    void server.close().catch(() => undefined);
  };

  const finalize = (outcome: AuthCallbackResult): void => {
    if (finalized) return;
    finalized = true;
    result = outcome;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveResult(outcome);
    closeServerIfIdle();
  };

  const cancelSession = (reason?: string): void => {
    if (finalized) return;
    cancelled = true;
    sessionAbort.abort();
    const superseded = reason === "replaced" || reason === "superseded";
    finalize({
      type: "failed",
      error: superseded ? "已被新的登录替代 (superseded)" : "已取消授权 (cancelled)",
      code: superseded ? "superseded" : "cancelled",
      cancelled: true,
    });
  };

  const beginExchange = (code: string): Promise<AuthCallbackResult> => {
    if (exchangePromise) return exchangePromise;
    if (finalized || cancelled || timedOut) {
      return Promise.resolve(
        result ?? { type: "failed", error: "授权会话已结束 (session closed)", code: "session_closed", cancelled: true },
      );
    }
    exchangePromise = completeAuthorization({
      runtime,
      code,
      redirectUri,
      codeVerifier,
      clientId: app.clientId,
      clientSecret: app.clientSecret,
      signal: sessionAbort.signal,
      existingAccount: options.existingAccount,
      existingSubject: options.existingAccount?.subject,
      resolveExisting: options.resolveExisting,
      afterPersist: options.afterPersist,
      onAuthorized: options.onAuthorized,
    })
      .then((outcome) => {
        finalize(outcome);
        return outcome;
      })
      .catch((error: unknown) => {
        const failed = failureResult(error);
        finalize(failed);
        return failed;
      });
    return exchangePromise;
  };

  const handler = (rawReq: unknown, rawRes: unknown): void => {
    const req = rawReq as NodeLikeRequest;
    const res = rawRes as NodeLikeResponse;
    activeRequests += 1;
    let responded = false;
    let decremented = false;
    const decrement = (): void => {
      if (decremented) return;
      decremented = true;
      activeRequests = Math.max(0, activeRequests - 1);
      closeServerIfIdle();
    };
    res.on?.("finish", decrement);
    res.on?.("close", decrement);
    const send = (status: number, body: string): void => {
      if (responded) return;
      responded = true;
      try {
        res.writeHead?.(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          connection: "close",
        });
        res.end?.(body);
      } catch {
        decrement();
      }
    };

    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET") {
          send(405, "<html><body>仅支持 GET (method not allowed)</body></html>");
          return;
        }
        let url: URL;
        try {
          url = new URL(req.url ?? "/", `http://127.0.0.1:${server?.port ?? 0}`);
        } catch {
          send(400, "<html><body>回调地址无效 invalid callback</body></html>");
          return;
        }
        if (url.pathname !== REDIRECT_PATH) {
          send(400, "<html><body>回调路径无效 invalid callback path</body></html>");
          return;
        }
        if (finalized) {
          send(410, "<html><body>授权会话已结束 session already finished</body></html>");
          return;
        }
        const states = url.searchParams.getAll("state");
        if (states.length !== 1 || states[0] !== state) {
          send(400, "<html><body>state 无效 invalid state</body></html>");
          return;
        }
        const errors = url.searchParams.getAll("error");
        if (errors.length > 1) {
          send(400, "<html><body>回调参数无效 invalid callback parameters</body></html>");
          return;
        }
        if (errors.length === 1) {
          const errorValue = errors[0];
          if (errorValue === "access_denied") {
            finalize({
              type: "failed",
              error: "用户拒绝授权 (access_denied)",
              code: "access_denied",
              cancelled: true,
            });
            send(200, "<html><body>已拒绝授权 (access denied)</body></html>");
            return;
          }
          finalize({
            type: "failed",
            error: "授权失败 authorization failed (provider error)",
            code: "authorization_failed",
          });
          send(400, "<html><body>授权失败 (authorization failed)</body></html>");
          return;
        }
        const codes = url.searchParams.getAll("code");
        if (codes.length !== 1 || codes[0].length === 0) {
          send(400, "<html><body>缺少或重复授权码 missing or duplicate code</body></html>");
          return;
        }
        const outcome = await beginExchange(codes[0]);
        if (outcome.type === "success") {
          send(200, "<html><body>授权成功，可关闭此页面 (authorization complete)</body></html>");
        } else {
          send(400, "<html><body>授权失败，请回到 Magpie 查看原因 (authorization failed)</body></html>");
        }
      } catch {
        send(500, "<html><body>授权处理失败 (authorization error)</body></html>");
      }
    })();
  };

  const binder = runtime.loopback ?? createNodeLoopbackBinder();
  try {
    server = await binder.bind(handler);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string } | null)?.code;
    throw failure(
      "loopback_bind_failed",
      503,
      `无法绑定回环端口 (bind/listen/port ${code ?? "bind"} EADDRINUSE): ${message}`,
    );
  }
  redirectUri = `http://127.0.0.1:${server.port}${REDIRECT_PATH}`;

  const timeoutMs =
    runtime.oauthTimeoutMs > 0 && runtime.oauthTimeoutMs <= MAX_AUTH_SESSION_MS
      ? runtime.oauthTimeoutMs
      : MAX_AUTH_SESSION_MS;
  timer = setTimeout(() => {
    timedOut = true;
    sessionAbort.abort();
    finalize({
      type: "failed",
      error: "授权超时 (authorization timeout)",
      code: "oauth_timeout",
    });
  }, timeoutMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }

  if (options.signal) {
    const onAbort = () => cancelSession("cancelled");
    if (options.signal.aborted) {
      queueMicrotask(onAbort);
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const url = buildAuthorizationUrl({
    clientId: app.clientId,
    redirectUri,
    state,
    codeChallenge,
    scopes,
  });

  const callback = async (code?: string, callbackOptions?: { signal?: AbortSignal }): Promise<AuthCallbackResult> => {
    if (result) return result;
    if (finalized) {
      return (
        result ?? { type: "failed", error: "授权会话已结束 (session closed)", code: "session_closed", cancelled: true }
      );
    }
    if (callbackOptions?.signal?.aborted) {
      cancelSession("cancelled");
      return result ?? { type: "failed", error: "已取消授权 (cancelled)", code: "cancelled", cancelled: true };
    }
    if (exchangePromise) return exchangePromise;
    if (typeof code === "string" && code.length > 0) {
      return {
        type: "failed",
        error: "回调尚未通过本次回环校验 callback not validated by loopback",
        code: "callback_unverified",
      };
    }
    if (callbackOptions?.signal) {
      const waitSignal = callbackOptions.signal;
      if (waitSignal.aborted) {
        cancelSession("cancelled");
        return result ?? { type: "failed", error: "已取消授权 (cancelled)", code: "cancelled", cancelled: true };
      }
      return new Promise<AuthCallbackResult>((resolve) => {
        let settled = false;
        const finish = (value: AuthCallbackResult): void => {
          if (settled) return;
          settled = true;
          waitSignal.removeEventListener("abort", onAbortWait);
          resolve(value);
        };
        const onAbortWait = (): void => {
          cancelSession("cancelled");
          finish(result ?? { type: "failed", error: "已取消授权 (cancelled)", code: "cancelled", cancelled: true });
        };
        waitSignal.addEventListener("abort", onAbortWait, { once: true });
        void resultPromise.then((value) => finish(value));
      });
    }
    return resultPromise;
  };

  return {
    url,
    instructions:
      "请在浏览器打开授权链接完成登录。若浏览器停在无法访问的 127.0.0.1 回环地址，请把完整回调地址复制回 Magpie 受保护的登录面板。",
    method: "auto",
    callback,
    cancel: (reason?: string) => cancelSession(reason),
  };
}
