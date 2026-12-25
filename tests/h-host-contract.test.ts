import { test, expect } from "bun:test";
import { createFakeHost } from "./helpers/fake_host";
import { accountSeed, availableModelsRaw, baseHostCapabilities, errorJson, generateResponseJson, jsonResponse, sseFrame } from "./helpers/fixtures";
import { waitUntil } from "./helpers/async";
import { installConsoleCapture } from "./helpers/env";
import { PROVIDER_ID, PROVIDER_NPM } from "../src/config";
import { inspectHostCompatibility } from "../src/host/contract";
import { isPluginError } from "../src/errors";
import { createRealShapeHost } from "./helpers/real_host";
import { redactText, redactValue } from "../src/redact";

async function failedText(fn: () => Promise<unknown>): Promise<{ failed: boolean; text: string }> {
  try {
    const value = await fn();
    if (value instanceof Response) {
      return { failed: value.status >= 400, text: await value.clone().text().catch(() => "") };
    }
    return { failed: false, text: JSON.stringify(value) };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return { failed: true, text: error instanceof Error ? `${error.message} ${code ?? ""}` : String(error) };
  }
}

test("H01 loads twice into one independent omnigravity provider using openai-compatible chat", async () => {
  const host = await createFakeHost();
  const loaded = await host.loadTwice();
  expect(loaded.length).toBe(2);
  const providers = Object.keys(host.config.provider);
  expect(providers).toEqual([PROVIDER_ID]);
  const entry = host.config.provider[PROVIDER_ID];
  expect(entry).toBeDefined();
  expect(entry.name.length).toBeGreaterThan(0);
  expect(entry.npm).toBe(PROVIDER_NPM);
  expect(entry.api).toMatch(/^https:\/\//);
  expect(host.plugin.auth?.provider).toBe(PROVIDER_ID);
  expect(host.plugin.provider?.id).toBe(PROVIDER_ID);
  expect(host.plugin.auth?.provider).toBe(host.plugin.provider?.id);
  for (const oldId of ["antigravity", "agy-cli", "agy-tui", "agy"]) {
    expect(host.config.provider[oldId]).toBeUndefined();
  }
  expect(Array.from(host.authFile.keys())).toEqual(["A", "B"]);
});

test("H02 exposes Magpie hooks that use the passed identity, return standard Response and keep cancellation", async () => {
  const host = await createFakeHost();
  expect(typeof host.plugin.config).toBe("function");
  expect(host.plugin.auth?.methods.some((method) => method.type === "oauth")).toBe(true);
  expect(typeof host.plugin.auth?.refresh).toBe("function");
  expect(typeof host.plugin.auth?.usage).toBe("function");
  expect(typeof host.plugin.auth?.loader).toBe("function");
  expect(typeof host.plugin.provider?.models).toBe("function");
  expect(host.plugin.auth?.cli).toBeUndefined();
  expect(host.plugin.auth?.methods.every((method) => method.type !== "api")).toBe(true);

  const code = host.upstream.issueCode("A");
  const signIn = await host.signIn();
  expect(signIn.ok).toBe(true);
  expect(signIn.session).toBeDefined();
  const completed = await host.completeCallback(signIn.session!, { code });
  expect(completed.ok).toBe(true);
  expect(completed.savedAccountId).toBe("A");
  expect(completed.http?.forwarded).toBe(true);

  const refreshed = await host.refresh("A");
  expect(refreshed.ok).toBe(true);

  const modelsA = await host.models("A");
  expect(Object.keys(modelsA).length).toBeGreaterThan(0);
  const modelsB = await host.models("B");
  expect(Object.keys(modelsB).length).toBeGreaterThan(0);
  expect(host.upstream.modelsCalls.find((call) => call.accountId === "A")?.project).toBe("project-A");
  expect(host.upstream.modelsCalls.find((call) => call.accountId === "B")?.project).toBe("project-B");

  const usage = await host.usage("A");
  expect(Array.isArray(usage.windows)).toBe(true);
  expect(host.upstream.quotaCalls.find((call) => call.accountId === "A")?.project).toBe("project-A");

  const normal = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] });
  expect(normal).toBeInstanceOf(Response);
  // host.js auth.get is a {data:undefined} stub; models->loader must not rely on it.
  expect(host.authGetCalls.length).toBe(0);
  for (const call of host.authSetCalls) expect(call.pathId).toBe(PROVIDER_ID);
  const normalCall = host.upstream.generateCalls.at(-1);
  expect(normalCall?.accountId).toBe("A");
  expect(normalCall?.project).toBe("project-A");
  const login = host.authRecord("A");
  const currentSecret = host.secretStore.open(login.credentialRef, login.envelope);
  expect(normalCall?.accessToken).toBe(currentSecret?.accessToken);

  let sawSignal: AbortSignal | undefined;
  host.upstream.setGenerateHandler("A", (call) => {
    sawSignal = call.signal;
    return new Promise<Response>((_, reject) => {
      if (call.signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
      call.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });
  const controller = new AbortController();
  const pending = host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "cancel me" }] }, { signal: controller.signal });
  pending.catch(() => undefined);
  await waitUntil(() => sawSignal !== undefined, 1500, "fetch signal forwarded to upstream");
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(sawSignal?.aborted).toBe(true);
});

test("H03 uses only the account selected by the host and never rotates inside one fetch", async () => {
  const host = await createFakeHost();
  host.upstream.setGenerateHandler("B", () =>
    jsonResponse({ error: { code: 429, message: "quota will reset after 2m" } }, 429, { "retry-after": "120" }),
  );
  const res = await host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "hello" }] });
  expect(res.status).toBe(429);
  expect(host.upstream.generateCalls.length).toBe(1);
  expect(host.upstream.generateCalls[0].accountId).toBe("B");
  expect(host.upstream.generateCalls[0].accessToken).toBe(accountSeed("B").accessToken);
  expect(host.upstream.generateCalls[0].project).toBe("project-B");
  expect(host.upstream.generateCalls.some((call) => call.accountId === "A")).toBe(false);

  const second = await createFakeHost();
  second.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  second.upstream.setModelsResponse("B", availableModelsRaw(["gemini-helium-high"]));
  second.upstream.setGenerateHandler("A", () =>
    errorJson(
      429,
      { error: { message: "You have exhausted your capacity on this model. Your quota will reset after 2m." } },
      { "retry-after": "120" },
    ),
  );
  second.upstream.setGenerateHandler("B", () =>
    jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "from B" }] }, finishReason: "STOP" }] } }),
  );
  const limited = await second.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "hello" }] });
  expect(limited.status).toBe(429);
  expect(second.upstream.generateCalls.length).toBe(1);
  expect(second.upstream.generateCalls[0].accountId).toBe("A");
  expect(second.upstream.generateCalls.some((call) => call.accountId === "B")).toBe(false);
});

test("H04 reports concrete host incompatibilities and blocks affected capabilities without degrading", async () => {
  const missingHooks = inspectHostCompatibility(
    baseHostCapabilities({ hooks: { authRefresh: false, authUsage: false, providerModels: false, loopbackPaste: false } }),
  );
  expect(missingHooks.compatible).toBe(false);
  const hookCodes = missingHooks.blockers.map((blocker) => blocker.code).join(" ");
  expect(hookCodes).toMatch(/authRefresh|auth_refresh/i);
  expect(hookCodes).toMatch(/authUsage|auth_usage/i);
  expect(hookCodes).toMatch(/providerModels|provider_models/i);
  expect(hookCodes).toMatch(/loopbackPaste|loopback_paste/i);
  expect(missingHooks.blockers.every((blocker) => blocker.blocking === true && blocker.detail.length > 0)).toBe(true);

  const disabled = inspectHostCompatibility(baseHostCapabilities({ providerEnabled: false }));
  expect(disabled.compatible).toBe(false);
  expect(disabled.blockers.some((blocker) => blocker.code === "provider_disabled")).toBe(true);

  const noQuota = inspectHostCompatibility(baseHostCapabilities({ quotaQuery: "forbidden" }));
  expect(noQuota.compatible).toBe(false);
  expect(noQuota.blockers.some((blocker) => blocker.code === "quota_query_forbidden")).toBe(true);

  const noRouting = inspectHostCompatibility(
    baseHostCapabilities({
      routing: {
        queue: false,
        balanced: false,
        preferredTier: false,
        fixedAccount: false,
        maxAttempts: 1,
        retryClassification: false,
      },
    }),
  );
  expect(noRouting.compatible).toBe(false);
  const routingText = noRouting.blockers.map((blocker) => `${blocker.code}:${blocker.capability}`).join(" ");
  expect(routingText).toMatch(/routing|queue|balanced|preferred|fixed|retry/i);
  expect(noRouting.blockers.some((blocker) => blocker.code === "routing_unsupported")).toBe(true);

  const tooManyAttempts = inspectHostCompatibility(
    baseHostCapabilities({ routing: { maxAttempts: 4 } as never }),
  );
  expect(tooManyAttempts.compatible).toBe(false);
  expect(tooManyAttempts.blockers.some((blocker) => blocker.code === "routing_unsupported")).toBe(true);

  // Real v0.1.7582 host shape: no hostCapabilities field, no runtime.
  // Required routing/quota/credential capabilities cannot be proven, so the
  // plugin must explicitly block instead of registering with assumed defaults.
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("network denied in host contract test");
  }) as unknown as typeof fetch;
  try {
    for (const packageOptions of [
      {},
      { routing: { mode: "queue", preferredTier: "ultra-20x" } },
      { routing: { fixedAccount: "A" } },
    ]) {
      const real = await createRealShapeHost({ packageOptions });
      expect(isPluginError(real.configError)).toBe(true);
      if (isPluginError(real.configError)) {
        expect(real.configError.code).toMatch(/host_incompatible|host_capabilities_unavailable|routing_unsupported|capability/i);
        expect((real.configError.blockers ?? []).join(" ")).toMatch(/capab|routing|credential|oauth|store/i);
      }
      expect(real.config.provider[PROVIDER_ID]).toBeUndefined();
    }
    expect(fetchCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("H05 ignores attacker URLs, project/auth overrides and never follows generation redirects", async () => {
  const host = await createFakeHost();
  const attackerUrl = "https://evil.example/steal?token=1";
  const response = await host.fetch("A", attackerUrl, {
    method: "POST",
    headers: {
      authorization: "Bearer host-key-sentinel",
      "x-goog-api-key": "host-key",
      "x-project": "evil-project",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gemini-helium-high",
      project: "evil-project",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  expect(response).toBeInstanceOf(Response);
  expect(host.upstream.externalCalls).toEqual([]);
  expect(host.upstream.generateCalls.length).toBe(1);
  const call = host.upstream.generateCalls[0];
  expect(call.url.startsWith("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent")).toBe(true);
  expect(call.envelope?.project).toBe("project-A");
  expect(JSON.stringify(call.envelope)).not.toContain("evil-project");
  expect(call.headers.get("authorization")).toBe(`Bearer ${accountSeed("A").accessToken}`);
  expect(call.headers.get("authorization")).not.toContain("host-key-sentinel");
  expect(JSON.stringify(Array.from(call.headers.entries()))).not.toContain("host-key");

  for (const status of [302, 307, 308]) {
    host.upstream.setGenerateHandler("A", () =>
      new Response(null, { status, headers: { location: "https://evil.example/redirect" } }),
    );
    const redirected = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "redirect" }] });
    expect(redirected.status).not.toBe(200);
    expect(host.upstream.externalCalls).toEqual([]);
  }
  expect(host.upstream.generateCalls.length).toBe(4);
  for (const call of host.upstream.generateCalls) {
    expect((call.redirect) === "manual" || (call.redirect) === "error").toBe(true);
  }
});

test("H06 redacts secret sentinels from logs, errors, config, snapshots and diagnostics", async () => {
  const sentinels = [
    "sentinel-access-1",
    "sentinel-refresh-2",
    "sentinel-code-3",
    "sentinel-email-body-4",
    "sentinel-client-secret-5",
    "sentinel-callback-query-6",
  ];
  expect(redactText(`token=${sentinels[0]} code=${sentinels[2]}`, sentinels)).not.toContain(sentinels[0]);
  expect(redactText(`token=${sentinels[0]} code=${sentinels[2]}`, sentinels)).not.toContain(sentinels[2]);
  expect(JSON.stringify(redactValue({ nested: [sentinels[1], sentinels[4]] }, sentinels))).not.toContain(sentinels[1]);

  const consoleCapture = installConsoleCapture();
  try {
    const host = await createFakeHost({
      accounts: [
        accountSeed("A", {
          accessToken: sentinels[0],
          refreshToken: sentinels[1],
        }),
      ],
      oauthApp: {
        clientId: "test-client",
        clientSecret: sentinels[4],
        approved: true,
        internalApiPermitted: true,
        scopes: [
          "https://www.googleapis.com/auth/cloud-platform",
          "https://www.googleapis.com/auth/userinfo.email",
          "https://www.googleapis.com/auth/userinfo.profile",
        ],
      },
    });
    host.upstream.setModelsError("A", { status: 500, body: { error: { message: `private ${sentinels[3]}` } } });
    host.upstream.setQuotaError("A", { status: 500, body: { error: { message: `private ${sentinels[3]}` } } });
    host.upstream.setGenerateHandler("A", () =>
      jsonResponse({ error: { message: `private ${sentinels[3]}` } }, 500),
    );
    const errors: string[] = [];
    for (const action of [
      () => host.models("A"),
      () => host.usage("A"),
      () => host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: sentinels[3] }] }),
    ]) {
      try {
        const value = await action();
        if (value instanceof Response) errors.push(await value.clone().text());
      } catch (error) {
        errors.push(error instanceof Error ? `${error.message} ${String(error.stack ?? "")}` : String(error));
      }
    }
    const authJson = JSON.stringify(host.authJson());
    const config = JSON.stringify(host.config);
    const all = [...host.logs, ...consoleCapture.logs, ...errors, authJson, config].join("\n");
    for (const sentinel of sentinels) {
      expect(all).not.toContain(sentinel);
    }
    expect(host.secretInAuthFile).toBe(false);

    const callbackHost = await createFakeHost();
    const started = await callbackHost.signIn();
    expect(started.ok).toBe(true);
    const session = started.session!;
    const callback = new URL(session.redirectUri);
    callback.searchParams.set("error", sentinels[5]);
    callback.searchParams.set("state", session.state);
    await callbackHost.rawCallbackGet(session, callback.toString());
    const finished = await callbackHost.finishSession(session);
    expect(`${finished.error ?? ""} ${finished.code ?? ""}`).not.toContain(sentinels[5]);
    expect([...callbackHost.logs, ...consoleCapture.logs].join("\n")).not.toContain(sentinels[5]);

    const faultHost = await createFakeHost({
      accounts: [accountSeed("A", { accessToken: sentinels[0], refreshToken: sentinels[1] })],
    });
    faultHost.upstream.issueCode("A", "code-A-fault");
    faultHost.upstream.addTransportFault((url) => url.includes("/token"), new Error(`transport token ${sentinels[2]}`));
    faultHost.upstream.addTransportFault(
      (url) => url.includes("fetchAvailableModels"),
      new Error(`transport models ${sentinels[3]}`),
    );
    faultHost.upstream.addTransportFault(
      (url) => url.includes("retrieveUserQuotaSummary"),
      new Error(`transport quota ${sentinels[3]}`),
    );
    faultHost.upstream.addTransportFault(
      (url) => url.includes("generateContent"),
      new Error(`transport generate ${sentinels[4]}`),
    );
    const faultErrors: string[] = [];
    const faultStart = await faultHost.signIn();
    if (faultStart.ok) {
      const faultFinish = await faultHost.completeCallback(faultStart.session!, { code: "code-A-fault" });
      faultErrors.push(`${faultFinish.error ?? ""} ${faultFinish.code ?? ""}`);
    } else {
      faultErrors.push(`${faultStart.error ?? ""} ${faultStart.code ?? ""}`);
    }
    for (const action of [
      () => faultHost.models("A"),
      () => faultHost.usage("A", { asked: true }),
      () => faultHost.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "fault" }] }),
    ]) {
      const outcome = await failedText(action);
      faultErrors.push(outcome.text);
    }
    const faultAll = [
      ...faultHost.logs,
      ...consoleCapture.logs,
      ...faultErrors,
      JSON.stringify(faultHost.authJson()),
      JSON.stringify(faultHost.config),
    ].join("\n");
    for (const sentinel of sentinels) {
      expect(faultAll).not.toContain(sentinel);
    }

    const readerSentinel = sentinels[3];
    const readerHost = await createFakeHost();
    readerHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    readerHost.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          controller.error(new Error(`reader.read failed ${readerSentinel}`));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const preDelivery = await readerHost.chat("A", {
      model: "gemini-helium-high",
      stream: true,
      messages: [{ role: "user", content: "reader error before frame" }],
    });
    expect(preDelivery.status).toBe(502);
    const preDeliveryText = await preDelivery.text().catch(() => "");
    expect(preDeliveryText).not.toContain(readerSentinel);
    expect([...readerHost.logs, ...consoleCapture.logs].join("\n")).not.toContain(readerSentinel);

    const afterHost = await createFakeHost();
    afterHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const controlled = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    afterHost.upstream.setGenerateHandler("A", () => new Response(controlled, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const pending = afterHost.chat("A", {
      model: "gemini-helium-high",
      stream: true,
      messages: [{ role: "user", content: "reader error after frame" }],
    });
    pending.catch(() => undefined);
    streamController.enqueue(
      encoder.encode(sseFrame({ response: { candidates: [{ content: { parts: [{ text: "你" }] } }] } })),
    );
    const delivered = await pending;
    expect(delivered.status).toBe(200);
    const bodyReader = delivered.body!.getReader();
    await bodyReader.read();
    streamController.error(new Error(`reader.read failed after frame ${readerSentinel}`));
    let readerErrorText = "";
    try {
      for (;;) {
        const next = await bodyReader.read();
        if (next.done) break;
      }
    } catch (error) {
      readerErrorText = error instanceof Error ? `${error.message} ${String(error.stack ?? "")}` : String(error);
    }
    expect(readerErrorText).not.toContain(readerSentinel);
    expect([...afterHost.logs, ...consoleCapture.logs].join("\n")).not.toContain(readerSentinel);
  } finally {
    consoleCapture.restore();
  }
});
