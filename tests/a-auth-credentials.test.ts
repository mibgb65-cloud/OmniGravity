import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeHost, FakeMagpieHost, TEST_OAUTH_APP } from "./helpers/fake_host";
import type { SignInSession } from "./helpers/fake_host";
import { FakeUpstream } from "./helpers/fake_upstream";
import { accountSeed, availableModelsRaw, generateResponseJson, jsonResponse, quotaSummaryRaw } from "./helpers/fixtures";
import { FakeSecretStore } from "./helpers/fake_secret_store";
import { T } from "./helpers/clock";
import { deferred, waitUntil, withTimeout } from "./helpers/async";
import { httpGet } from "./helpers/http";
import { createCredentialVault } from "../src/auth/credentials";
import { PROVIDER_ID } from "../src/config";
import { isPluginError } from "../src/errors";
import { createRealShapeHost } from "./helpers/real_host";
import {
  describeCloudMigrationReadiness,
  evaluateAuthorizationReadiness,
  REQUIRED_SCOPES,
} from "../src/auth/permissions";

function authSnapshot(host: FakeMagpieHost): string {
  return JSON.stringify(host.authJson());
}

async function failedText(fn: () => Promise<unknown>): Promise<{ failed: boolean; text: string }> {
  try {
    const value = await fn();
    if (value instanceof Response) {
      const text = await value.clone().text().catch(() => "");
      return { failed: value.status >= 400, text };
    }
    return { failed: false, text: JSON.stringify(value) };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return {
      failed: true,
      text: error instanceof Error ? `${error.message} ${code ?? ""}` : String(error),
    };
  }
}

function callbackUrl(redirectUri: string, params: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

test("A01 blocks missing app approval, authorization, scopes or ordinary-oauth-only permission with zero real calls", async () => {
  const cases = [
    {
      name: "app-not-approved",
      input: {
        oauthAppApproved: false,
        internalApiPermitted: false,
        accountAuthorized: true,
        grantedScopes: [...REQUIRED_SCOPES],
        requiredScopes: [...REQUIRED_SCOPES],
      },
      pattern: /app|许可|approval|permission/i,
    },
    {
      name: "account-not-authorized",
      input: {
        oauthAppApproved: true,
        internalApiPermitted: true,
        accountAuthorized: false,
        grantedScopes: [...REQUIRED_SCOPES],
        requiredScopes: [...REQUIRED_SCOPES],
      },
      pattern: /account|授权|authorized/i,
    },
    {
      name: "scope-mismatch",
      input: {
        oauthAppApproved: true,
        internalApiPermitted: true,
        accountAuthorized: true,
        grantedScopes: ["https://www.googleapis.com/auth/userinfo.email"],
        requiredScopes: [...REQUIRED_SCOPES],
      },
      pattern: /scope|权限|cloud-platform/i,
    },
    {
      name: "ordinary-oauth-only",
      input: {
        oauthAppApproved: true,
        internalApiPermitted: false,
        accountAuthorized: true,
        ordinaryOAuthOnly: true,
        grantedScopes: [...REQUIRED_SCOPES],
        requiredScopes: [...REQUIRED_SCOPES],
      },
      pattern: /internal|内部|ordinary|普通/i,
    },
  ];
  for (const item of cases) {
    const readiness = evaluateAuthorizationReadiness(item.input);
    expect(readiness.allowed).toBe(false);
    expect(readiness.blockers.length).toBeGreaterThan(0);
    expect(readiness.blockers.map((blocker) => `${blocker.code} ${blocker.message}`).join(" ")).toMatch(item.pattern);
  }
  const host = await createFakeHost({ oauthApp: null });
  const outcome = await host.signIn();
  expect(outcome.ok).toBe(false);
  const text = `${outcome.error ?? ""} ${(outcome.blockers ?? []).join(" ")} ${outcome.code ?? ""}`;
  expect(text).toMatch(/许可|授权|approval|permission|internal/i);
  expect(host.upstream.calls.length).toBe(0);
  expect(host.upstream.externalCalls).toEqual([]);

  const existingHost = await createFakeHost({ oauthApp: null });
  for (const action of [
    () => existingHost.models("A"),
    () => existingHost.usage("A"),
    () => existingHost.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "blocked" }] }),
  ]) {
    const outcome = await failedText(action);
    expect(outcome.failed).toBe(true);
    expect(outcome.text).toMatch(/许可|授权|approval|permission|blocked|cloud/i);
  }
  expect(existingHost.upstream.modelsCalls.length).toBe(0);
  expect(existingHost.upstream.quotaCalls.length).toBe(0);
  expect(existingHost.upstream.generateCalls.length).toBe(0);
  expect(existingHost.upstream.externalCalls).toEqual([]);

  const scopeHost = await createFakeHost({
    oauthApp: { ...TEST_OAUTH_APP, scopes: ["https://www.googleapis.com/auth/userinfo.email"] },
  });
  const scopeOutcome = await scopeHost.signIn();
  expect(scopeOutcome.ok).toBe(false);
  expect(`${scopeOutcome.error ?? ""} ${(scopeOutcome.blockers ?? []).join(" ")} ${scopeOutcome.code ?? ""}`).toMatch(
    /scope|cloud-platform|权限|permission/i,
  );
  expect(scopeHost.upstream.calls.length).toBe(0);

  const strictHost = await createFakeHost();
  const baseAuth = strictHost.authRecord("A");
  const malformedAuths: Array<[string, Record<string, unknown>]> = [
    ["missing-scope", { ...baseAuth, scopes: ["https://www.googleapis.com/auth/userinfo.email"] }],
    ["missing-project", { ...baseAuth, project: "" }],
    ["missing-subject", { ...baseAuth, subject: "" }],
  ];
  for (const [name, badAuth] of malformedAuths) {
    const modelsResult = await failedText(() =>
      strictHost.plugin.provider!.models!(strictHost.providerEntry(), { auth: badAuth as never }),
    );
    expect(modelsResult.failed).toBe(true);
    const usageResult = await failedText(() =>
      strictHost.plugin.auth!.usage!(async () => badAuth as never, {}, { asked: true }),
    );
    expect(usageResult.failed).toBe(true);
    const loader = await strictHost.plugin.auth!.loader!(async () => badAuth as never, strictHost.providerEntry());
    const loaderResult = await failedText(() =>
      loader.fetch("https://omnigravity.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "bad auth" }] }),
      }),
    );
    expect(loaderResult.failed).toBe(true);
    expect(name.length).toBeGreaterThan(0);
  }
  expect(strictHost.upstream.modelsCalls.length).toBe(0);
  expect(strictHost.upstream.quotaCalls.length).toBe(0);
  expect(strictHost.upstream.generateCalls.length).toBe(0);

  const originalFetch = globalThis.fetch;
  let realFetchCalls = 0;
  globalThis.fetch = (async () => {
    realFetchCalls += 1;
    throw new Error("network denied");
  }) as unknown as typeof fetch;
  try {
    const real = await createRealShapeHost();
    expect(isPluginError(real.configError)).toBe(true);
    let authorizeError: unknown;
    try {
      const method = real.plugin.auth?.methods.find((candidate) => candidate.type === "oauth");
      const authorize = method?.authorize;
      if (typeof authorize === "function") await authorize({}, { signal: new AbortController().signal });
    } catch (error) {
      authorizeError = error;
    }
    expect(isPluginError(authorizeError)).toBe(true);
    if (isPluginError(authorizeError)) {
      expect(authorizeError.code).toMatch(/authorization_blocked|host_incompatible|credential_store|unsupported/i);
    }
    expect(real.authFile.size).toBe(0);
    expect(realFetchCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("A02 starts loopback-only auto sign-in with random state, PKCE S256 and minimal scopes", async () => {
  const host = await createFakeHost();
  const outcome = await host.signIn();
  expect(outcome.ok).toBe(true);
  const session = outcome.session!;
  try {
    expect(session.method).toBe("auto");
    expect(session.instructions.length).toBeGreaterThan(0);
    const url = new URL(session.url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.pathname).toBe("/o/oauth2/v2/auth");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(TEST_OAUTH_APP.clientId);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
    expect(redirect.protocol).toBe("http:");
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(Number(redirect.port)).toBeGreaterThan(0);
    expect(url.searchParams.get("state")?.length ?? 0).toBeGreaterThanOrEqual(16);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")?.length ?? 0).toBeGreaterThanOrEqual(43);
    const scopes = (url.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean);
    for (const required of REQUIRED_SCOPES) expect(scopes).toContain(required);
    expect(scopes).not.toContain("https://www.googleapis.com/auth/drive");
    expect(scopes.every((scope) => (TEST_OAUTH_APP.scopes ?? []).includes(scope))).toBe(true);
  } finally {
    await host.cancelSignIn(session);
  }
});

test("A03 pasted loopback address is forwarded only to the loopback port and exchanged once with original redirect and verifier", async () => {
  const host = await createFakeHost();
  const code = host.upstream.issueCode("A", "code-A-paste");
  const outcome = await host.signIn();
  expect(outcome.ok).toBe(true);
  const session = outcome.session!;
  try {
    const redirect = new URL(session.redirectUri);
    const pasted = `http://localhost:${redirect.port}${redirect.pathname}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(session.state)}`;
    const forwarded = await host.rawCallbackGet(session, pasted);
    expect(forwarded.forwarded).toBe(true);
    expect(forwarded.target?.startsWith(`http://127.0.0.1:${redirect.port}`)).toBe(true);
    expect(forwarded.status).toBe(200);
    const finished = await host.finishSession(session);
    expect(finished.ok).toBe(true);
    expect(finished.savedAccountId).toBe("A");
    expect(host.upstream.tokenCalls.length).toBe(1);
    const tokenCall = host.upstream.tokenCalls[0];
    expect(tokenCall.grantType).toBe("authorization_code");
    expect(tokenCall.code).toBe(code);
    expect(tokenCall.redirectUri).toBe(session.redirectUri);
    expect(tokenCall.codeVerifier?.length ?? 0).toBeGreaterThan(0);
    const computed = createHash("sha256").update(tokenCall.codeVerifier ?? "").digest("base64url");
    expect(session.codeChallenge).toBeDefined();
    expect(computed).toBe(session.codeChallenge!);
    expect(host.upstream.externalCalls).toEqual([]);
    expect((tokenCall.redirect) === "manual" || (tokenCall.redirect) === "error").toBe(true);
  } finally {
    await host.cancelSignIn(session);
  }

  for (const status of [307, 308]) {
    const redirectHost = await createFakeHost();
    const before = authSnapshot(redirectHost);
    redirectHost.upstream.issueCode("A", "code-redirect");
    redirectHost.upstream.setTokenError("A", { status, headers: { location: "https://evil.example/token" } });
    const started = await redirectHost.signIn();
    expect(started.ok).toBe(true);
    const finished = await redirectHost.completeCallback(started.session!, { code: "code-redirect" });
    expect(finished.ok).toBe(false);
    expect(redirectHost.upstream.externalCalls).toEqual([]);
    expect(redirectHost.upstream.tokenCalls.length).toBe(1);
    expect((redirectHost.upstream.tokenCalls[0].redirect) === "manual" || (redirectHost.upstream.tokenCalls[0].redirect) === "error").toBe(true);
    expect(authSnapshot(redirectHost)).toBe(before);
  }
});

test("A04 rejects non-loopback, wrong-port, wrong-path, missing/duplicate params, wrong-state and cross-session callbacks with zero exchange", async () => {
  const cases: Array<{
    name: string;
    build: (session: SignInSession, other: SignInSession) => string;
    forwarded: boolean;
  }> = [
    {
      name: "non-loopback",
      build: (session) => `https://evil.example/callback?code=good&state=${encodeURIComponent(session.state)}`,
      forwarded: false,
    },
    {
      name: "wrong-port",
      build: (session) => {
        const redirect = new URL(session.redirectUri);
        const otherPort = Number(redirect.port) === 65535 ? 65534 : Number(redirect.port) + 1;
        return `http://127.0.0.1:${otherPort}${redirect.pathname}?code=good&state=${encodeURIComponent(session.state)}`;
      },
      forwarded: false,
    },
    {
      name: "wrong-path",
      build: (session) => {
        const redirect = new URL(session.redirectUri);
        redirect.pathname = "/wrong";
        redirect.searchParams.set("code", "good");
        redirect.searchParams.set("state", session.state);
        return redirect.toString();
      },
      forwarded: true,
    },
    {
      name: "missing-code",
      build: (session) => callbackUrl(session.redirectUri, { state: session.state }),
      forwarded: true,
    },
    {
      name: "missing-state",
      build: (session) => callbackUrl(session.redirectUri, { code: "good" }),
      forwarded: true,
    },
    {
      name: "duplicate-code",
      build: (session) => `${session.redirectUri}?code=a&code=b&state=${encodeURIComponent(session.state)}`,
      forwarded: true,
    },
    {
      name: "duplicate-state",
      build: (session) =>
        `${session.redirectUri}?code=good&state=${encodeURIComponent(session.state)}&state=${encodeURIComponent(session.state)}`,
      forwarded: true,
    },
    {
      name: "wrong-state",
      build: (session) => callbackUrl(session.redirectUri, { code: "good", state: "wrong-state" }),
      forwarded: true,
    },
    {
      name: "cross-session",
      build: (session, other) => callbackUrl(session.redirectUri, { code: "good", state: other.state }),
      forwarded: true,
    },
  ];
  for (const item of cases) {
    const host = await createFakeHost();
    host.upstream.issueCode("A", "good");
    const first = await host.signIn();
    expect(first.ok).toBe(true);
    let session = first.session!;
    let other = session;
    if (item.name === "cross-session") {
      const second = await host.signIn();
      expect(second.ok).toBe(true);
      other = first.session!;
      session = second.session!;
    }
    try {
      const before = authSnapshot(host);
      const url = item.build(session, other);
      const result = await host.rawCallbackGet(session, url);
      expect(result.forwarded).toBe(item.forwarded);
      if (item.forwarded) expect(result.status).toBeGreaterThanOrEqual(400);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(host.upstream.tokenCalls.length).toBe(0);
      expect(authSnapshot(host)).toBe(before);
      expect(host.secretStore.puts.length).toBe(0);
      expect(host.upstream.externalCalls).toEqual([]);
    } finally {
      await host.cancelSignIn(session);
    }
  }

  {
    const host = await createFakeHost({ pluginOptions: { oauthTimeoutMs: 50 } });
    const code = host.upstream.issueCode("A", "code-bare");
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const before = authSnapshot(host);
    let result: { type?: string; error?: string };
    try {
      result = (await withTimeout(session.callback(code), 800, "bare auto callback")) as { type?: string; error?: string };
    } catch (error) {
      result = { type: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    expect(result.type).toBe("failed");
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
    await host.cancelSignIn(session);
  }
});

test("A05 concurrent duplicate callback and completed replay exchange the code once and create no duplicate account", async () => {
  const host = await createFakeHost();
  const code = host.upstream.issueCode("A", "code-once");
  const outcome = await host.signIn();
  expect(outcome.ok).toBe(true);
  const session = outcome.session!;
  const url = callbackUrl(session.redirectUri, { code, state: session.state });
  const [first, second] = await Promise.all([host.rawCallbackGet(session, url), host.rawCallbackGet(session, url)]);
  expect([first.forwarded, second.forwarded]).toEqual([true, true]);
  expect([first.status, second.status].some((status) => status === 200)).toBe(true);
  const finished = await host.finishSession(session);
  expect(finished.ok).toBe(true);
  expect(finished.savedAccountId).toBe("A");
  expect(host.upstream.tokenCalls.length).toBe(1);
  expect(host.authFile.size).toBe(2);
  const replay = await host.rawCallbackGet(session, url);
  expect(replay.status === 0 || replay.status >= 400).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.upstream.tokenCalls.length).toBe(1);
  expect(host.authFile.size).toBe(2);
});

test("A06 distinguishes deny, cancel, timeout, replacement and bind failure, cleans listeners and keeps the old account", async () => {
  {
    const host = await createFakeHost();
    host.upstream.issueCode("A", "code-denied");
    const before = authSnapshot(host);
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const url = callbackUrl(session.redirectUri, { error: "access_denied", state: session.state });
    const result = await host.rawCallbackGet(session, url);
    expect(result.forwarded).toBe(true);
    const finished = await host.finishSession(session);
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(/denied|access_denied|拒绝/i);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
  }
  {
    const host = await createFakeHost();
    const before = authSnapshot(host);
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    await host.cancelSignIn(session);
    const cancelled = await withTimeout(session.callback(undefined), 500, "cancelled callback").catch((error) => ({
      type: "failed",
      error: error instanceof Error ? error.message : String(error),
    }));
    expect(cancelled.type).toBe("failed");
    const late = await host.rawCallbackGet(session, callbackUrl(session.redirectUri, { code: "late", state: session.state }));
    expect(late.status === 0 || late.status >= 400).toBe(true);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
  }
  {
    const host = await createFakeHost({ pluginOptions: { oauthTimeoutMs: 30 } });
    const before = authSnapshot(host);
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const timeoutStarted = Date.now();
    const finished = await withTimeout(host.finishSession(session), 800, "oauth timeout completion");
    const timeoutElapsed = Date.now() - timeoutStarted;
    expect(timeoutElapsed).toBeLessThan(600);
    expect(finished.ok).toBe(false);
    expect(finished.code).toBe("oauth_timeout");
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(/timeout|timed out|expired|超时/i);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
    const late = await host.rawCallbackGet(session, callbackUrl(session.redirectUri, { code: "late", state: session.state }));
    expect(late.status === 0 || late.status >= 400).toBe(true);
  }
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    let tokenStarted = false;
    const transport = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (String(url).includes("/token")) {
        tokenStarted = true;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 80);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return upstream.transport(url, init);
    };
    const host = await createFakeHost({ upstream, runtime: { transport } });
    const before = authSnapshot(host);
    const code = upstream.issueCode("A", "code-cancel-exchange");
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const callback = callbackUrl(session.redirectUri, { code, state: session.state });
    const raw = host.rawCallbackGet(session, callback);
    raw.catch(() => undefined);
    await waitUntil(() => tokenStarted, 1500, "token exchange started");
    await host.cancelSignIn(session);
    await raw;
    const finished = await host.finishSession(session);
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(/cancel|取消|abort/i);
    expect(upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
    expect(host.secretStore.puts.length).toBe(0);
  }
  {
    const host = await createFakeHost({ pluginOptions: { oauthTimeoutMs: 5000 } });
    const before = authSnapshot(host);
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const controller = new AbortController();
    const pending = session.callback(undefined, { signal: controller.signal });
    pending.catch(() => undefined);
    setTimeout(() => controller.abort(), 20);
    const result = await withTimeout(pending, 700, "loopback callback wait").catch((error) => ({
      type: "failed",
      error: error instanceof Error ? error.message : String(error),
      cancelled: true,
    }));
    expect(result.type).toBe("failed");
    expect(`${(result as { error?: string }).error ?? ""}`).toMatch(/cancel|abort|取消/i);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
    await host.cancelSignIn(session);
  }
  {
    const host = await createFakeHost();
    const code = host.upstream.issueCode("A", "code-new");
    const before = authSnapshot(host);
    const first = await host.signIn();
    expect(first.ok).toBe(true);
    const second = await host.signIn();
    expect(second.ok).toBe(true);
    const firstSession = first.session!;
    const secondSession = second.session!;
    const firstLate = await host.rawCallbackGet(
      firstSession,
      callbackUrl(firstSession.redirectUri, { code: "late", state: firstSession.state }),
    );
    expect(firstLate.status === 0 || firstLate.status >= 400).toBe(true);
    const firstFinished = await host.finishSession(firstSession);
    expect(firstFinished.ok).toBe(false);
    const secondFinished = await host.completeCallback(secondSession, { code });
    expect(secondFinished.ok).toBe(true);
    expect(host.upstream.tokenCalls.length).toBe(1);
    expect(authSnapshot(host)).not.toBe(before);
  }
  {
    const host = await createFakeHost({
      runtime: {
        loopback: {
          bind: async () => {
            throw Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1"), { code: "EADDRINUSE" });
          },
        },
      },
    });
    const before = authSnapshot(host);
    const outcome = await host.signIn();
    expect(outcome.ok).toBe(false);
    expect(`${outcome.error ?? ""} ${outcome.code ?? ""}`).toMatch(/EADDRINUSE|bind|listen|port|address/i);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
  }
});

test("A07 stores only protected OAuth secrets, uses absolute ms expiry and keeps one account per stable subject", async () => {
  const host = await createFakeHost();
  const code = host.upstream.issueCode("A", "code-A-1");
  const started = await host.signIn();
  expect(started.ok).toBe(true);
  const finished = await host.completeCallback(started.session!, { code });
  expect(finished.ok).toBe(true);
  expect(finished.savedAccountId).toBe("A");
  expect(host.upstream.tokenCalls.length).toBe(1);
  expect(host.upstream.projectCalls.length).toBeGreaterThanOrEqual(1);
  expect(host.authFile.size).toBe(2);
  const auth = host.authRecord("A");
  expect(auth.type).toBe("oauth");
  expect(auth.subject).toBe("subject-A");
  expect(auth.email).toBe("a@example.test");
  expect(auth.project).toBe("project-A");
  expect(auth.plan).toBe("Ultra 20x");
  expect(auth.tier).toBe("g1-ultra-tier");
  expect(auth.credentialRef.length).toBeGreaterThan(0);
  expect(auth.authVersion.length).toBeGreaterThan(0);
  expect(typeof auth.expires).toBe("number");
  expect(auth.expires).toBeGreaterThan(1e12);
  expect(Math.abs(auth.expires - (T + 3600_000))).toBeLessThanOrEqual(5_000);
  const stored = host.secretStore.open(auth.credentialRef, auth.envelope);
  expect(stored?.accessToken.length ?? 0).toBeGreaterThan(0);
  expect(stored?.refreshToken.length ?? 0).toBeGreaterThan(0);
  expect(stored?.expiresAt).toBe(auth.expires);
  expect(host.secretInAuthFile).toBe(false);
  const authText = JSON.stringify(host.authJson());
  expect(authText).not.toContain(stored?.accessToken ?? "__never__");
  expect(authText).not.toContain(stored?.refreshToken ?? "__never__");
  expect((host.upstream.tokenCalls[0].redirect) === "manual" || (host.upstream.tokenCalls[0].redirect) === "error").toBe(true);
  for (const call of host.authSetCalls) expect(call.pathId).toBe(PROVIDER_ID);

  const oldLoader = await host.loader("A", { skipFresh: true });
  const firstAuth = host.authRecord("A");
  const secondCode = host.upstream.issueCode("A", "code-A-2");
  const secondStarted = await host.signIn();
  expect(secondStarted.ok).toBe(true);
  const secondFinished = await host.completeCallback(secondStarted.session!, { code: secondCode });
  expect(secondFinished.ok).toBe(true);
  expect(secondFinished.savedAccountId).toBe("A");
  expect(host.authFile.size).toBe(2);
  const secondAuth = host.authRecord("A");
  expect(secondAuth.subject).toBe("subject-A");
  expect(secondAuth.authVersion).not.toBe(firstAuth.authVersion);
  expect(secondAuth.credentialRef).not.toBe(firstAuth.credentialRef);
  expect(host.secretStore.open(secondAuth.credentialRef, secondAuth.envelope).accessToken.length ?? 0).toBeGreaterThan(0);
  const oldLoaderResult = await failedText(() =>
    oldLoader.fetch("https://omnigravity.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "old loader" }] }),
    }),
  );
  expect(oldLoaderResult.failed).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(0);

  // A fresh host process (empty in-memory generations) must not overwrite a
  // credential reference that already exists in the protected store.
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    const store = new FakeSecretStore();
    const firstHost = await createFakeHost({ upstream, accounts: [], secretStore: store });
    const firstCode = upstream.issueCode("A", "code-restart-1");
    const firstStarted = await firstHost.signIn();
    expect(firstStarted.ok).toBe(true);
    const firstFinished = await firstHost.completeCallback(firstStarted.session!, { code: firstCode });
    expect(firstFinished.ok).toBe(true);
    const firstAuth = firstHost.authRecord(firstFinished.savedAccountId!);
    const firstSecret = structuredClone(store.open(firstAuth.credentialRef, firstAuth.envelope));

    const secondHost = await createFakeHost({ upstream, accounts: [], secretStore: store });
    const secondCode = upstream.issueCode("A", "code-restart-2");
    const secondStarted = await secondHost.signIn();
    expect(secondStarted.ok).toBe(true);
    const secondFinished = await secondHost.completeCallback(secondStarted.session!, { code: secondCode });
    expect(secondFinished.ok).toBe(true);
    const secondAuth = secondHost.authRecord(secondFinished.savedAccountId!);
    expect(secondAuth.credentialRef).not.toBe(firstAuth.credentialRef);
    expect(store.open(firstAuth.credentialRef, firstAuth.envelope)).toEqual(firstSecret);
    expect(store.open(secondAuth.credentialRef, secondAuth.envelope).accessToken).toBeTruthy();
  }

  // If a re-login overwrites an existing ref and the host then refuses the
  // auth write, rollback must not delete the old credential.
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    const store = new FakeSecretStore();
    const firstHost = await createFakeHost({ upstream, accounts: [], secretStore: store });
    const firstCode = upstream.issueCode("A", "code-refuse-1");
    const firstStarted = await firstHost.signIn();
    expect(firstStarted.ok).toBe(true);
    const firstFinished = await firstHost.completeCallback(firstStarted.session!, { code: firstCode });
    expect(firstFinished.ok).toBe(true);
    const firstAuth = firstHost.authRecord(firstFinished.savedAccountId!);
    const firstSecret = structuredClone(store.open(firstAuth.credentialRef, firstAuth.envelope));

    const refusedHost = await createFakeHost({
      upstream,
      accounts: [],
      secretStore: store,
      authWriteRefused: true,
    });
    const secondCode = upstream.issueCode("A", "code-refuse-2");
    const secondStarted = await refusedHost.signIn();
    expect(secondStarted.ok).toBe(true);
    const secondFinished = await refusedHost.completeCallback(secondStarted.session!, { code: secondCode });
    expect(secondFinished.ok).toBe(false);
    expect(`${secondFinished.error ?? ""}`).toMatch(/auth|store|write|refus|保存/i);
    expect(refusedHost.authFile.size).toBe(0);
    expect(store.open(firstAuth.credentialRef, firstAuth.envelope)).toEqual(firstSecret);
  }

  // Cancelling a sign-in while the protected vault write is in flight must
  // not leave a credential or publish the auth record.
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    const host = await createFakeHost({ upstream, accounts: [] });
    const originalPut = host.secretStore.seal.bind(host.secretStore);
    const putStarted = deferred<void>();
    const releasePut = deferred<void>();
    host.secretStore.seal = async (ref, value) => {
      putStarted.resolve();
      await releasePut.promise;
      return originalPut(ref, value);
    };
    const code = upstream.issueCode("A", "code-cancel-put");
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const pending = host.completeCallback(session, { code });
    pending.catch(() => undefined);
    await withTimeout(putStarted.promise, 1500, "vault put started");
    await host.cancelSignIn(session);
    releasePut.resolve();
    const outcome = await withTimeout(pending, 1500, "callback after cancel during vault write");
    expect(outcome.ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(host.authFile.size).toBe(0);
    expect(host.secretStore.map.size).toBe(0);
  }
});

test("A08 never publishes partial login or overwrites the old identity on exchange, refresh, expiry, email, subject or project failures", async () => {
  const cases: Array<{
    name: string;
    setup: (host: FakeMagpieHost) => void;
    account?: string;
    pattern: RegExp;
  }> = [
    {
      name: "exchange-failed",
      setup: (host) => host.upstream.setTokenError("A", { status: 400, body: { error: "invalid_grant" } }),
      pattern: /exchange|token|reauth|重新授权|invalid/i,
    },
    {
      name: "missing-refresh-capability",
      setup: (host) => host.upstream.setOmitRefreshOnCode("A", true),
      pattern: /refresh|offline|reauth|重新授权|刷新/i,
    },
    {
      name: "invalid-expiry",
      setup: (host) => host.upstream.setExpiresIn("A", 0),
      pattern: /expir|有效期|invalid/i,
    },
    {
      name: "unverified-email",
      setup: (host) => host.upstream.setVerified("A", false),
      pattern: /email|verif|邮箱|验证/i,
    },
    {
      name: "subject-changed",
      setup: (host) => host.upstream.setIdentity("A", { subject: "subject-other" }),
      account: "A",
      pattern: /subject|identity|主体|身份/i,
    },
    {
      name: "project-unavailable",
      setup: (host) => host.upstream.setProjectBehavior("A", { projectUnavailable: true }),
      pattern: /project|access|项目|权限/i,
    },
    {
      name: "scope-missing",
      setup: (host) => {
        host.upstream.account("A").scopes = ["https://www.googleapis.com/auth/userinfo.email"];
      },
      pattern: /scope|cloud-platform|权限|permission/i,
    },
  ];
  for (const item of cases) {
    const host = await createFakeHost();
    host.upstream.issueCode("A", `code-${item.name}`);
    const before = authSnapshot(host);
    const started = await host.signIn({ account: item.account });
    expect(started.ok).toBe(true);
    item.setup(host);
    const finished = await host.completeCallback(started.session!, { code: `code-${item.name}` });
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(item.pattern);
    expect(authSnapshot(host)).toBe(before);
    expect(host.authFile.size).toBe(2);
    expect(host.secretStore.puts.length).toBe(0);
    expect(host.upstream.calls.filter((call) => call.path.includes("onboardUser")).length).toBe(0);
    expect(host.upstream.externalCalls).toEqual([]);
  }

  // Protected vault records carry subject/authVersion/project bindings; a
  // missing, expired or mismatched record fails closed before generation.
  {
    const host = await createFakeHost();
    const authB = host.authRecord("B");
    expect(host.secretStore.map.get(authB.credentialRef)).toMatchObject({
      subject: "subject-B",
      authVersion: "v1",
      project: "project-B",
    });
  }
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    host.authFile.get("B")!.credentialRef = host.authRecord("A").credentialRef;
    const crossAccount = await failedText(() =>
      host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "A ref on B" }] }),
    );
    expect(crossAccount.failed).toBe(true);
    expect(host.upstream.generateCalls.length).toBe(0);
  }
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    host.authFile.get("B")!.project = "project-other";
    const projectMismatch = await failedText(() =>
      host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "project mismatch" }] }),
    );
    expect(projectMismatch.failed).toBe(true);
    expect(host.upstream.generateCalls.length).toBe(0);
  }
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const authB = host.authRecord("B");
    host.secretStore.map.delete(authB.credentialRef);
    const missing = await failedText(() =>
      host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "missing secret" }] }),
    );
    expect(missing.failed).toBe(true);
    expect(host.upstream.generateCalls.length).toBe(0);
  }
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const authB = host.authRecord("B");
    host.secretStore.map.get(authB.credentialRef)!.expiresAt = T - 1000;
    const expired = await failedText(() =>
      host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "expired secret" }] }),
    );
    expect(expired.failed).toBe(true);
    expect(host.upstream.generateCalls.length).toBe(0);
  }

  // A cached catalog from project-A must not be reused after the same
  // account/version's project changes to project-B.
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-old-only"]));
    const oldModels = await host.models("A");
    expect(Object.keys(oldModels)).toContain("gemini-old-only");
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-new-only"]));
    const authA = host.authRecord("A");
    host.authFile.get("A")!.project = "project-B";
    host.secretStore.map.get(authA.credentialRef)!.project = "project-B";
    const response = await host.chat("A", {
      model: "gemini-new-only",
      messages: [{ role: "user", content: "new project" }],
    });
    expect(response.status).toBe(200);
    expect(host.upstream.generateCalls.at(-1)?.project).toBe("project-B");
    expect(host.upstream.generateCalls.at(-1)?.model).toBe("gemini-new-only");
  }
});

test("A09 coalesces five concurrent refreshes, uses the new token everywhere, rotates atomically and keeps the old refresh when omitted", async () => {
  const clockHost = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
  const host = clockHost;
  const beforeB = JSON.stringify({ auth: host.authRecord("B"), secret: host.secretStore.map.get("cred-B-v1") });
  const responses = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: `hi-${index}` }] }),
    ),
  );
  for (const response of responses) expect(response).toBeInstanceOf(Response);
  expect(host.upstream.refreshCalls.length).toBe(1);
  expect(host.upstream.generateCalls.length).toBe(5);
  const currentAuth = host.authRecord("A");
  const currentSecret = host.secretStore.map.get(currentAuth.credentialRef);
  expect(currentSecret).toBeDefined();
  for (const call of host.upstream.generateCalls) {
    expect(call.accountId).toBe("A");
    expect(call.accessToken).toBe(currentSecret!.accessToken);
  }
  expect(currentSecret!.refreshToken).toBe(host.upstream.account("A").refreshToken);
  expect(Math.abs(currentSecret!.expiresAt - (T + 3600_000))).toBeLessThanOrEqual(5_000);
  expect(Math.abs(currentAuth.expires - currentSecret!.expiresAt)).toBeLessThanOrEqual(5_000);
  expect(JSON.stringify({ auth: host.authRecord("B"), secret: host.secretStore.map.get("cred-B-v1") })).toBe(beforeB);
  expect((host.upstream.refreshCalls[0].redirect) === "manual" || (host.upstream.refreshCalls[0].redirect) === "error").toBe(true);

  const oldRefresh = currentSecret!.refreshToken;
  host.clock.set(currentSecret!.expiresAt - 60_000);
  host.upstream.setOmitRefreshOnRefresh("A", true);
  await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "second" }] });
  const after = host.secretStore.map.get(host.authRecord("A").credentialRef);
  expect(host.upstream.refreshCalls.length).toBe(2);
  expect(after?.refreshToken).toBe(oldRefresh);
  expect(after?.accessToken).not.toBe(currentSecret!.accessToken);

  for (const status of [307, 308]) {
    const redirectHost = await createFakeHost({ accounts: [accountSeed("A", { expires: T - 1000 }), accountSeed("B")] });
    const beforeAuth = authSnapshot(redirectHost);
    const beforeSecret = JSON.stringify(redirectHost.secretStore.map.get("cred-A-v1"));
    redirectHost.upstream.setRefreshError("A", { status, headers: { location: "https://evil.example/refresh" } });
    const refreshed = await redirectHost.refresh("A");
    expect(refreshed.ok).toBe(false);
    expect(redirectHost.upstream.externalCalls).toEqual([]);
    expect(redirectHost.upstream.tokenCalls.length).toBe(1);
    expect((redirectHost.upstream.tokenCalls[0].redirect) === "manual" || (redirectHost.upstream.tokenCalls[0].redirect) === "error").toBe(true);
    expect(authSnapshot(redirectHost)).toBe(beforeAuth);
    expect(JSON.stringify(redirectHost.secretStore.map.get("cred-A-v1"))).toBe(beforeSecret);
  }

  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const beforeAuth = host.authRecord("A");
    const beforeSecret = host.secretStore.map.get(beforeAuth.credentialRef);
    const refreshed = await host.refresh("A");
    expect(refreshed.ok).toBe(true);
    // Vault must be persisted atomically before the refresh reports success;
    // the next hook/process must not see the old refresh token.
    const afterAuth = host.authRecord("A");
    const immediate = host.secretStore.map.get(afterAuth.credentialRef);
    expect(immediate?.accessToken).toBe(host.upstream.account("A").accessToken);
    expect(immediate?.refreshToken).toBe(host.upstream.account("A").refreshToken);
    expect(immediate?.refreshToken).not.toBe(beforeSecret?.refreshToken);
    expect(immediate?.accessToken).not.toBe(beforeSecret?.accessToken);
    host.clock.set((immediate?.expiresAt ?? T) - 60_000);
    const second = await host.refresh("A");
    expect(second.ok).toBe(true);
    expect(host.upstream.refreshCalls.length).toBe(2);
    expect(host.secretStore.map.get(host.authRecord("A").credentialRef)?.refreshToken).toBe(
      host.upstream.account("A").refreshToken,
    );
  }

  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const before = authSnapshot(host);
    const beforeSecret = JSON.stringify(host.secretStore.map.get("cred-A-v1"));
    host.upstream.account("A").scopes = ["https://www.googleapis.com/auth/userinfo.email"];
    const downgraded = await host.refresh("A");
    expect(downgraded.ok).toBe(false);
    expect(`${downgraded.code ?? ""} ${downgraded.error ?? ""}`).toMatch(/scope|permission|权限/i);
    expect(authSnapshot(host)).toBe(before);
    expect(JSON.stringify(host.secretStore.map.get("cred-A-v1"))).toBe(beforeSecret);
  }
});

test("A10 skips refresh with time left and discards late refresh results after removal or reauthorization", async () => {
  {
    const host = await createFakeHost();
    await host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "plenty" }] });
    expect(host.upstream.refreshCalls.length).toBe(0);
    expect(host.upstream.generateCalls.length).toBe(1);
  }
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const oldAuth = host.authRecord("A");
    const oldSecret = JSON.stringify(host.secretStore.map.get(oldAuth.credentialRef));
    const oldLoader = await host.loader("A", { skipFresh: true });
    host.upstream.setRefreshDelay("A", 60);
    const pending = host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "remove during refresh" }] });
    pending.catch(() => undefined);
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "refresh in flight");
    host.signOut("A");
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host.authFile.has("A")).toBe(false);
    expect(host.accounts.get("A")?.removed).toBe(true);
    for (const auth of host.authFile.values()) expect(auth.credentialRef).not.toBe(oldAuth.credentialRef);
    const afterSecret = host.secretStore.map.get(oldAuth.credentialRef);
    expect(afterSecret === undefined || JSON.stringify(afterSecret) === oldSecret).toBe(true);
    const generateBefore = host.upstream.generateCalls.length;
    const oldResult = await failedText(() =>
      oldLoader.fetch("https://omnigravity.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "old loader" }] }),
      }),
    );
    expect(oldResult.failed).toBe(true);
    expect(host.upstream.generateCalls.length).toBe(generateBefore);
  }
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const oldAuth = host.authRecord("A");
    const oldLoader = await host.loader("A", { skipFresh: true });
    host.upstream.setRefreshDelay("A", 60);
    const pending = host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "reauth during refresh" }] });
    pending.catch(() => undefined);
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "refresh in flight");
    const code = host.upstream.issueCode("A", "code-reauth");
    const started = await host.signIn({ account: "A" });
    expect(started.ok).toBe(true);
    const finished = await host.completeCallback(started.session!, { code });
    expect(finished.ok).toBe(true);
    const newAuth = host.authRecord("A");
    expect(newAuth.authVersion).not.toBe(oldAuth.authVersion);
    expect(newAuth.credentialRef).not.toBe(oldAuth.credentialRef);
    const newSecret = host.secretStore.open(newAuth.credentialRef, newAuth.envelope);
    expect(newSecret?.accessToken.length ?? 0).toBeGreaterThan(0);
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const finalAuth = host.authRecord("A");
    expect(finalAuth.authVersion).toBe(newAuth.authVersion);
    expect(finalAuth.credentialRef).toBe(newAuth.credentialRef);
    expect(host.secretStore.open(newAuth.credentialRef, newAuth.envelope)?.accessToken).toBe(newSecret?.accessToken);
    expect(host.authFile.size).toBe(2);
    const oldResult = await failedText(() =>
      oldLoader.fetch("https://omnigravity.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "old loader" }] }),
      }),
    );
    expect(oldResult.failed).toBe(true);
  }

  // Model discovery in flight when the account is signed out must not
  // publish a successful catalog response afterwards.
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const gate = deferred<void>();
    let fetchStarted = false;
    host.upstream.setModelsHandler("A", async () => {
      fetchStarted = true;
      await gate.promise;
      return jsonResponse(availableModelsRaw(["gemini-helium-high"]));
    });
    const pending = host.models("A", { refresh: true });
    pending.catch(() => undefined);
    await waitUntil(() => fetchStarted, 1500, "model discovery in flight");
    host.signOut("A");
    gate.resolve();
    const outcome = await pending.then(
      () => ({ ok: true }),
      () => ({ ok: false }),
    );
    expect(outcome.ok).toBe(false);
  }

  // Direct auth.refresh (not via loader) with logout in flight must not
  // rewrite the vault after the account is gone.
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const oldAuth = host.authRecord("A");
    const beforeSecret = JSON.stringify(host.secretStore.map.get(oldAuth.credentialRef));
    host.upstream.setRefreshDelay("A", 60);
    const pending = host.fresh("A", { force: true });
    pending.catch(() => undefined);
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "direct refresh in flight");
    host.signOut("A");
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.authFile.has("A")).toBe(false);
    expect(JSON.stringify(host.secretStore.map.get(oldAuth.credentialRef))).toBe(beforeSecret);
  }

  // Cross-account rollback: after B's rotation is unconfirmed, signing A out
  // must not roll B's vault entry back to its old refresh token.
  {
    const host = await createFakeHost({
      accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B", { expires: T + 60_000 })],
    });
    const oldAuthA = host.authRecord("A");
    const oldAuthB = host.authRecord("B");
    const oldBSecret = JSON.stringify(host.secretStore.map.get(oldAuthB.credentialRef));
    const refreshedA = await host.fresh("A", { force: true });
    expect(refreshedA.expires).toBeGreaterThan(T + 60_000);
    const refreshedB = await host.fresh("B", { force: true });
    expect(refreshedB.expires).toBeGreaterThan(T + 60_000);
    const newBSecret = host.secretStore.map.get(oldAuthB.credentialRef);
    expect(JSON.stringify(newBSecret)).not.toBe(oldBSecret);
    expect(newBSecret?.refreshToken).toBe(host.upstream.account("B").refreshToken);
    const oldLoaderA = await host.loader("A", { skipFresh: true });
    host.signOut("A");
    const oldResult = await failedText(() =>
      oldLoaderA.fetch("https://omnigravity.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "logout A" }] }),
      }),
    );
    expect(oldResult.failed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(JSON.stringify(host.secretStore.map.get(oldAuthB.credentialRef))).toBe(JSON.stringify(newBSecret));
    const aAfter = host.secretStore.map.get(oldAuthA.credentialRef);
    const oldARefresh = accountSeed("A").refreshToken;
    const newARefresh = host.upstream.account("A").refreshToken;
    expect(aAfter?.refreshToken === oldARefresh || aAfter?.refreshToken === newARefresh).toBe(true);
    // B still loads its rotated credential and can infer.
    const responseB = await host.chat("B", {
      model: "gemini-helium-high",
      messages: [{ role: "user", content: "B after A logout" }],
    });
    expect(responseB).toBeInstanceOf(Response);
    expect(host.upstream.generateCalls.at(-1)?.accessToken).toBe(newBSecret?.accessToken);
  }
});

test("A11 marks invalid_grant and explicit revocation as sign-in expired and never sends the known-invalid credential", async () => {
  for (const mode of ["invalid_grant", "revoked"] as const) {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    const oldAuth = host.authRecord("A");
    if (mode === "invalid_grant") {
      host.upstream.setRefreshError("A", { status: 400, body: { error: "invalid_grant" } });
    } else {
      host.upstream.revoke("A");
    }
    const refreshed = await host.refresh("A");
    expect(refreshed.ok).toBe(false);
    expect(refreshed.signIn).toBe("expired");
    expect(host.accounts.get("A")?.authState).toBe("expired");
    const generateBefore = host.upstream.generateCalls.length;
    await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "expired" }] })).rejects.toThrow();
    await expect(
      host.chat(
        "A",
        { model: "gemini-helium-high", messages: [{ role: "user", content: "old value" }] },
        { authOverride: oldAuth, skipFresh: true },
      ),
    ).rejects.toThrow();
    expect(host.upstream.generateCalls.length).toBe(generateBefore);
    expect(host.upstream.tokenCalls.length).toBe(1);
    await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "again" }] })).rejects.toThrow();
    expect(host.upstream.tokenCalls.length).toBe(1);
  }
});

test("A12 treats refresh timeout/5xx as temporary, keeps login and backoff, and sends only unexpired old credentials", async () => {
  for (const status of [503, 0]) {
    {
      const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
      host.upstream.setRefreshError("A", { status, body: { error: "temporarily_unavailable" } });
      const first = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "old token works" }] });
      expect(first).toBeInstanceOf(Response);
      expect(host.upstream.tokenCalls.length).toBe(1);
      expect(host.upstream.generateCalls.length).toBe(1);
      expect(host.upstream.generateCalls[0].accessToken).toBe(accountSeed("A").accessToken);
      expect(host.authFile.has("A")).toBe(true);
      expect(host.accounts.get("A")?.authState).toBe("authenticated");
      const second = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "backoff" }] });
      expect(second).toBeInstanceOf(Response);
      expect(host.upstream.tokenCalls.length).toBe(1);
      expect(host.upstream.generateCalls.length).toBe(2);
    }
    {
      const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T - 1000 }), accountSeed("B")] });
      host.upstream.setRefreshError("A", { status, body: { error: "temporarily_unavailable" } });
      await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "expired token" }] })).rejects.toThrow();
      expect(host.upstream.tokenCalls.length).toBe(1);
      expect(host.upstream.generateCalls.length).toBe(0);
      expect(host.authFile.has("A")).toBe(true);
      expect(host.accounts.get("A")?.authState).toBe("authenticated");
      await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "again" }] })).rejects.toThrow();
      expect(host.upstream.tokenCalls.length).toBe(1);
      expect(host.upstream.generateCalls.length).toBe(0);
    }
  }

  const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T - 1000 }), accountSeed("B")] });
  const expiredAuth = host.authRecord("A");
  const expiredResult = await failedText(() =>
    host.chat(
      "A",
      { model: "gemini-helium-high", messages: [{ role: "user", content: "expired old value" }] },
      { authOverride: expiredAuth, skipFresh: true },
    ),
  );
  expect(expiredResult.failed).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(0);
  expect(host.upstream.tokenCalls.length).toBe(0);

  const mismatchHost = await createFakeHost();
  mismatchHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const auth = mismatchHost.authRecord("A");
  mismatchHost.secretStore.seed(auth.credentialRef, {
    accessToken: accountSeed("A").accessToken,
    refreshToken: accountSeed("A").refreshToken,
    expiresAt: T - 1000,
    subject: "subject-other",
    project: "project-other",
    authVersion: "v9",
  });
  const mismatch = await failedText(() =>
    mismatchHost.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "bad vault secret" }] }),
  );
  expect(mismatch.failed).toBe(true);
  expect(mismatchHost.upstream.generateCalls.length).toBe(0);
});

test("A13 fails closed when the secret store is unavailable, read-only, plaintext-only or host auth writes are refused", async () => {
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    host.secretStore.mode = "unavailable";
    host.upstream.issueCode("A", "code-A-unavailable");
    const started = await host.signIn();
    let errorText = started.error ?? "";
    if (started.ok) {
      const finished = await host.completeCallback(started.session!, { code: "code-A-unavailable" });
      expect(finished.ok).toBe(false);
      errorText += ` ${finished.error ?? ""} ${finished.code ?? ""}`;
    }
    expect(errorText).toMatch(/secret|store|credential|unavailable|凭据/i);
    expect(host.secretStore.puts.length).toBe(0);
    const generateBefore = host.upstream.generateCalls.length;
    await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "no store" }] })).rejects.toThrow();
    expect(host.upstream.generateCalls.length).toBe(generateBefore);
    expect(host.secretInAuthFile).toBe(false);
  }
  {
    const host = await createFakeHost();
    const before = authSnapshot(host);
    host.secretStore.mode = "readonly";
    host.upstream.issueCode("A", "code-A-readonly");
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const finished = await host.completeCallback(started.session!, { code: "code-A-readonly" });
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(/secret|store|readonly|read-only|credential|凭据/i);
    expect(authSnapshot(host)).toBe(before);
    expect(host.secretStore.puts.length).toBe(0);
    expect(host.secretInAuthFile).toBe(false);
  }
  {
    const host = await createFakeHost();
    const before = authSnapshot(host);
    host.secretStore.mode = "plaintext";
    host.upstream.issueCode("A", "code-A-plaintext");
    const started = await host.signIn();
    let errorText = started.error ?? "";
    if (started.ok) {
      const finished = await host.completeCallback(started.session!, { code: "code-A-plaintext" });
      expect(finished.ok).toBe(false);
      errorText += ` ${finished.error ?? ""} ${finished.code ?? ""}`;
    }
    expect(errorText).toMatch(/protect|plaintext|secret|store|凭据|保护/i);
    expect(authSnapshot(host)).toBe(before);
    expect(host.secretStore.puts.length).toBe(0);
    expect(host.secretInAuthFile).toBe(false);
    const backup = JSON.stringify(host.authJson());
    expect(backup).not.toContain("access-");
    expect(backup).not.toContain("refresh-");
  }
  {
    const host = await createFakeHost({ runtime: { secretStore: undefined } });
    const before = authSnapshot(host);
    host.upstream.issueCode("A", "code-A-nostore");
    const started = await host.signIn();
    let errorText = started.error ?? "";
    if (started.ok) {
      const finished = await host.completeCallback(started.session!, { code: "code-A-nostore" });
      expect(finished.ok).toBe(false);
      errorText += ` ${finished.error ?? ""} ${finished.code ?? ""}`;
    }
    expect(errorText).toMatch(/secret|store|credential|unavailable|凭据/i);
    expect(authSnapshot(host)).toBe(before);
    expect(host.secretInAuthFile).toBe(false);
    const generateBefore = host.upstream.generateCalls.length;
    await expect(host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "no store" }] })).rejects.toThrow();
    expect(host.upstream.generateCalls.length).toBe(generateBefore);
  }
  {
    const host = await createFakeHost({ authWriteRefused: true });
    const before = authSnapshot(host);
    const beforeSecrets = JSON.stringify(Array.from(host.secretStore.map.entries()));
    host.upstream.issueCode("A", "code-A-refused");
    const started = await host.signIn();
    let errorText = started.error ?? "";
    if (started.ok) {
      const finished = await host.completeCallback(started.session!, { code: "code-A-refused" });
      expect(finished.ok).toBe(false);
      errorText += ` ${finished.error ?? ""} ${finished.code ?? ""}`;
    }
    expect(errorText).toMatch(/auth|store|write|refus|保存|凭据/i);
    expect(authSnapshot(host)).toBe(before);
    expect(JSON.stringify(Array.from(host.secretStore.map.entries()))).toBe(beforeSecrets);
    expect(host.secretStore.map.has("og-cred-subject-A")).toBe(false);
    expect(host.secretInAuthFile).toBe(false);
  }

  {
    const store = new FakeSecretStore();
    const ref = "race-ref";
    store.seed(ref, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: T + 3600_000,
      authVersion: "v1",
      subject: "subject-A",
      project: "project-A",
    });
    const originalGet = store.get.bind(store);
    let raced = false;
    store.get = async (key: string) => {
      const value = await originalGet(key);
      if (!raced && key === ref) {
        raced = true;
        store.map.set(ref, {
          accessToken: "new-v2-access",
          refreshToken: "new-v2-refresh",
          expiresAt: T + 7200_000,
          authVersion: "v2",
        });
      }
      return value;
    };
    const vault = createCredentialVault(store);
    const updated = await vault.updateIfVersion(ref, "v1", {
      accessToken: "stale-v1-access",
      refreshToken: "stale-v1-refresh",
      expiresAt: T + 3600_000,
    });
    expect(updated).toBe(false);
    expect(store.map.get(ref)?.accessToken).toBe("new-v2-access");
    expect(store.map.get(ref)?.authVersion).toBe("v2");
  }

  // Two concurrent conditional updates against the same version: exactly one
  // may win; the other must observe the new version and return false.
  {
    const store = new FakeSecretStore();
    const ref = "concurrent-race-ref";
    store.seed(ref, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: T + 3600_000,
      authVersion: "v1",
      subject: "subject-A",
      project: "project-A",
    });
    const vault = createCredentialVault(store);
    const first = vault.updateIfVersion(ref, "v1", {
      accessToken: "new-access-1",
      refreshToken: "new-refresh-1",
      expiresAt: T + 3600_000,
    });
    const second = vault.updateIfVersion(ref, "v1", {
      accessToken: "new-access-2",
      refreshToken: "new-refresh-2",
      expiresAt: T + 3600_000,
    });
    const results = await Promise.all([first, second]);
    expect(results.filter(Boolean).length).toBe(1);
    const final = store.map.get(ref);
    expect(final?.authVersion).toBe("v1");
    expect(final?.accessToken === "new-access-1" || final?.accessToken === "new-access-2").toBe(true);
    expect(final?.refreshToken === "new-refresh-1" || final?.refreshToken === "new-refresh-2").toBe(true);
  }
});

test("A14 invalidates a signed-out account's credential, catalog, quota, cooldown and tool state without affecting B", async () => {
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", {
    models: { "gemini-old-only": { displayName: "Old Only" } },
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-old-only"] }] }],
  });
  host.upstream.setQuotaResponse("A", quotaSummaryRaw());
  const modelsBefore = await host.models("A");
  expect(Object.keys(modelsBefore)).toContain("gemini-old-only");
  await host.usage("A");
  await host.chat("A", { model: "gemini-old-only", messages: [{ role: "user", content: "before logout" }] });
  const oldAuth = host.authRecord("A");
  const oldLoader = await host.loader("A");
  const bAuth = host.authRecord("B");
  const bSecretBefore = JSON.stringify(host.secretStore.map.get(bAuth.credentialRef));
  const generateBefore = host.upstream.generateCalls.length;
  host.signOut("A");
  expect(host.authFile.has("A")).toBe(false);
  await expect(host.models("A")).rejects.toThrow();
  await expect(host.chat("A", { model: "gemini-old-only", messages: [{ role: "user", content: "fixed A" }] })).rejects.toThrow();
  // Real host.js authCopy(key) returns undefined after logout. Observe the
  // logout through the old loader first; the plugin must then reject both
  // the old loader and a stale host-delivered copy of the old record.
  const oldLoaderResult = await failedText(() =>
    oldLoader.fetch("https://omnigravity.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-old-only", messages: [{ role: "user", content: "old loader" }] }),
    }),
  );
  expect(oldLoaderResult.failed).toBe(true);
  const oldAuthResult = await failedText(() =>
    host.chat(
      "A",
      { model: "gemini-old-only", messages: [{ role: "user", content: "old auth" }] },
      { authOverride: oldAuth, skipFresh: true },
    ),
  );
  expect(oldAuthResult.failed).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(generateBefore);

  const modelsB = await host.models("B");
  expect(Object.keys(modelsB).length).toBeGreaterThan(0);
  const responseB = await host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "B still works" }] });
  expect(responseB).toBeInstanceOf(Response);
  expect(host.upstream.generateCalls.at(-1)?.accountId).toBe("B");
  expect(JSON.stringify(host.secretStore.map.get(bAuth.credentialRef))).toBe(bSecretBefore);

  host.upstream.setModelsResponse("A", {
    models: { "gemini-helium-high": { displayName: "Gemini Helium (High)" } },
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-helium-high"] }] }],
  });
  const code = host.upstream.issueCode("A", "code-A-relogin");
  const started = await host.signIn({ account: "A" });
  expect(started.ok).toBe(true);
  const finished = await host.completeCallback(started.session!, { code });
  expect(finished.ok).toBe(true);
  // B still occupies its slot; freshKey allocates the provider's free first
  // slot ("omnigravity") for the re-signed-in A rather than assuming "A".
  const newSlot = finished.savedAccountId;
  expect(newSlot).toBeTruthy();
  expect(newSlot).not.toBe("A");
  expect(newSlot === PROVIDER_ID || newSlot!.startsWith(`${PROVIDER_ID}#`)).toBe(true);
  expect(Array.from(host.authFile.keys()).sort()).toEqual(["B", newSlot!].sort());
  const newAuth = host.authRecord(newSlot!);
  expect(newAuth.subject).toBe(oldAuth.subject);
  expect(newAuth.authVersion).not.toBe(oldAuth.authVersion);
  expect(newAuth.credentialRef).not.toBe(oldAuth.credentialRef);
  const modelsAfter = await host.models(newSlot!);
  expect(Object.keys(modelsAfter)).toContain("gemini-4-helium-high");
  expect(Object.keys(modelsAfter)).not.toContain("gemini-old-only");
  const oldLoaderAfter = await failedText(() =>
    oldLoader.fetch("https://omnigravity.invalid/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-helium-high", messages: [{ role: "user", content: "stale loader" }] }),
    }),
  );
  expect(oldLoaderAfter.failed).toBe(true);
  const responseA = await host.chat(newSlot!, { model: "gemini-helium-high", messages: [{ role: "user", content: "new A" }] });
  expect(responseA).toBeInstanceOf(Response);
  expect(host.upstream.generateCalls.at(-1)?.accountId).toBe("A");
  expect(host.upstream.generateCalls.at(-1)?.accessToken).toBe(
    host.secretStore.open(newAuth.credentialRef, newAuth.envelope)?.accessToken,
  );
  expect(JSON.stringify(host.secretStore.map.get(bAuth.credentialRef))).toBe(bSecretBefore);

  // Empty host: sequential real sign-ins for two distinct subjects keep both
  // accounts in the provider's own and a fresh "#" slot.
  {
    const upstream = new FakeUpstream([accountSeed("A"), accountSeed("B")]);
    const emptyHost = await createFakeHost({ upstream, accounts: [] });
    const firstCode = upstream.issueCode("A", "code-empty-A");
    const firstStarted = await emptyHost.signIn();
    expect(firstStarted.ok).toBe(true);
    const firstFinished = await emptyHost.completeCallback(firstStarted.session!, { code: firstCode });
    expect(firstFinished.ok).toBe(true);
    expect(firstFinished.savedAccountId).toBe(PROVIDER_ID);
    const secondCode = upstream.issueCode("B", "code-empty-B");
    const secondStarted = await emptyHost.signIn();
    expect(secondStarted.ok).toBe(true);
    const secondFinished = await emptyHost.completeCallback(secondStarted.session!, { code: secondCode });
    expect(secondFinished.ok).toBe(true);
    expect(secondFinished.savedAccountId).toBeTruthy();
    expect(secondFinished.savedAccountId).not.toBe(firstFinished.savedAccountId);
    expect(secondFinished.savedAccountId!.startsWith(`${PROVIDER_ID}#`)).toBe(true);
    expect(emptyHost.authFile.size).toBe(2);
    expect(Array.from(emptyHost.authFile.values()).map((auth) => auth.subject).sort()).toEqual([
      "subject-A",
      "subject-B",
    ]);
  }

  // Empty host: signing the same subject in again deduplicates into the
  // existing slot (settle), leaving one account.
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    const dedupHost = await createFakeHost({ upstream, accounts: [] });
    for (const [index, codeName] of ["code-dedup-1", "code-dedup-2"].entries()) {
      const code = upstream.issueCode("A", codeName);
      const started = await dedupHost.signIn();
      expect(started.ok).toBe(true);
      const finished = await dedupHost.completeCallback(started.session!, { code });
      expect(finished.ok).toBe(true);
      expect(finished.savedAccountId).toBe(PROVIDER_ID);
      expect(dedupHost.authFile.size).toBe(1);
      expect(dedupHost.authRecord(PROVIDER_ID).subject).toBe("subject-A");
      expect(index === 0 || dedupHost.authRecord(PROVIDER_ID).authVersion !== "v1").toBe(true);
    }
  }

  // Occupied provider slot: signInKey/freshKey allocate a "#" slot and
  // callback 单次保存，auth.set 预写会提前发布身份。
  {
    const seededC = accountSeed("C", { id: PROVIDER_ID, subject: "subject-C" });
    const upstream = new FakeUpstream([seededC, accountSeed("A")]);
    const slotHost = await createFakeHost({ upstream, accounts: [seededC] });
    const code = upstream.issueCode("A", "code-slot-A");
    const started = await slotHost.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    expect(session.scopeKey.startsWith(`${PROVIDER_ID}#`)).toBe(true);
    const finished = await slotHost.completeCallback(session, { code });
    expect(finished.ok).toBe(true);
    expect(finished.savedAccountId).toBe(session.scopeKey);
    expect(slotHost.authRecord(session.scopeKey).subject).toBe("subject-A");
    expect(slotHost.authFile.has(PROVIDER_ID)).toBe(true);
    expect(slotHost.authFile.size).toBe(2);
    expect(slotHost.authSetCalls).toHaveLength(0);
    expect(slotHost.authFileWrites).toBe(1);
    expect(slotHost.authRecord(PROVIDER_ID).subject).toBe("subject-C");
  }

  // Host-side callback save failure must not report success or publish the
  // account record.
  {
    const upstream = new FakeUpstream([accountSeed("A")]);
    const saveFailHost = await createFakeHost({ upstream, accounts: [], hostSaveRefused: true });
    const code = upstream.issueCode("A", "code-save-fail");
    const started = await saveFailHost.signIn();
    expect(started.ok).toBe(true);
    const finished = await saveFailHost.completeCallback(started.session!, { code });
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""}`).toMatch(/save|write|refus|保存/i);
    expect(saveFailHost.authFile.size).toBe(0);
    expect(saveFailHost.accounts.size).toBe(0);
    expect(saveFailHost.secretStore.map.size).toBe(0);
    expect(saveFailHost.authSetCalls).toHaveLength(0);
  }
});

test("A15 reauthorizes the same subject in an empty cloud volume and works after the local machine is gone", async () => {
  const localDir = mkdtempSync(join(tmpdir(), "omnigravity-local-"));
  const localFile = join(localDir, "agy-oauth.json");
  const localSentinel = "local-old-token-sentinel-do-not-copy";
  writeFileSync(localFile, JSON.stringify({ access_token: localSentinel, refresh_token: "local-refresh-sentinel" }), "utf8");
  try {
    const upstream = new FakeUpstream([accountSeed("A", { accessToken: "cloud-access-A-v1", refreshToken: "cloud-refresh-A-v1" })]);
    const host = await createFakeHost({ upstream, accounts: [] });
    expect(host.authFile.size).toBe(0);
    const code = upstream.issueCode("A", "code-A-cloud");
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const finished = await host.completeCallback(started.session!, { code });
    expect(finished.ok).toBe(true);
    expect(host.authFile.size).toBe(1);
    const [accountId] = Array.from(host.authFile.keys());
    expect(host.authRecord(accountId).subject).toBe("subject-A");
    const auth = host.authRecord(accountId);
    const stored = host.secretStore.open(auth.credentialRef, auth.envelope);
    expect(stored?.accessToken).not.toBe(localSentinel);
    expect(JSON.stringify(host.authJson())).not.toContain(localSentinel);
    expect(host.upstream.calls.map((call) => call.bodyText ?? "").join("\n")).not.toContain(localSentinel);
    expect(readFileSync(localFile, "utf8")).toContain(localSentinel);

    rmSync(localDir, { recursive: true, force: true });
    host.clock.set(auth.expires - 60_000);
    await host.models(accountId);
    await host.usage(accountId);
    const response = await host.chat(accountId, { model: "gemini-helium-high", messages: [{ role: "user", content: "cloud only" }] });
    expect(response).toBeInstanceOf(Response);
    expect(host.upstream.refreshCalls.length).toBe(1);
    expect(host.upstream.generateCalls.at(-1)?.accessToken).toBe(host.upstream.account("A").accessToken);
    expect(host.upstream.generateCalls.at(-1)?.accessToken).not.toBe(localSentinel);
    expect(host.upstream.externalCalls).toEqual([]);
  } finally {
    rmSync(localDir, { recursive: true, force: true });
  }
});

test("A16 reports local accounts without cloud app permission as blocked with zero real requests and no migration success", async () => {
  const readiness = describeCloudMigrationReadiness({
    localAccounts: [{ subject: "subject-A", email: "a@example.test", plan: "Ultra 20x" }],
    oauthAppApproved: false,
    independentCloudApp: false,
    internalApiPermitted: false,
  });
  expect(readiness.status).toBe("blocked");
  expect(readiness.status).not.toBe("migrated");
  expect(readiness.realRequests).toBe(0);
  expect(readiness.message).toContain("账号已有");
  expect(readiness.message).toContain("云端应用授权未确认");
  expect(readiness.blockers?.length ?? 0).toBeGreaterThan(0);

  const host = await createFakeHost({ oauthApp: null });
  const outcome = await host.signIn();
  expect(outcome.ok).toBe(false);
  const text = `${outcome.error ?? ""} ${(outcome.blockers ?? []).join(" ")} ${outcome.code ?? ""}`;
  expect(text).toMatch(/cloud|云端|app|应用|authorization|授权/i);
  expect(text).not.toMatch(/DPAPI|粘贴令牌|install agy|agy-cli/i);
  expect(host.upstream.calls.length).toBe(0);
  expect(host.upstream.externalCalls).toEqual([]);

  const existingHost = await createFakeHost({ oauthApp: null });
  for (const action of [
    () => existingHost.models("A"),
    () => existingHost.usage("A"),
    () => existingHost.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "local only" }] }),
  ]) {
    const result = await failedText(action);
    expect(result.failed).toBe(true);
    expect(result.text).toMatch(/cloud|云端|app|应用|authorization|授权|permission/i);
    expect(result.text).not.toMatch(/DPAPI|粘贴令牌|install agy|agy-cli/i);
  }
  expect(existingHost.upstream.modelsCalls.length).toBe(0);
  expect(existingHost.upstream.quotaCalls.length).toBe(0);
  expect(existingHost.upstream.generateCalls.length).toBe(0);
  expect(existingHost.upstream.externalCalls).toEqual([]);
});
