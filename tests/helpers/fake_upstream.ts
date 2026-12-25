import { T } from "./clock";
import { accountSeed, availableModelsRaw, errorJson, generateResponseJson, jsonResponse, quotaSummaryRaw, sseFrame, sseResponse } from "./fixtures";
import type { AccountSeed } from "./fixtures";
import type { Transport } from "../../src/runtime";

export const KNOWN_ORIGINS = new Set([
  "https://accounts.google.com",
  "https://oauth2.googleapis.com",
  "https://www.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
  "https://daily-cloudcode-pa.googleapis.com",
]);

export class ExternalNetworkDeniedError extends Error {
  constructor(readonly url: string) {
    super(`External network denied in tests: ${url}`);
    this.name = "ExternalNetworkDeniedError";
  }
}

export interface UpstreamCall {
  url: string;
  origin: string;
  path: string;
  method: string;
  headers: Headers;
  bodyText?: string;
  json?: unknown;
  form?: URLSearchParams;
  signal?: AbortSignal;
  redirect?: string;
}

export interface GenerateCall extends UpstreamCall {
  accountId: string;
  accessToken: string;
  project?: string;
  model?: string;
  envelope?: Record<string, unknown>;
  request?: Record<string, unknown>;
  callIndex: number;
}

export interface RefreshCall extends UpstreamCall {
  accountId: string;
  refreshToken: string;
  callIndex: number;
}

export interface TokenCall extends UpstreamCall {
  grantType?: string;
  code?: string;
  refreshToken?: string;
  redirectUri?: string;
  codeVerifier?: string;
  clientId?: string;
  accountId?: string;
}

export interface ModelsCall extends UpstreamCall {
  accountId: string;
  project?: string;
  entitlement?: unknown;
}

export interface QuotaCall extends UpstreamCall {
  accountId: string;
  project?: string;
}

export interface ProjectCall extends UpstreamCall {
  accountId: string;
}

export interface UpstreamErrorConfig {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface UpstreamAccount extends AccountSeed {
  accessTokens: Set<string>;
  refreshTokens: Set<string>;
  version: number;
  verified: boolean;
  revoked: boolean;
  tokenError?: UpstreamErrorConfig;
  refreshError?: UpstreamErrorConfig;
  refreshDelayMs?: number;
  omitRefreshOnRefresh?: boolean;
  omitRefreshOnCode?: boolean;
  expiresInOverride?: number;
  projectUnavailable?: boolean;
  projectOverride?: Partial<{ project: string; tier: string; plan: string; allowedTiers: unknown[]; onboardDone: boolean }>;
  modelsError?: "timeout" | UpstreamErrorConfig | null;
  quotaError?: "timeout" | UpstreamErrorConfig | null;
  modelsHandler?: (call: ModelsCall) => Promise<Response> | Response;
  quotaHandler?: (call: QuotaCall) => Promise<Response> | Response;
  generateHandler?: (call: GenerateCall) => Promise<Response> | Response;
}

function bodyToText(body: BodyInit | null | undefined): string | undefined {
  if (body == null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  return String(body);
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

function timeoutError(): DOMException {
  return new DOMException("The operation timed out", "TimeoutError");
}

export class FakeUpstream {
  readonly accounts = new Map<string, UpstreamAccount>();
  readonly calls: UpstreamCall[] = [];
  readonly tokenCalls: TokenCall[] = [];
  readonly refreshCalls: RefreshCall[] = [];
  readonly modelsCalls: ModelsCall[] = [];
  readonly quotaCalls: QuotaCall[] = [];
  readonly generateCalls: GenerateCall[] = [];
  readonly projectCalls: ProjectCall[] = [];
  readonly externalCalls: string[] = [];
  readonly pendingAuthCodes = new Map<string, string>();
  private readonly consumedCodes = new Set<string>();
  private codeCounter = 0;
  private globalGenerateHandler?: (call: GenerateCall) => Promise<Response> | Response;
  private readonly transportFaults: Array<{ match: (url: string, init?: RequestInit) => boolean; error: Error }> = [];

  constructor(seeds: AccountSeed[] = [accountSeed("A"), accountSeed("B")]) {
    for (const seed of seeds) this.registerAccount(seed);
  }

  readonly transport: Transport = async (input, init) => this.handle(input, init);

  registerAccount(seed: AccountSeed): UpstreamAccount {
    const existing = this.accounts.get(seed.id);
    if (existing) return existing;
    const account: UpstreamAccount = {
      ...seed,
      accessTokens: new Set([seed.accessToken]),
      refreshTokens: new Set([seed.refreshToken]),
      version: 1,
      verified: true,
      revoked: false,
    };
    this.accounts.set(seed.id, account);
    return account;
  }

  account(id: string): UpstreamAccount {
    const account = this.accounts.get(id);
    if (!account) throw new Error(`unknown fake upstream account ${id}`);
    return account;
  }

  issueCode(accountId: string, code?: string): string {
    this.account(accountId);
    const value = code ?? `code-${accountId}`;
    this.pendingAuthCodes.set(value, accountId);
    this.consumedCodes.delete(value);
    return value;
  }

  setTokenError(accountId: string, error: UpstreamErrorConfig | null): void {
    this.account(accountId).tokenError = error ?? undefined;
  }

  setRefreshError(accountId: string, error: UpstreamErrorConfig | null): void {
    this.account(accountId).refreshError = error ?? undefined;
  }

  setRefreshDelay(accountId: string, ms: number): void {
    this.account(accountId).refreshDelayMs = ms;
  }

  setOmitRefreshOnRefresh(accountId: string, omit: boolean): void {
    this.account(accountId).omitRefreshOnRefresh = omit;
  }

  setOmitRefreshOnCode(accountId: string, omit: boolean): void {
    this.account(accountId).omitRefreshOnCode = omit;
  }

  setExpiresIn(accountId: string, seconds: number | undefined): void {
    this.account(accountId).expiresInOverride = seconds;
  }

  setVerified(accountId: string, verified: boolean): void {
    this.account(accountId).verified = verified;
  }

  setIdentity(accountId: string, identity: Partial<{ subject: string; email: string; verified: boolean }>): void {
    Object.assign(this.account(accountId), identity);
  }

  setProjectBehavior(
    accountId: string,
    behavior: Partial<{ projectUnavailable: boolean; project: string; tier: string; plan: string; allowedTiers: unknown[]; onboardDone: boolean }> | null,
  ): void {
    const account = this.account(accountId);
    if (!behavior) {
      account.projectUnavailable = undefined;
      account.projectOverride = undefined;
      return;
    }
    if (behavior.projectUnavailable !== undefined) account.projectUnavailable = behavior.projectUnavailable;
    account.projectOverride = {
      ...(account.projectOverride ?? {}),
      ...behavior,
    };
  }

  setModelsResponse(accountId: string, raw: unknown): void {
    this.account(accountId).modelsResponse = raw;
  }

  setModelsError(accountId: string, error: "timeout" | UpstreamErrorConfig | null): void {
    this.account(accountId).modelsError = error ?? undefined;
  }

  setQuotaResponse(accountId: string, raw: unknown): void {
    this.account(accountId).quotaResponse = raw;
  }

  setQuotaError(accountId: string, error: "timeout" | UpstreamErrorConfig | null): void {
    this.account(accountId).quotaError = error ?? undefined;
  }

  setModelsHandler(accountId: string, handler: ((call: ModelsCall) => Promise<Response> | Response) | undefined): void {
    this.account(accountId).modelsHandler = handler;
  }

  setQuotaHandler(accountId: string, handler: ((call: QuotaCall) => Promise<Response> | Response) | undefined): void {
    this.account(accountId).quotaHandler = handler;
  }

  addTransportFault(match: (url: string, init?: RequestInit) => boolean, error: Error): void {
    this.transportFaults.push({ match, error });
  }

  clearTransportFaults(): void {
    this.transportFaults.length = 0;
  }

  setGenerateHandler(accountId: string | "*", handler: ((call: GenerateCall) => Promise<Response> | Response) | undefined): void {
    if (accountId === "*") {
      this.globalGenerateHandler = handler;
    } else {
      this.account(accountId).generateHandler = handler;
    }
  }

  revoke(accountId: string): void {
    const account = this.account(accountId);
    account.revoked = true;
  }

  private async delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (signal?.aborted) throw abortError();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        cleanup();
        reject(abortError());
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private issueTokens(account: UpstreamAccount, options: { includeRefresh: boolean }): {
    accessToken: string;
    refreshToken?: string;
    expiresIn: number;
  } {
    account.version += 1;
    const accessToken = `access-${account.id}-v${account.version}`;
    const refreshToken = `refresh-${account.id}-v${account.version}`;
    account.accessTokens.add(accessToken);
    account.accessToken = accessToken;
    if (options.includeRefresh) {
      account.refreshTokens.add(refreshToken);
      account.refreshToken = refreshToken;
    }
    return {
      accessToken,
      refreshToken: options.includeRefresh ? refreshToken : undefined,
      expiresIn: account.expiresInOverride ?? 3600,
    };
  }

  private findAccountByAccess(token: string): UpstreamAccount | undefined {
    for (const account of this.accounts.values()) {
      if (account.accessTokens.has(token)) return account;
    }
    return undefined;
  }

  private findAccountByRefresh(token: string): UpstreamAccount | undefined {
    for (const account of this.accounts.values()) {
      if (account.refreshTokens.has(token)) return account;
    }
    return undefined;
  }

  private async handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const isRequest = input instanceof Request;
    const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);
    let bodyText: string | undefined;
    if (init?.body != null) {
      bodyText = bodyToText(init.body);
    } else if (isRequest && method !== "GET" && method !== "HEAD") {
      bodyText = await input.clone().text();
    }
    const url = new URL(urlString);
    const call: UpstreamCall = {
      url: urlString,
      origin: url.origin,
      path: url.pathname + url.search,
      method,
      headers,
      bodyText,
      signal,
      redirect: init?.redirect,
    };
    if (call.bodyText && call.bodyText.trim().startsWith("{")) {
      try {
        call.json = JSON.parse(call.bodyText);
      } catch {
        // leave json undefined
      }
    }
    if (method === "POST" && (headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
      call.form = new URLSearchParams(call.bodyText ?? "");
    }
    this.calls.push(call);

    if (!KNOWN_ORIGINS.has(url.origin)) {
      this.externalCalls.push(urlString);
      throw new ExternalNetworkDeniedError(urlString);
    }
    for (const fault of this.transportFaults) {
      if (fault.match(urlString, init)) throw fault.error;
    }
    if (signal?.aborted) throw abortError();

    const bearer = this.bearer(headers);
    if (url.origin === "https://oauth2.googleapis.com" && url.pathname === "/token" && method === "POST") {
      return this.handleToken(call);
    }
    if (url.origin === "https://www.googleapis.com" && url.pathname === "/oauth2/v2/userinfo") {
      return this.handleUserInfo(bearer);
    }
    if (url.origin === "https://cloudcode-pa.googleapis.com" && url.pathname === "/v1internal:loadCodeAssist") {
      return this.handleLoadCodeAssist(call, bearer);
    }
    if (url.origin === "https://cloudcode-pa.googleapis.com" && url.pathname === "/v1internal:onboardUser") {
      return this.handleOnboardUser(call, bearer);
    }
    if (url.origin === "https://daily-cloudcode-pa.googleapis.com" && url.pathname === "/v1internal:fetchAvailableModels") {
      return this.handleModels(call, bearer, signal);
    }
    if (url.origin === "https://daily-cloudcode-pa.googleapis.com" && url.pathname === "/v1internal:retrieveUserQuotaSummary") {
      return this.handleQuota(call, bearer, signal);
    }
    if (
      url.origin === "https://daily-cloudcode-pa.googleapis.com" &&
      (url.pathname === "/v1internal:generateContent" || url.pathname === "/v1internal:streamGenerateContent")
    ) {
      return this.handleGenerate(call, bearer, signal);
    }
    if (url.origin === "https://accounts.google.com" && url.pathname === "/o/oauth2/v2/auth") {
      return new Response("", { status: 200 });
    }
    return errorJson(404, { error: { code: 404, message: "not found" } });
  }

  private bearer(headers: Headers): string | undefined {
    const value = headers.get("authorization") ?? "";
    return value.toLowerCase().startsWith("bearer ") ? value.slice(7).trim() : undefined;
  }

  private async handleToken(call: UpstreamCall): Promise<Response> {
    const form = call.form ?? new URLSearchParams(call.bodyText ?? "");
    const grantType = form.get("grant_type") ?? undefined;
    const tokenCall: TokenCall = {
      ...call,
      grantType,
      code: form.get("code") ?? undefined,
      refreshToken: form.get("refresh_token") ?? undefined,
      redirectUri: form.get("redirect_uri") ?? undefined,
      codeVerifier: form.get("code_verifier") ?? undefined,
      clientId: form.get("client_id") ?? undefined,
    };
    this.tokenCalls.push(tokenCall);
    if (grantType === "authorization_code") {
      const code = tokenCall.code ?? "";
      const accountId = this.pendingAuthCodes.get(code);
      if (!accountId || this.consumedCodes.has(code)) {
        return errorJson(400, { error: "invalid_grant" });
      }
      const account = this.account(accountId);
      tokenCall.accountId = accountId;
      if (account.tokenError) {
        if (account.tokenError.status === 0) throw timeoutError();
        return errorJson(account.tokenError.status, account.tokenError.body ?? { error: "server_error" }, account.tokenError.headers);
      }
      this.consumedCodes.add(code);
      const tokens = this.issueTokens(account, { includeRefresh: !account.omitRefreshOnCode });
      return jsonResponse({
        access_token: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
        expires_in: tokens.expiresIn,
        token_type: "Bearer",
        scope: account.scopes.join(" "),
      });
    }
    if (grantType === "refresh_token") {
      const refresh = tokenCall.refreshToken ?? "";
      const account = this.findAccountByRefresh(refresh);
      if (!account || account.revoked) {
        return errorJson(400, { error: "invalid_grant" });
      }
      tokenCall.accountId = account.id;
      if (account.refreshError) {
        if (account.refreshError.status === 0) throw timeoutError();
        return errorJson(account.refreshError.status, account.refreshError.body ?? { error: "server_error" }, account.refreshError.headers);
      }
      const refreshCall: RefreshCall = {
        ...call,
        accountId: account.id,
        refreshToken: refresh,
        callIndex: this.refreshCalls.length,
      };
      this.refreshCalls.push(refreshCall);
      await this.delay(account.refreshDelayMs ?? 0, call.signal);
      // Rotating refresh tokens are single-use: the spent token is no longer
      // accepted after a successful refresh (unless the vendor omits a new one).
      if (!account.omitRefreshOnRefresh) account.refreshTokens.delete(refresh);
      const tokens = this.issueTokens(account, { includeRefresh: !account.omitRefreshOnRefresh });
      return jsonResponse({
        access_token: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
        expires_in: tokens.expiresIn,
        token_type: "Bearer",
        scope: account.scopes.join(" "),
      });
    }
    return errorJson(400, { error: "unsupported_grant_type" });
  }

  private handleUserInfo(bearer: string | undefined): Response {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    return jsonResponse({
      id: account.subject,
      email: account.email,
      verified_email: account.verified,
    });
  }

  private handleLoadCodeAssist(call: UpstreamCall, bearer: string | undefined): Response {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    this.projectCalls.push({ ...call, accountId: account.id });
    if (account.projectUnavailable) {
      return jsonResponse({
        currentTier: { id: account.tier },
        paidTier: { id: account.tier },
        allowedTiers: [],
      });
    }
    const override = account.projectOverride ?? {};
    const project = override.project ?? account.project;
    const tier = override.tier ?? account.tier;
    return jsonResponse({
      cloudaicompanionProject: project,
      currentTier: { id: tier },
      paidTier: { id: tier },
      allowedTiers: override.allowedTiers ?? [{ id: tier, isDefault: true }],
    });
  }

  private handleOnboardUser(call: UpstreamCall, bearer: string | undefined): Response {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    this.projectCalls.push({ ...call, accountId: account.id });
    const override = account.projectOverride ?? {};
    const done = override.onboardDone ?? true;
    return jsonResponse({
      done,
      response: {
        cloudaicompanionProject: override.project ?? account.project,
        currentTier: { id: override.tier ?? account.tier },
        paidTier: { id: override.tier ?? account.tier },
      },
    });
  }

  private handleModels(call: UpstreamCall, bearer: string | undefined, signal: AbortSignal | undefined): Promise<Response> | Response {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    const body = (call.json ?? {}) as { project?: string; entitlement?: unknown };
    const modelsCall: ModelsCall = {
      ...call,
      accountId: account.id,
      project: body.project,
      entitlement: body.entitlement,
    };
    this.modelsCalls.push(modelsCall);
    if (account.modelsHandler) return account.modelsHandler(modelsCall);
    if (account.modelsError === "timeout") throw timeoutError();
    if (account.modelsError && typeof account.modelsError === "object") {
      return errorJson(account.modelsError.status, account.modelsError.body ?? { error: { code: account.modelsError.status } }, account.modelsError.headers);
    }
    if (signal?.aborted) throw abortError();
    const raw =
      account.modelsResponse ??
      availableModelsRaw(["gemini-helium-high", "gemini-helium-medium", "gemini-helium-low"]);
    return jsonResponse(raw);
  }

  private handleQuota(call: UpstreamCall, bearer: string | undefined, signal: AbortSignal | undefined): Promise<Response> | Response {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    const body = (call.json ?? {}) as { project?: string };
    const quotaCall: QuotaCall = { ...call, accountId: account.id, project: body.project };
    this.quotaCalls.push(quotaCall);
    if (account.quotaHandler) return account.quotaHandler(quotaCall);
    if (account.quotaError === "timeout") throw timeoutError();
    if (account.quotaError && typeof account.quotaError === "object") {
      return errorJson(account.quotaError.status, account.quotaError.body ?? { error: { code: account.quotaError.status } }, account.quotaError.headers);
    }
    if (signal?.aborted) throw abortError();
    return jsonResponse(account.quotaResponse ?? quotaSummaryRaw());
  }

  private async handleGenerate(call: UpstreamCall, bearer: string | undefined, signal: AbortSignal | undefined): Promise<Response> {
    if (!bearer) return errorJson(401, { error: "unauthorized" });
    const account = this.findAccountByAccess(bearer);
    if (!account) return errorJson(401, { error: "unauthorized" });
    if (account.revoked) return errorJson(401, { error: "unauthorized" });
    if (signal?.aborted) throw abortError();
    const envelope = (call.json ?? {}) as Record<string, unknown>;
    const request = (envelope.request ?? {}) as Record<string, unknown>;
    const generateCall: GenerateCall = {
      ...call,
      accountId: account.id,
      accessToken: bearer,
      project: typeof envelope.project === "string" ? envelope.project : undefined,
      model: typeof envelope.model === "string" ? envelope.model : undefined,
      envelope,
      request,
      callIndex: this.generateCalls.length,
    };
    this.generateCalls.push(generateCall);
    const handler = account.generateHandler ?? this.globalGenerateHandler;
    if (handler) {
      const result = await handler(generateCall);
      return result;
    }
    if (new URL(call.url).pathname === "/v1internal:streamGenerateContent") {
      return sseResponse(
        sseFrame({
          response: {
            candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 15, cachedContentTokenCount: 4 },
            responseId: "resp-stream-1",
          },
        }),
      );
    }
    return jsonResponse(generateResponseJson("好"));
  }
}

export function makeUpstream(seeds?: AccountSeed[]): FakeUpstream {
  return new FakeUpstream(seeds ?? [accountSeed("A"), accountSeed("B")]);
}

export function makeFakeUpstream(): FakeUpstream {
  return new FakeUpstream([accountSeed("A", { expires: T + 3600_000 }), accountSeed("B", { expires: T + 3600_000 })]);
}
