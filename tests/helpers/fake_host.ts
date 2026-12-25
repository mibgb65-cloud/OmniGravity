import { AsyncLocalStorage } from "node:async_hooks";
import { OmniGravityPlugin } from "../../src/index";
import type { MagpiePluginInput } from "../../src/index";
import { FIXED_ENDPOINTS, PROVIDER_API, PROVIDER_ID, PROVIDER_NAME, PROVIDER_NPM } from "../../src/config";
import type { PluginSettings } from "../../src/config";
import { REQUIRED_SCOPES } from "../../src/auth/permissions";
import { PluginError, failure, isPluginError } from "../../src/errors";
import type {
  AuthCallbackResult,
  AuthRecord,
  ModelEntry,
  OAuthAppConfig,
  PluginHooks,
  ProviderConfig,
  ProviderConfigEntry,
  UsageOptions,
  UsageResult,
} from "../../src/types";
import type { Logger, RuntimeDeps } from "../../src/runtime";
import { FakeClock, T } from "./clock";
import { FakeSecretStore } from "./fake_secret_store";
import { FakeUpstream } from "./fake_upstream";
import { accountSeed, baseHostCapabilities, defaultAccounts } from "./fixtures";
import type { AccountSeed } from "./fixtures";
import { httpGet } from "./http";
import { withTimeout } from "./async";

export const TEST_OAUTH_APP: OAuthAppConfig = {
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  approved: true,
  internalApiPermitted: true,
  scopes: [...REQUIRED_SCOPES],
};

export interface FakeHostOptions {
  clock?: FakeClock;
  upstream?: FakeUpstream;
  secretStore?: FakeSecretStore;
  oauthApp?: OAuthAppConfig | null;
  settings?: PluginSettings;
  providerOptions?: Record<string, boolean>;
  runtime?: RuntimeDeps;
  accounts?: AccountSeed[];
  loadTwice?: boolean;
  authWriteRefused?: boolean;
  hostSaveRefused?: boolean;
  pluginOptions?: Record<string, unknown>;
  settingsReadError?: boolean;
}

export interface HostAccountState {
  id: string;
  subject: string;
  enabled: boolean;
  authState: "authenticated" | "expired" | "revoked" | "removed";
  removed: boolean;
}

export interface SignInSession {
  id: string;
  url: string;
  instructions: string;
  method: "auto" | "code";
  redirectUri: string;
  state: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scopes: string[];
  controller: AbortController;
  callback: (code?: string, options?: { signal?: AbortSignal }) => Promise<AuthCallbackResult>;
  cancel?: (reason?: string) => Promise<void> | void;
  finished: boolean;
  cancelled: boolean;
  scopeKey: string;
  result?: AuthCallbackResult;
  savedAccountId?: string;
}

export interface SignInOutcome {
  ok: boolean;
  error?: string;
  code?: string;
  blockers?: string[];
  session?: SignInSession;
  result?: AuthCallbackResult;
  savedAccountId?: string;
}

export interface CallbackHttpResult {
  forwarded: boolean;
  status: number;
  body: string;
  target?: string;
  error?: string;
}

export interface CallbackOutcome extends SignInOutcome {
  http?: CallbackHttpResult;
}

export class FakeMagpieHost {
  readonly clock: FakeClock;
  readonly upstream: FakeUpstream;
  readonly secretStore: FakeSecretStore;
  readonly config: ProviderConfig = { provider: {} };
  readonly authFile = new Map<string, AuthRecord>();
  readonly accounts = new Map<string, HostAccountState>();
  readonly logs: string[] = [];
  readonly pluginInput: MagpiePluginInput;
  readonly plugins: PluginHooks[] = [];
  plugin!: PluginHooks;
  secretInAuthFile = false;
  authFileWrites = 0;
  readonly authSetCalls: Array<{ pathId: string; key: string; body: Record<string, unknown> }> = [];
  readonly authGetCalls: Array<{ pathId: string }> = [];
  configError?: unknown;
  readonly pluginOptions: Record<string, unknown>;
  readonly settings: Record<string, unknown>;
  readonly providerOptions: Record<string, boolean>;
  private authWriteRefused: boolean;
  private hostSaveRefused: boolean;
  private settingsReadError: boolean;
  private readonly scope = new AsyncLocalStorage<{ provider: string; key: string }>();
  private readonly client: NonNullable<MagpiePluginInput["client"]>;
  private readonly logger: Logger;
  private readonly renewals = new Map<string, Promise<AuthRecord>>();
  private readonly renewBackoff = new Map<string, { failures: number; until: number }>();
  private readonly removedAccounts = new Set<string>();
  private sessionCounter = 0;

  static async create(options: FakeHostOptions = {}): Promise<FakeMagpieHost> {
    const host = new FakeMagpieHost(options);
    await host.initialize(options);
    return host;
  }

  private constructor(options: FakeHostOptions) {
    this.clock = options.clock ?? new FakeClock(T);
    const seeds = options.accounts ?? defaultAccounts();
    this.upstream = options.upstream ?? new FakeUpstream(seeds);
    for (const seed of seeds) this.upstream.registerAccount(seed);
    this.secretStore = options.secretStore ?? new FakeSecretStore();
    this.authWriteRefused = options.authWriteRefused ?? false;
    this.hostSaveRefused = options.hostSaveRefused ?? false;
    this.providerOptions = { ...(options.providerOptions ?? {}) };
    this.settingsReadError = options.settingsReadError ?? false;
    this.pluginOptions = this.settingsReadError
      ? (new Proxy(
          {},
          {
            get() {
              throw new Error("configuration unavailable: cannot read package options");
            },
            ownKeys() {
              throw new Error("configuration unavailable: cannot read package options");
            },
            getOwnPropertyDescriptor() {
              throw new Error("configuration unavailable: cannot read package options");
            },
          },
        ) as Record<string, unknown>)
      : structuredClone((options.pluginOptions ?? options.settings ?? {}) as Record<string, unknown>);
    this.settings = structuredClone((options.settings ?? {}) as unknown as Record<string, unknown>);
    this.logger = {
      debug: (...args: unknown[]) => this.logs.push(`DEBUG ${args.map(String).join(" ")}`),
      info: (...args: unknown[]) => this.logs.push(`INFO ${args.map(String).join(" ")}`),
      warn: (...args: unknown[]) => this.logs.push(`WARN ${args.map(String).join(" ")}`),
      error: (...args: unknown[]) => this.logs.push(`ERROR ${args.map(String).join(" ")}`),
    };
    this.client = this.makeClient();
    const declaredOptions = (): Record<string, boolean> => {
      const declared = Array.isArray(this.plugin?.auth?.options)
        ? (this.plugin.auth!.options as Array<{ key?: unknown; default?: unknown }>)
        : [];
      const out: Record<string, boolean> = {};
      for (const option of declared) {
        if (!option || typeof option.key !== "string" || option.key.length === 0) continue;
        out[option.key] =
          typeof this.providerOptions[option.key] === "boolean"
            ? this.providerOptions[option.key]!
            : option.default === true;
      }
      return out;
    };
    // Offline unit-test double: transport/clock/store/oauthApp are injected via
    // runtime so tests stay offline. The Magpie-facing fields below follow
    // host.js's real shape; real-shape contract tests live in real_host.ts.
    const runtime: RuntimeDeps = {
      host: baseHostCapabilities(),
      now: this.clock.now,
      transport: this.upstream.transport,
      secretStore: this.secretStore,
      oauthApp: options.oauthApp === undefined ? TEST_OAUTH_APP : options.oauthApp,
      endpoints: FIXED_ENDPOINTS,
      logger: this.logger,
      ...(options.runtime ?? {}),
    };
    this.pluginInput = {
      client: this.client,
      magpie: {
        option: (provider: string, key: string) => {
          const values = declaredOptions();
          return key in values ? values[key] : false;
        },
        options: (_provider: string) => declaredOptions(),
        load: () => true,
        tag: () => true,
        usage: () => true,
        account: (id: string) => this.keyFor(id),
        cardActions: true,
        askedOnlySearches: true,
        chatSearches: true,
        searchCards: true,
        checkinActionRequired: true,
      },
      runtime,
    };
  }

  private async initialize(options: FakeHostOptions): Promise<void> {
    const seeds = options.accounts ?? Array.from(this.upstream.accounts.values());
    for (const seed of seeds) {
      this.seedAccount(seed);
    }
    this.plugin = await OmniGravityPlugin(this.pluginInput, this.pluginOptions);
    this.plugins.push(this.plugin);
    try {
      await this.plugin.config?.(this.config);
    } catch (error) {
      this.configError = error;
    }
    if (options.loadTwice) {
      await this.loadTwice();
    }
  }

  private seedAccount(seed: AccountSeed): void {
    const auth: AuthRecord = {
      type: "oauth",
      credentialRef: seed.credentialRef,
      expires: seed.expires,
      subject: seed.subject,
      accountId: seed.subject,
      email: seed.email,
      project: seed.project,
      plan: seed.plan,
      tier: seed.tier,
      authVersion: seed.authVersion,
      scopes: [...seed.scopes],
    };
    this.authFile.set(seed.id, auth);
    this.accounts.set(seed.id, {
      id: seed.id,
      subject: seed.subject,
      enabled: true,
      authState: "authenticated",
      removed: false,
    });
    this.secretStore.seed(seed.credentialRef, {
      accessToken: seed.accessToken,
      refreshToken: seed.refreshToken,
      expiresAt: seed.expires,
      authVersion: seed.authVersion,
      subject: seed.subject,
      project: seed.project,
    });
  }

  private noteSecretFields(body: unknown): void {
    if (!body || typeof body !== "object") return;
    const record = body as Record<string, unknown>;
    for (const key of ["access", "accessToken", "refresh", "refreshToken", "clientSecret"]) {
      // refresh 仅允许公开的随机修订号，不允许任何 OAuth 令牌。
      if (key === "refresh" && record.refresh === record.revision && /^og-[a-f0-9]{32}$/.test(String(record.refresh))) continue;
      if (typeof record[key] === "string" && record[key].length > 0) {
        this.secretInAuthFile = true;
      }
    }
  }

  private providerOf(key: string): string {
    return key.split("#")[0];
  }

  private accountsOf(provider = PROVIDER_ID): string[] {
    return Array.from(this.authFile.keys())
      .filter((key) => key === provider || key.startsWith(`${provider}#`))
      .sort((a, b) => (a === provider ? -1 : b === provider ? 1 : a < b ? -1 : a > b ? 1 : 0));
  }

  private freshKey(provider = PROVIDER_ID): string {
    if (!this.authFile.has(provider)) return provider;
    for (;;) {
      const key = `${provider}#${Math.random().toString(36).slice(2, 8)}`;
      if (!this.authFile.has(key)) return key;
    }
  }

  private signInKey(provider: string, account?: string): string {
    if (account && account !== "new" && this.providerOf(account) === provider) return account;
    return this.freshKey(provider);
  }

  private keyFor(id: string): string {
    const current = this.scope.getStore();
    return current && current.provider === id ? current.key : id;
  }

  private makeClient(): NonNullable<MagpiePluginInput["client"]> {
    const client = {
      auth: {
        // host.js auth.set replaces the record at keyFor(id) and has side
        // effects; it is not a preflight check and returns {data:true}.
        set: async ({ path, body }: { path?: { id?: string }; body?: Record<string, unknown> }) => {
          if (this.authWriteRefused) throw new Error("auth store write refused");
          const id = path?.id;
          if (typeof id === "string" && body && typeof body === "object") {
            const key = this.keyFor(id);
            this.authSetCalls.push({ pathId: id, key, body: structuredClone(body) });
            this.noteSecretFields(body);
            this.authFile.set(key, structuredClone(body) as AuthRecord);
            this.authFileWrites += 1;
          }
          return { data: true };
        },
        // host.js makeClient() has no auth.get; the Proxy stub answers
        // {data:undefined}. A plugin must not use it as an auth read.
        get: async (input?: { path?: { id?: string } }) => {
          this.authGetCalls.push({ pathId: input?.path?.id ?? "" });
          return { data: undefined };
        },
        // host.js lock({path:{id}}, fn) runs fn(stored) holding the
        // account's renewal lock; stored is the current record or undefined.
        lock: async (
          input: { path?: { id?: string } } | undefined,
          fn: (stored: AuthRecord | undefined) => unknown,
        ) => {
          if (typeof fn !== "function") throw new TypeError("auth.lock takes a function to run");
          const id = input?.path?.id;
          if (typeof id !== "string") return fn(undefined);
          const key = this.keyFor(id);
          const current = this.authFile.get(key);
          return fn(current ? structuredClone(current) : undefined);
        },
      },
    };
    return client as unknown as NonNullable<MagpiePluginInput["client"]>;
  }

  async loadTwice(): Promise<PluginHooks[]> {
    const second = await OmniGravityPlugin(this.pluginInput, this.pluginOptions);
    this.plugins.push(second);
    try {
      await second.config?.(this.config);
    } catch (error) {
      this.configError = error;
    }
    return [this.plugin, second];
  }

  providerEntry(): ProviderConfigEntry {
    return (
      this.config.provider[PROVIDER_ID] ?? {
        name: PROVIDER_NAME,
        npm: PROVIDER_NPM,
        api: PROVIDER_API,
        models: {},
      }
    );
  }

  authRecord(accountId: string): AuthRecord {
    const auth = this.authFile.get(accountId);
    if (!auth) throw failure("account_removed", 404, `account ${accountId} not signed in`);
    return structuredClone(auth);
  }

  authJson(): Record<string, AuthRecord> {
    return Object.fromEntries(Array.from(this.authFile.entries()).map(([key, value]) => [key, structuredClone(value)]));
  }

  private async runInAccount<T>(accountId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.scope.run({ provider: PROVIDER_ID, key: accountId }, fn);
  }

  private oauthMethod(): Record<string, unknown> {
    const methods = this.plugin.auth?.methods ?? [];
    const method = methods.find((candidate) => candidate.type === "oauth");
    if (!method) throw new Error("plugin exposes no oauth auth method");
    return method;
  }

  async signIn(options: { inputs?: Record<string, unknown>; account?: string; signal?: AbortSignal } = {}): Promise<SignInOutcome> {
    let method: Record<string, unknown>;
    try {
      method = this.oauthMethod();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const controller = new AbortController();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    // host.js authorize(): signInKey chooses the target slot before the
    // plugin runs, and the whole sign-in step runs inside that account scope.
    const targetKey = this.signInKey(PROVIDER_ID, options.account);
    const existingAccount =
      options.account && options.account !== "new" ? this.authFile.get(options.account) : undefined;
    let raw: Record<string, unknown>;
    try {
      const authorize = method.authorize;
      if (typeof authorize !== "function") return { ok: false, error: "oauth method has no authorize function" };
      raw = (await this.runInAccount(targetKey, () =>
        authorize(options.inputs ?? {}, {
          signal: controller.signal,
          account: existingAccount,
        }),
      )) as Record<string, unknown>;
    } catch (error) {
      return this.errorOutcome(error);
    }
    if (!raw || typeof raw !== "object") return { ok: false, error: "authorize returned no result" };
    if (raw.type === "failed") {
      return {
        ok: false,
        error: typeof raw.error === "string" ? raw.error : "sign-in failed",
        code: typeof raw.code === "string" ? raw.code : undefined,
        blockers: Array.isArray(raw.blockers) ? raw.blockers.map(String) : undefined,
        result: raw as unknown as AuthCallbackResult,
      };
    }
    const urlString = typeof raw.url === "string" ? raw.url : "";
    if (!urlString) return { ok: false, error: "authorize returned no url" };
    if (typeof raw.callback !== "function") return { ok: false, error: "authorize returned no callback" };
    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch {
      return { ok: false, error: "authorize returned an invalid url" };
    }
    const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
    const state = parsed.searchParams.get("state") ?? "";
    const session: SignInSession = {
      id: `session-${++this.sessionCounter}`,
      url: urlString,
      instructions: typeof raw.instructions === "string" ? raw.instructions : "",
      method: raw.method === "code" ? "code" : "auto",
      redirectUri,
      state,
      codeChallenge: parsed.searchParams.get("code_challenge") ?? undefined,
      codeChallengeMethod: parsed.searchParams.get("code_challenge_method") ?? undefined,
      scopes: (parsed.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean),
      controller,
      callback: raw.callback as SignInSession["callback"],
      cancel: typeof raw.cancel === "function" ? (raw.cancel as SignInSession["cancel"]) : undefined,
      finished: false,
      cancelled: false,
      scopeKey: targetKey,
    };
    return { ok: true, session };
  }

  private errorOutcome(error: unknown): SignInOutcome {
    if (isPluginError(error)) {
      return { ok: false, error: error.message, code: error.code, blockers: error.blockers };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  private whoOf(auth: Record<string, unknown> | undefined): string {
    const metadata = auth?.metadata as Record<string, unknown> | undefined;
    const value = auth?.accountId ?? metadata?.email ?? auth?.email;
    return typeof value === "string" ? value : "";
  }

  private secretOf(auth: Record<string, unknown> | undefined): string {
    const value = auth?.type === "oauth" ? (auth?.refresh ?? auth?.access) : auth?.key;
    return typeof value === "string" ? value : "";
  }

  // host.js settle(): match the newly saved sign-in at key against the
  // provider's other accounts by stable identity/secret and deduplicate it
  // there, deleting the fresh key; never overwrite a different subject's
  // first slot.
  private settleSignIn(key: string): string {
    const now = this.authFile.get(key) as unknown as Record<string, unknown> | undefined;
    if (!now) return key;
    const who = this.whoOf(now);
    const secret = this.secretOf(now);
    let into = "";
    // Test seeds use A/B as provider account keys; settle scans every other
    // account record, matching host.js's same-account rules.
    for (const otherKey of Array.from(this.authFile.keys())) {
      if (otherKey === key) continue;
      const was = this.authFile.get(otherKey) as unknown as Record<string, unknown> | undefined;
      if (!was) continue;
      const other = this.whoOf(now) && this.whoOf(was) && this.whoOf(now) !== this.whoOf(was);
      const sameWho = Boolean(who) && this.whoOf(was) === who && !other;
      const sameSecret = Boolean(secret) && this.secretOf(was) === secret;
      if (!sameWho && !sameSecret) continue;
      this.authFile.set(otherKey, now as unknown as AuthRecord);
      this.authFile.delete(key);
      into = otherKey;
      break;
    }
    const savedKey = into || key;
    const saved = this.authFile.get(savedKey);
    if (saved) {
      this.accounts.set(savedKey, {
        id: savedKey,
        subject: saved.subject,
        enabled: true,
        authState: "authenticated",
        removed: false,
      });
    }
    this.removedAccounts.delete(savedKey);
    return savedKey;
  }

  private saveSignInResult(result: AuthCallbackResult, key: string): string | undefined {
    if (result.type !== "success") return undefined;
    // host.js keptAs: an OAuth success is kept only with "refresh" or "key"
    // in it, or a non-empty string "access" (kept with an empty refresh).
    // A success carrying only credentialRef/metadata is rejected.
    const raw = result as unknown as Record<string, unknown>;
    if (!("refresh" in raw || "key" in raw) && !(typeof raw.access === "string" && raw.access.length > 0)) {
      throw new Error(`${PROVIDER_ID}'s sign-in gave nothing to keep`);
    }
    if (this.authWriteRefused) throw new Error("auth store write refused");
    if (this.hostSaveRefused) throw new Error("host auth save failed");
    this.noteSecretFields(result);
    const { type: _type, provider: _provider, refresh, access, expires, ...extra } = raw;
    const kept: Record<string, unknown> = {
      type: "oauth",
      ...("refresh" in raw ? { refresh } : {}),
      ...(typeof access === "string" && access.length > 0 ? { access } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...extra,
    };
    if (!("refresh" in kept) && typeof kept.access === "string" && kept.access.length > 0) kept.refresh = "";
    // callback save() writes at the sign-in key first (setAuth), then
    // settle() deduplicates and returns where the account is kept.
    this.authFile.set(key, kept as unknown as AuthRecord);
    this.authFileWrites += 1;
    return this.settleSignIn(key);
  }

  async finishSession(session: SignInSession, code?: string): Promise<SignInOutcome> {
    if (session.finished) {
      const result = session.result;
      return {
        ok: result?.type === "success",
        result,
        savedAccountId: session.savedAccountId,
        error: result?.type === "failed" ? result.error : undefined,
        code: result?.type === "failed" ? result.code : undefined,
        blockers: result?.type === "failed" ? result.blockers : undefined,
      };
    }
    let result: AuthCallbackResult;
    try {
      result = await withTimeout(
        this.runInAccount(session.scopeKey, () => session.callback(code, { signal: session.controller.signal })),
        2000,
        "oauth callback",
      );
    } catch (error) {
      result = {
        type: "failed",
        error: error instanceof Error ? error.message : String(error),
        cancelled: session.cancelled,
      };
    }
    session.result = result;
    session.finished = true;
    if (result.type === "success") {
      try {
        session.savedAccountId = this.saveSignInResult(result, session.scopeKey);
      } catch (error) {
        const failed: AuthCallbackResult = { type: "failed", error: error instanceof Error ? error.message : String(error) };
        session.result = failed;
        return { ok: false, error: failed.error, result: failed };
      }
      return { ok: true, result, savedAccountId: session.savedAccountId };
    }
    return { ok: false, error: result.error, code: result.code, blockers: result.blockers, result };
  }

  async rawCallbackGet(session: SignInSession, rawUrl: string): Promise<CallbackHttpResult> {
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      return { forwarded: false, status: 0, body: "", error: "invalid callback address" };
    }
    if (url.protocol !== "http:") {
      return { forwarded: false, status: 0, body: "", error: "callback must be http on loopback" };
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
    if (!loopback) {
      return { forwarded: false, status: 0, body: "", error: "callback must be loopback" };
    }
    let redirect: URL;
    try {
      redirect = new URL(session.redirectUri);
    } catch {
      return { forwarded: false, status: 0, body: "", error: "session has no redirect uri" };
    }
    const expectedPort = redirect.port || (redirect.protocol === "https:" ? "443" : "80");
    const givenPort = url.port || "80";
    if (givenPort !== expectedPort) {
      return { forwarded: false, status: 0, body: "", error: "callback port does not match this sign-in" };
    }
    const target = `http://127.0.0.1:${expectedPort}${url.pathname}${url.search}`;
    try {
      const response = await httpGet(target, { timeoutMs: 1500 });
      return { forwarded: true, status: response.status, body: response.body, target };
    } catch (error) {
      return {
        forwarded: true,
        status: 0,
        body: "",
        target,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async completeCallback(
    session: SignInSession,
    options: { code: string; state?: string },
  ): Promise<CallbackOutcome> {
    let redirect: URL;
    try {
      redirect = new URL(session.redirectUri);
    } catch {
      return { ok: false, error: "session has no redirect uri" };
    }
    const callbackUrl = new URL(session.redirectUri);
    callbackUrl.searchParams.set("code", options.code);
    callbackUrl.searchParams.set("state", options.state ?? session.state);
    const http = await this.rawCallbackGet(session, callbackUrl.toString());
    const outcome = await this.finishSession(session, options.code);
    return { ...outcome, http };
  }

  async cancelSignIn(session: SignInSession): Promise<void> {
    if (session.finished) return;
    session.cancelled = true;
    try {
      await session.cancel?.("cancelled");
    } catch {
      // cancellation still aborts the host signal below
    }
    session.controller.abort();
    session.result = { type: "failed", error: "cancelled", code: "cancelled", cancelled: true };
    session.finished = true;
  }

  async fresh(accountId: string, options: { force?: boolean; ignoreBackoff?: boolean } = {}): Promise<AuthRecord> {
    const auth = this.authFile.get(accountId);
    if (!auth) throw failure("account_removed", 404, `account ${accountId} is not signed in`);
    const state = this.accounts.get(accountId);
    if (state?.authState === "expired" || state?.authState === "revoked") {
      throw failure("sign_in_expired", 401, "sign-in expired; sign in again", { signIn: "expired" });
    }
    const lead = this.plugin.auth?.refreshLead ?? 5 * 60 * 1000;
    const now = this.clock.now();
    if (!options.force && auth.expires - lead > now) return structuredClone(auth);
    const backoff = this.renewBackoff.get(accountId);
    if (!options.ignoreBackoff && backoff && backoff.until > now) {
      if (auth.expires > now) return structuredClone(auth);
      throw failure("credential_temporarily_unavailable", 503, "credential temporarily unavailable", { category: "auth" });
    }
    const inFlight = this.renewals.get(accountId);
    if (inFlight) return structuredClone(await inFlight);
    const before = structuredClone(auth);
    const renewal = (async (): Promise<AuthRecord> => {
      let updated: Partial<AuthRecord> | undefined;
      try {
        const refresh = this.plugin.auth?.refresh;
        if (typeof refresh !== "function") throw failure("refresh_unavailable", 503, "auth.refresh hook missing");
        updated = await this.runInAccount(accountId, () => refresh(structuredClone(before), PROVIDER_ID));
      } catch (error) {
        if (isPluginError(error) && error.signIn === "expired") {
          if (state) state.authState = "expired";
          throw error;
        }
        const failures = (backoff?.failures ?? 0) + 1;
        const delay = Math.min(30_000 * 2 ** (failures - 1), 30 * 60_000);
        this.renewBackoff.set(accountId, { failures, until: now + delay });
        if (before.expires > now) return before;
        throw failure("credential_temporarily_unavailable", 503, "credential temporarily unavailable", { category: "auth" });
      }
      const current = this.authFile.get(accountId);
      if (!current) return before;
      if (current.refresh !== before.refresh || current.access !== before.access) {
        return structuredClone(current);
      }
      if (updated && typeof updated === "object") {
        this.noteSecretFields(updated);
        const merged = { ...current, ...updated } as AuthRecord;
        this.authFile.set(accountId, merged);
        this.authFileWrites += 1;
        this.renewBackoff.delete(accountId);
        return structuredClone(merged);
      }
      return structuredClone(current);
    })();
    this.renewals.set(accountId, renewal);
    try {
      return await renewal;
    } finally {
      this.renewals.delete(accountId);
    }
  }

  async refresh(accountId: string): Promise<{ ok: boolean; auth?: AuthRecord; error?: string; code?: string; signIn?: string }> {
    try {
      const auth = await this.fresh(accountId, { force: true, ignoreBackoff: true });
      return { ok: true, auth };
    } catch (error) {
      if (isPluginError(error)) return { ok: false, error: error.message, code: error.code, signIn: error.signIn };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async models(accountId: string, options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<Record<string, ModelEntry>> {
    const auth = await this.fresh(accountId);
    return this.runInAccount(accountId, async () => {
      const models = this.plugin.provider?.models;
      if (typeof models !== "function") throw new Error("provider.models hook missing");
      return models(this.providerEntry(), { auth: structuredClone(auth), refresh: options.refresh, signal: options.signal });
    });
  }

  async usage(accountId: string, options: UsageOptions = {}): Promise<UsageResult> {
    const auth = await this.fresh(accountId);
    return this.runInAccount(accountId, async () => {
      const usage = this.plugin.auth?.usage;
      if (typeof usage !== "function") throw new Error("auth.usage hook missing");
      return usage(async () => structuredClone(auth), { account: accountId }, options);
    });
  }

  async loader(
    accountId: string,
    options: { sessionID?: string; authOverride?: AuthRecord; skipFresh?: boolean } = {},
  ): Promise<{ apiKey: string; baseURL: string; fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response> }> {
    const baseAuth = options.authOverride ?? (options.skipFresh ? this.authRecord(accountId) : await this.fresh(accountId));
    const staleDelivery = options.authOverride !== undefined;
    return this.runInAccount(accountId, async () => {
      const loader = this.plugin.auth?.loader;
      if (typeof loader !== "function") throw new Error("auth.loader hook missing");
      // host.js authCopy(key): the current record at key, or undefined when
      // signed out. It does not compare versions and does not throw
      // auth_changed; the plugin must validate identity itself.
      const getAuth = async (): Promise<AuthRecord> => {
        if (staleDelivery) return structuredClone(baseAuth);
        const current = this.authFile.get(accountId);
        return current ? structuredClone(current) : (undefined as unknown as AuthRecord);
      };
      return loader(getAuth, this.providerEntry());
    });
  }

  async fetch(
    accountId: string,
    url: string | URL | Request,
    init?: RequestInit,
    options: { sessionID?: string; authOverride?: AuthRecord; skipFresh?: boolean } = {},
  ): Promise<Response> {
    const loader = await this.loader(accountId, options);
    return this.runInAccount(accountId, async () => {
      const out = { headers: {} as Record<string, string> };
      await this.plugin["chat.headers"]?.({ sessionID: options.sessionID ?? "fixture-session", provider: { options: loader } }, out);
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(out.headers)) headers.set(key, value);
      return loader.fetch(url, { ...init, headers });
    });
  }

  async chat(
    accountId: string,
    request: Record<string, unknown>,
    options: { sessionID?: string; authOverride?: AuthRecord; skipFresh?: boolean; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    return this.fetch(
      accountId,
      `${PROVIDER_API}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...(options.headers ?? {}) },
        body: JSON.stringify(request),
        signal: options.signal,
      },
      options,
    );
  }

  signOut(accountId: string): void {
    this.authFile.delete(accountId);
    const state = this.accounts.get(accountId);
    if (state) {
      state.removed = true;
      state.enabled = false;
      state.authState = "removed";
    }
    this.removedAccounts.add(accountId);
    this.renewBackoff.delete(accountId);
  }

  setAccountEnabled(accountId: string, enabled: boolean): void {
    const state = this.accounts.get(accountId);
    if (state) state.enabled = enabled;
  }

  markAccount(accountId: string, authState: HostAccountState["authState"]): void {
    const state = this.accounts.get(accountId);
    if (state) state.authState = authState;
  }


}

export async function createFakeHost(options: FakeHostOptions = {}): Promise<FakeMagpieHost> {
  return FakeMagpieHost.create(options);
}

export { PluginError };
