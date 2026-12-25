import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeHost, FakeMagpieHost, TEST_OAUTH_APP } from "./helpers/fake_host";
import type { SignInSession } from "./helpers/fake_host";
import { FakeUpstream } from "./helpers/fake_upstream";
import { accountSeed, generateResponseJson, quotaSummaryRaw } from "./helpers/fixtures";
import { T } from "./helpers/clock";
import { waitUntil } from "./helpers/async";
import { httpGet } from "./helpers/http";
import {
  describeCloudMigrationReadiness,
  evaluateAuthorizationReadiness,
  REQUIRED_SCOPES,
} from "../src/auth/permissions";

function authSnapshot(host: FakeMagpieHost): string {
  return JSON.stringify(host.authJson());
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
  } finally {
    await host.cancelSignIn(session);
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
    const late = await host.rawCallbackGet(session, callbackUrl(session.redirectUri, { code: "late", state: session.state }));
    expect(late.status === 0 || late.status >= 400).toBe(true);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
  }
  {
    const host = await createFakeHost({ runtime: { oauthTimeoutMs: 30 } });
    const before = authSnapshot(host);
    const started = await host.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const finished = await host.finishSession(session);
    expect(finished.ok).toBe(false);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).toMatch(/timeout|timed out|expired|超时/i);
    expect(host.upstream.tokenCalls.length).toBe(0);
    expect(authSnapshot(host)).toBe(before);
    const late = await host.rawCallbackGet(session, callbackUrl(session.redirectUri, { code: "late", state: session.state }));
    expect(late.status === 0 || late.status >= 400).toBe(true);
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
  const stored = host.secretStore.map.get(auth.credentialRef);
  expect(stored?.accessToken.length ?? 0).toBeGreaterThan(0);
  expect(stored?.refreshToken.length ?? 0).toBeGreaterThan(0);
  expect(stored?.expiresAt).toBe(auth.expires);
  expect(host.secretInAuthFile).toBe(false);
  const authText = JSON.stringify(host.authJson());
  expect(authText).not.toContain(stored?.accessToken ?? "__never__");
  expect(authText).not.toContain(stored?.refreshToken ?? "__never__");

  const secondCode = host.upstream.issueCode("A", "code-A-2");
  const secondStarted = await host.signIn();
  expect(secondStarted.ok).toBe(true);
  const secondFinished = await host.completeCallback(secondStarted.session!, { code: secondCode });
  expect(secondFinished.ok).toBe(true);
  expect(secondFinished.savedAccountId).toBe("A");
  expect(host.authFile.size).toBe(2);
  expect(host.authRecord("A").subject).toBe("subject-A");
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

  const oldRefresh = currentSecret!.refreshToken;
  host.clock.set(currentSecret!.expiresAt - 60_000);
  host.upstream.setOmitRefreshOnRefresh("A", true);
  await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "second" }] });
  const after = host.secretStore.map.get(host.authRecord("A").credentialRef);
  expect(host.upstream.refreshCalls.length).toBe(2);
  expect(after?.refreshToken).toBe(oldRefresh);
  expect(after?.accessToken).not.toBe(currentSecret!.accessToken);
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
    host.upstream.setRefreshDelay("A", 60);
    const pending = host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "remove during refresh" }] });
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "refresh in flight");
    host.signOut("A");
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host.authFile.has("A")).toBe(false);
    expect(host.accounts.get("A")?.removed).toBe(true);
    for (const auth of host.authFile.values()) expect(auth.credentialRef).not.toBe("cred-A-v1");
  }
  {
    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 60_000 }), accountSeed("B")] });
    host.upstream.setRefreshDelay("A", 60);
    const pending = host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "reauth during refresh" }] });
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "refresh in flight");
    await host.reauthorize("A", {
      authVersion: "v2",
      credentialRef: "cred-A-v2",
      accessToken: "access-A-v2",
      refreshToken: "refresh-A-v2",
      expires: T + 7200_000,
    });
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const auth = host.authRecord("A");
    expect(auth.authVersion).toBe("v2");
    expect(auth.credentialRef).toBe("cred-A-v2");
    expect(auth.expires).toBe(T + 7200_000);
    expect(host.secretStore.map.get("cred-A-v2")?.accessToken).toBe("access-A-v2");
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
    const host = await createFakeHost({ authWriteRefused: true });
    const before = authSnapshot(host);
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
    expect(host.secretInAuthFile).toBe(false);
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
  const generateBefore = host.upstream.generateCalls.length;
  host.signOut("A");
  expect(host.authFile.has("A")).toBe(false);
  await expect(host.models("A")).rejects.toThrow();
  await expect(host.chat("A", { model: "gemini-old-only", messages: [{ role: "user", content: "fixed A" }] })).rejects.toThrow();
  await expect(
    host.chat(
      "A",
      { model: "gemini-old-only", messages: [{ role: "user", content: "old auth" }] },
      { authOverride: oldAuth, skipFresh: true },
    ),
  ).rejects.toThrow();
  expect(host.upstream.generateCalls.length).toBe(generateBefore);

  const modelsB = await host.models("B");
  expect(Object.keys(modelsB).length).toBeGreaterThan(0);
  const responseB = await host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "B still works" }] });
  expect(responseB).toBeInstanceOf(Response);
  expect(host.upstream.generateCalls.at(-1)?.accountId).toBe("B");

  await host.reauthorize("A", { authVersion: "v2", credentialRef: "cred-A-v2", accessToken: "access-A-v2", refreshToken: "refresh-A-v2" });
  host.upstream.setModelsResponse("A", {
    models: { "gemini-helium-high": { displayName: "Gemini Helium (High)" } },
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-helium-high"] }] }],
  });
  const modelsAfter = await host.models("A");
  expect(Object.keys(modelsAfter)).toContain("gemini-helium-high");
  expect(Object.keys(modelsAfter)).not.toContain("gemini-old-only");
  const responseA = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "new A" }] });
  expect(responseA).toBeInstanceOf(Response);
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
    const stored = host.secretStore.map.get(auth.credentialRef);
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
});
