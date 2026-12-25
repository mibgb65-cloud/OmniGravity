import { expect, test } from "bun:test";
import { planForTier } from "../src/auth/oauth";
import { parseQuotaSummary, toUsageResult } from "../src/quota/quota";
import { wireSimulatedScheduler } from "./helpers/scheduler_host";
import { createCredentialVault } from "../src/auth/credentials";
import { FakeSecretStore } from "./helpers/fake_secret_store";
import { createFakeHost } from "./helpers/fake_host";
import { deferred, waitUntil } from "./helpers/async";
import { generateResponseJson, sseFrame, sseResponse } from "./helpers/fixtures";

const request = { model: "gemini-helium-high", messages: [{ role: "user" as const, content: "hello" }] };

test("宿主重登后立即拒绝旧授权，凭据封套不可移植或篡改", async () => {
  const host = await createFakeHost();
  const login = async () => {
    const start = await host.signIn();
    const code = host.upstream.issueCode("A", crypto.randomUUID());
    expect((await host.completeCallback(start.session!, { code })).ok).toBe(true);
    return host.authRecord("A");
  };
  const first = await login();
  const second = await login();
  expect(first.revision).not.toBe(second.revision);
  expect(() => host.secretStore.open(second.credentialRef, first.envelope)).toThrow();
  expect(() => host.secretStore.open(first.credentialRef, first.envelope + "x")).toThrow();
  await expect(host.chat("A", request, { authOverride: first, skipFresh: true })).rejects.toThrow();
  expect(host.upstream.generateCalls).toHaveLength(0);
  expect((await host.chat("A", request)).status).toBe(200);
});

test("刷新途中项目改变或宿主无法读取，不提交迟到凭据", async () => {
  for (const change of ["project", "unreadable"]) {
    const host = await createFakeHost();
    const old = host.authRecord("A");
    const initial = structuredClone(host.secretStore.map.get(old.credentialRef));
    host.upstream.setRefreshDelay("A", 100);
    const pending = host.refresh("A");
    await waitUntil(() => host.upstream.refreshCalls.length === 1, 1500, "刷新在途");
    if (change === "project") host.authFile.get("A")!.project = "another";
    else host.pluginInput.client!.auth!.lock = async () => { throw Error("unavailable"); };
    await pending;
    expect(host.secretStore.map.get(old.credentialRef)).toEqual(initial);
    expect(host.authRecord("A").expires).toBe(old.expires);
  }
});

test("只接受 Magpie 实际发送的流式用量控制字段", async () => {
  const host = await createFakeHost();
  host.upstream.setGenerateHandler("A", () => sseResponse(sseFrame(generateResponseJson())));
  const valid = { ...request, stream: true, stream_options: { include_usage: true } };
  expect((await (await host.chat("A", valid)).text()).includes("[DONE]")).toBe(true);
  for (const stream_options of [null, { include_usage: "true" }, { include_usage: true, other: true }]) {
    expect((await host.chat("A", { ...valid, stream_options })).status).toBe(400);
  }
  expect(host.upstream.generateCalls).toHaveLength(1);
});

test("识别订阅档位，微量正额度不能被舍入为耗尽", () => {
  expect(planForTier("g1-ultra-lite-tier")).toBe("Ultra 5x");
  expect(planForTier("g1-free-tier")).toBe("Free");
  const snapshot = parseQuotaSummary({ groups: [{ displayName: "Gemini Models", buckets: [
    { bucketId: "one", remainingFraction: 1e-20, resetTime: new Date(Date.now() + 60000).toISOString() },
  ] }] });
  const usage = toUsageResult(snapshot, { now: Date.now(), modelsByGroup: { "Gemini Models": [request.model] } });
  expect(usage.windows?.[0].used).toBeLessThan(100);
});

test("最后一次条件写入等待期间撤销或替换，旧结果不能复活", async () => {
  for (const replace of [false, true]) {
    const store = new FakeSecretStore();
    const vault = createCredentialVault(store);
    const old = { subject: "s", project: "p", authVersion: "v1", expiresAt: Date.now() + 60000,
      accessToken: "fixture-a", refreshToken: "fixture-b" };
    await vault.save("ref", old);
    const started = deferred<void>(), resume = deferred<void>();
    const cas = store.compareExchange.bind(store);
    store.compareExchange = async (ref, expected, next) => {
      if (next?.accessToken === "late") {
        started.resolve();
        await resume.promise;
      }
      return cas(ref, expected, next);
    };
    const late = vault.updateIfVersion("ref", "v1", { ...old, accessToken: "late" });
    await started.promise;
    await vault.remove("ref");
    if (replace) await vault.save("ref", { ...old, authVersion: "v2" });
    resume.resolve();
    expect(await late).toBe(false);
    expect(await vault.load("ref")).toEqual(replace ? { ...old, authVersion: "v2" } : null);
  }
});

test("429 中断、归属不明或混合拒绝不得冷却账号，保留 Retry-After", async () => {
  const host = await createFakeHost();
  for (const message of [null, "Quota will reset after 1 hour", "Permission denied. You have exhausted your capacity. Quota will reset after 1h"]) {
    const data = JSON.stringify({ error: { message: message ?? "You have exhausted your capacity. Quota will reset after 1h" } });
    host.upstream.setGenerateHandler("A", () => new Response(message ? data : new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(data)); },
      pull(c) { c.error(new Error("broken")); },
    }), { status: 429, headers: { "retry-after": "42", "content-type": "application/json" } }));
    const reply = await host.chat("A", request);
    expect(reply.status).toBe(429);
    expect(reply.headers.get("retry-after")).toBe("42");
    expect((await reply.json() as any).error.code).not.toBe("account_rate_limited");
    const wired = await wireSimulatedScheduler(host, { accountIds: ["A", "B"] });
    const outcome = await wired.scheduler.run({ request, accounts: wired.accounts, config: { mode: "queue" } });
    expect(outcome.attempts.map(item => item.accountId)).toEqual(["A"]);
  }
});

test("24KiB 首事件在不同字节分片下保持一致", async () => {
  const host = await createFakeHost();
  const text = "测".repeat(8192);
  const body = ": ok\r\n\r\n" + sseFrame(generateResponseJson(text)).replace('{"response":', '{"response":\ndata: ') + sseFrame("[DONE]");
  for (const splitEvery of [undefined, 18432, 16385, 1023, 7]) {
    host.upstream.setGenerateHandler("A", () => sseResponse(body, { splitEvery }));
    const reply = await host.chat("A", { ...request, stream: true });
    expect(reply.status).toBe(200);
    const data = await reply.text();
    expect(data.includes(text)).toBe(true);
    expect(data.match(/\[DONE\]/g)).toHaveLength(1);
  }
});


test("登录期间目标槽被其他主体占用时拒绝发布", async () => {
  const host = await createFakeHost();
  const start = await host.signIn();
  const slot = start.session!.scopeKey;
  const other = host.authRecord("B");
  host.authFile.set(slot, other);
  const code = host.upstream.issueCode("A", crypto.randomUUID());
  expect((await host.completeCallback(start.session!, { code })).ok).toBe(false);
  expect(host.authRecord(slot)).toEqual(other);
  expect(host.authSetCalls).toHaveLength(0);
});
