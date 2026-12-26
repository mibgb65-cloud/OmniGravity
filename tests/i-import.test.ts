import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { importedRuntime } from "../src/host/imported";
import type { AuthorizationSession } from "../src/types";
import { CredentialEnvelope } from "../src/auth/envelope";
import { createFakeHost } from "./helpers/fake_host";
import { createRealShapeHost } from "./helpers/real_host";
import { accountSeed } from "./helpers/fixtures";
import { T } from "./helpers/clock";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function exportPayload(seed: ReturnType<typeof accountSeed>, overrides: Record<string, unknown> = {}) {
  return {
    format: "omnigravity-import",
    version: 1,
    source: "omniproxy",
    exportedAt: new Date(T).toISOString(),
    accounts: [
      {
        clientId: "imported-client-id",
        clientSecret: "imported-client-secret",
        accessToken: seed.accessToken,
        refreshToken: seed.refreshToken,
        expiresAt: new Date(seed.expires).toISOString(),
        subject: seed.subject,
        email: seed.email,
        project: seed.project,
        plan: seed.plan,
        tier: seed.tier,
        ...overrides,
      },
    ],
  };
}

test("I01 explicitly configured import requires a 32-byte key, blocks OAuth and exposes import", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-import-"));
  const key = join(dir, "key");
  const shortKey = join(dir, "short");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  writeFileSync(shortKey, randomBytes(31), { mode: 0o600 });
  const saved = {
    mode: process.env.OMNIGRAVITY_MODE,
    key: process.env.OMNIGRAVITY_KEY_FILE,
    offlineKey: process.env.OMNIGRAVITY_OFFLINE_KEY_FILE,
  };
  const fakeInput = {
    client: {
      auth: {
        set: async () => undefined,
        lock: async (_input: unknown, fn: (value: unknown) => unknown) => fn(undefined),
      },
    },
    magpie: { account: (id: string) => id, options: () => ({}) },
  };
  try {
    delete process.env.OMNIGRAVITY_MODE;
    delete process.env.OMNIGRAVITY_KEY_FILE;
    delete process.env.OMNIGRAVITY_OFFLINE_KEY_FILE;
    expect(importedRuntime(fakeInput as never)).toBeUndefined();

    process.env.OMNIGRAVITY_MODE = "isolated-mock";
    process.env.OMNIGRAVITY_KEY_FILE = key;
    expect(importedRuntime(fakeInput as never)).toBeUndefined();

    process.env.OMNIGRAVITY_MODE = "imported";
    const deps = importedRuntime(fakeInput as never);
    expect(deps?.secretStore).toBeInstanceOf(CredentialEnvelope);

    process.env.OMNIGRAVITY_KEY_FILE = shortKey;
    expect(importedRuntime(fakeInput as never)).toBeUndefined();
    process.env.OMNIGRAVITY_KEY_FILE = key;

    const real = await createRealShapeHost();
    expect(real.configError).toBeUndefined();
    expect(real.config.provider.omnigravity).toBeDefined();
    expect(typeof real.plugin.auth?.import).toBe("function");
    expect(real.plugin.auth?.importFrom).toContain("OmniProxy");
    const method = real.plugin.auth?.methods.find((candidate) => candidate.type === "oauth");
    expect(method).toBeDefined();
    const session = await (method!.authorize as () => Promise<AuthorizationSession>)();
    expect(session.url).toBe("");
    expect(session.instructions).toContain("从文件导入");
    const cancel = new AbortController();
    const waiting = session.callback(undefined, { signal: cancel.signal });
    cancel.abort();
    expect(await waiting).toMatchObject({ type: "failed", cancelled: true });
  } finally {
    restoreEnv("OMNIGRAVITY_MODE", saved.mode);
    restoreEnv("OMNIGRAVITY_KEY_FILE", saved.key);
    restoreEnv("OMNIGRAVITY_OFFLINE_KEY_FILE", saved.offlineKey);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native install reuses its key, never replaces damaged keys or falls back from explicit modes", async () => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "og-native-"));
  const vars = ["OMNIGRAVITY_MODE", "OMNIGRAVITY_KEY_FILE", "OMNIGRAVITY_OFFLINE_KEY_FILE"];
  const saved = vars.map(name => process.env[name]);
  try {
    for (const name of vars) delete process.env[name];
    const { input } = await createRealShapeHost();
    const native = { ...input, directory: dir, worktree: dir, project: { id: "magpie", worktree: dir } };
    const file = join(dir, "omnigravity-private", "key");
    expect(importedRuntime(native)).toBeUndefined();
    process.chdir(dir);
    for (const mode of ["isolated-mock", "imported", "unknown"]) {
      process.env.OMNIGRAVITY_MODE = mode;
      expect(importedRuntime(native)).toBeUndefined();
    }
    delete process.env.OMNIGRAVITY_MODE;
    expect(existsSync(file)).toBe(false);
    expect(importedRuntime(native)?.secretStore).toBeInstanceOf(CredentialEnvelope);
    const key = readFileSync(file);
    expect(key.length).toBe(32);
    expect(importedRuntime(native)?.secretStore).toBeInstanceOf(CredentialEnvelope);
    expect(readFileSync(file).equals(key)).toBe(true);
    writeFileSync(file, "broken");
    expect(importedRuntime(native)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("broken");
    rmSync(file);
    expect(importedRuntime(native)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  } finally {
    process.chdir(cwd);
    vars.forEach((name, index) => restoreEnv(name, saved[index]));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web import rejects oversized JSON and over-limit batches before contacting Google", async () => {
  const seed = accountSeed("A");
  const host = await createFakeHost({ accounts: [seed] });
  const run = host.plugin.auth!.import!;
  const account = exportPayload(seed).accounts[0];
  const tooMany = await run([JSON.stringify(Array(100).fill(account)), JSON.stringify(account)]);
  expect(tooMany).toMatchObject([{ type: "failed", code: "invalid_import" }]);
  expect(await run([" ".repeat(1024 * 1024) + JSON.stringify(account)])).toMatchObject([
    { type: "failed", code: "invalid_import" },
  ]);
  expect(await run(["\uFEFF" + JSON.stringify(account)])).toMatchObject([{ type: "success" }]);
});

test("账号匹配只依据稳定主体，不因邮箱变更重复添加或因同名合并", async () => {
  const { plugin } = await createFakeHost();
  const same = plugin.auth!.same!;
  const old = { type: "oauth" as const, credentialRef: "test", authVersion: "1", expires: T,
    accountId: "123", subject: "123", email: "before@example.test" };
  expect(same({ ...old, accountId: undefined, uid: "123", email: "after@example.test" }, old)).toBe(true);
  expect(same({ ...old, accountId: undefined, uid: "456", subject: "456" }, old)).toBe(false);
});

test("I02 imports an OmniProxy export, verifies identity and project, and seals tokens with client config", async () => {
  const seed = accountSeed("A");
  const host = await createFakeHost({ accounts: [seed] });
  const results = await host.plugin.auth!.import!([JSON.stringify(exportPayload(seed))]);
  const list = Array.isArray(results) ? results : [results];
  expect(list.length).toBe(1);
  const result = list[0] as unknown as Record<string, unknown>;
  expect(result.type).toBe("success");
  expect(result.subject).toBe(seed.subject);
  expect(result.email).toBe(seed.email);
  expect(result.project).toBe(seed.project);
  expect(result.plan).toBe("Ultra 20x");
  expect(result.tier).toBe(seed.tier);
  expect(String(result.credentialRef)).toMatch(/^og-cred-/);
  expect(String(result.refresh)).toMatch(/^og-[a-f0-9]{32}$/);
  expect(result.envelope).toBeString();
  const secret = host.secretStore.open(String(result.credentialRef), result.envelope);
  expect(secret.accessToken).toBe(seed.accessToken);
  expect(secret.refreshToken).toBe(seed.refreshToken);
  expect(secret.clientId).toBe("imported-client-id");
  expect(secret.clientSecret).toBe("imported-client-secret");
  expect(secret.subject).toBe(seed.subject);
  expect(secret.project).toBe(seed.project);
  expect(host.upstream.refreshCalls.length).toBe(0);
  expect(JSON.stringify(result)).not.toContain("imported-client-secret");
  expect(JSON.stringify(result)).not.toContain(seed.accessToken);
  expect(JSON.stringify(result)).not.toContain(seed.refreshToken);
});

test("I03 expired imported access token refreshes with the imported client configuration", async () => {
  const seed = accountSeed("B");
  const host = await createFakeHost({ accounts: [seed] });
  const payload = exportPayload(seed, {
    accessToken: "stale-access",
    expiresAt: new Date(T - 60_000).toISOString(),
  });
  const results = await host.plugin.auth!.import!([JSON.stringify(payload)]);
  const result = (Array.isArray(results) ? results[0] : results) as unknown as Record<string, unknown>;
  expect(result.type).toBe("success");
  expect(host.upstream.refreshCalls.length).toBe(1);
  const tokenCall = host.upstream.tokenCalls.at(-1)!;
  expect(tokenCall.grantType).toBe("refresh_token");
  expect(tokenCall.clientId).toBe("imported-client-id");
  expect(tokenCall.form?.get("client_secret")).toBe("imported-client-secret");
  const secret = host.secretStore.open(String(result.credentialRef), result.envelope);
  expect(secret.accessToken).not.toBe("stale-access");
  expect(secret.refreshToken).not.toBe(seed.refreshToken);
  expect(secret.expiresAt).toBeGreaterThan(T);
  expect(secret.clientId).toBe("imported-client-id");
  expect(secret.clientSecret).toBe("imported-client-secret");
});

test("I04 rejects malformed imports and mismatched identity without writing auth", async () => {
  const seed = accountSeed("A");
  const host = await createFakeHost({ accounts: [seed] });
  const malformed = await host.plugin.auth!.import!(["not json"]);
  expect((Array.isArray(malformed) ? malformed[0] : malformed)).toMatchObject({
    type: "failed",
    code: "invalid_import",
  });
  const mismatched = await host.plugin.auth!.import!([
    JSON.stringify(exportPayload(seed, { subject: "other-subject" })),
  ]);
  const result = (Array.isArray(mismatched) ? mismatched[0] : mismatched) as unknown as Record<string, unknown>;
  expect(result.type).toBe("failed");
  expect(result.code).toBe("subject_changed");
  expect(host.authSetCalls.length).toBe(0);
  const missing = await host.plugin.auth!.import!([JSON.stringify({ accounts: [{ clientId: "only" }] })]);
  expect((Array.isArray(missing) ? missing[0] : missing)).toMatchObject({
    type: "failed",
    code: "invalid_import",
  });
});

test("I05 restricts callers to Antigravity when OMNIGRAVITY_ALLOWED_CALLERS is set", async () => {
  const saved = process.env.OMNIGRAVITY_ALLOWED_CALLERS;
  process.env.OMNIGRAVITY_ALLOWED_CALLERS = "antigravity";
  try {
    const seed = accountSeed("A");
    const host = await createFakeHost({ accounts: [seed] });
    const request = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };
    const allowed = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "antigravity" } });
    expect(allowed.status).toBe(200);
    const alias = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "agy" } });
    expect(alias.status).toBe(200);
    const blocked = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "codex" } });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("caller_not_allowed");
    const missing = await host.chat("A", request);
    expect(missing.status).toBe(403);
    expect(host.upstream.generateCalls.length).toBe(2);
  } finally {
    restoreEnv("OMNIGRAVITY_ALLOWED_CALLERS", saved);
  }
});
