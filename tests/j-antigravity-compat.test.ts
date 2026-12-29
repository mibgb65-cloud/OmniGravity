import { test, expect } from "bun:test";
import { buildGenerateRequest, validateChatRequest } from "../src/inference/request";
import { SignatureStore } from "../src/inference/tools";
import { createFakeHost } from "./helpers/fake_host";
import { accountSeed, availableModelsRaw, jsonResponse } from "./helpers/fixtures";
import { T } from "./helpers/clock";

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "weather",
    description: "Get weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};

function build(request: Record<string, unknown>, upstreamModel: string, extra: Record<string, unknown> = {}) {
  return buildGenerateRequest({
    request: { model: upstreamModel, messages: [{ role: "user", content: "hi" }], ...request } as never,
    upstreamModel,
    project: "project-A",
    stream: false,
    now: T,
    ...extra,
  });
}

test("J01 strips Antigravity client fields and accepts user/parallel_tool_calls like OmniProxy", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")] });
  const request = {
    model: "gemini-helium-high",
    messages: [{ role: "user", content: "hi" }],
    service_tier: "auto",
    metadata: { trace: "x" },
    store: false,
    user: "user-1",
    parallel_tool_calls: true,
  };
  const allowed = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "antigravity" } });
  expect(allowed.status).toBe(200);
  expect(host.upstream.generateCalls.length).toBe(1);
  const envelopeText = JSON.stringify(host.upstream.generateCalls[0].envelope);
  expect(envelopeText).not.toContain("service_tier");
  expect(envelopeText).not.toContain("metadata");
  expect(envelopeText).not.toContain("parallel_tool_calls");

  const rejected = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "codex" } });
  expect(rejected.status).toBe(400);
  expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe("unsupported_parameter");

  const falseParallel = await host.chat(
    "A",
    { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }], parallel_tool_calls: false },
    { headers: { "x-magpie-caller-agent": "antigravity" } },
  );
  expect(falseParallel.status).toBe(400);
  expect(((await falseParallel.json()) as { error: { code: string } }).error.code).toBe("unsupported_content");
});

test("J02 applies model-family tool schema, tool_choice, maxOutputTokens and thinkingConfig", () => {
  const gemini = build(
    { tools: [WEATHER_TOOL], tool_choice: "auto", max_tokens: 100, messages: [{ role: "user", content: "weather" }] },
    "gemini-4-neon-high",
  );
  const geminiNative = gemini.envelope.request as Record<string, any>;
  expect(geminiNative.tools[0].functionDeclarations[0].parametersJsonSchema).toEqual(WEATHER_TOOL.function.parameters);
  expect(geminiNative.tools[0].functionDeclarations[0].parameters).toBeUndefined();
  expect(geminiNative.toolConfig.functionCallingConfig.mode).toBe("AUTO");
  expect(geminiNative.generationConfig.maxOutputTokens).toBeUndefined();
  expect(geminiNative.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "high" });

  const gemini25 = build({ messages: [{ role: "user", content: "hi" }] }, "gemini-2.5-pro-high");
  expect((gemini25.envelope.request as any).generationConfig.thinkingConfig).toEqual({
    includeThoughts: true,
    thinkingBudget: 24000,
  });
  const geminiNoEffort = build({ messages: [{ role: "user", content: "hi" }] }, "gemini-helium");
  expect((geminiNoEffort.envelope.request as any).generationConfig).toBeUndefined();

  const claude = build(
    { tools: [WEATHER_TOOL], tool_choice: "auto", max_tokens: 500, messages: [{ role: "user", content: "weather" }] },
    "claude-opus-5-5-high",
  );
  const claudeNative = claude.envelope.request as Record<string, any>;
  expect(claudeNative.tools[0].functionDeclarations[0].parameters).toEqual(WEATHER_TOOL.function.parameters);
  expect(claudeNative.tools[0].functionDeclarations[0].parametersJsonSchema).toBeUndefined();
  expect(claudeNative.toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
  expect(claudeNative.generationConfig.maxOutputTokens).toBe(500);
  expect(claudeNative.generationConfig.thinkingConfig).toBeUndefined();

  const claudeThinking = build(
    { messages: [{ role: "user", content: "think" }] },
    "claude-sonnet-5-5-thinking-high",
  );
  const thinkingConfig = (claudeThinking.envelope.request as any).generationConfig;
  expect(thinkingConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 24000 });
  expect(thinkingConfig.maxOutputTokens).toBe(24000 + 32000);

  const gptOss = build({ max_tokens: 200, messages: [{ role: "user", content: "hi" }] }, "gpt-oss-120b-high");
  expect((gptOss.envelope.request as any).generationConfig).toBeUndefined();

  // 与 OmniProxy 一致：未显式给 tool_choice 时不写 toolConfig。
  const implicit = build({ tools: [WEATHER_TOOL], messages: [{ role: "user", content: "weather" }] }, "gemini-4-neon-high");
  expect((implicit.envelope.request as any).toolConfig).toBeUndefined();
});

test("J03 repairs and merges history in compat mode with OmniProxy semantics", () => {
  const duplicate = build(
    {
      messages: [
        { role: "user", content: "weather" },
        { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }] },
        { role: "tool", tool_call_id: "call-1", content: "first" },
        { role: "tool", tool_call_id: "call-1", content: "second" },
      ],
    },
    "gemini-helium-high",
    { antigravityCompat: true },
  );
  const duplicateContents = (duplicate.envelope.request as any).contents as any[];
  const responses = duplicateContents.flatMap((content) => content.parts ?? []).filter((part) => part.functionResponse);
  expect(responses.length).toBe(1);
  expect(responses[0].functionResponse.response).toEqual({ result: "first" });

  const unanswered = build(
    {
      messages: [
        { role: "user", content: "weather" },
        { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }] },
      ],
    },
    "gemini-helium-high",
    { antigravityCompat: true },
  );
  const unansweredContents = (unanswered.envelope.request as any).contents as any[];
  const synthetic = unansweredContents.flatMap((content) => content.parts ?? []).find((part) => part.functionResponse);
  expect(synthetic?.functionResponse.id).toBe("call-1");
  expect(JSON.stringify(synthetic?.functionResponse.response)).toContain("unavailable");

  const edges = build(
    { messages: [{ role: "assistant", content: "previous answer" }] },
    "gemini-helium-high",
    { antigravityCompat: true },
  );
  const edgeContents = (edges.envelope.request as any).contents as any[];
  expect(edgeContents.map((content) => content.role)).toEqual(["user", "model", "user"]);
  expect(JSON.stringify(edgeContents[0])).toContain("Continuing from previous AI thoughts");
  expect(JSON.stringify(edgeContents[2])).toContain("Continue.");

  const merged = build(
    {
      messages: [
        { role: "user", content: "first" },
        { role: "user", content: "second" },
      ],
    },
    "gemini-helium-high",
    { antigravityCompat: true },
  );
  const mergedContents = (merged.envelope.request as any).contents as any[];
  expect(mergedContents.length).toBe(1);
  expect(mergedContents[0].parts.map((part: any) => part.text)).toEqual(["first", "second"]);
});

test("J04 fills skip signature and resolves sessionless signatures in compat mode", async () => {
  const toolMessages = (inline?: string) => [
    { role: "user", content: "weather" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "weather", arguments: '{"city":"Beijing"}' },
          ...(inline ? { extra_content: { google: { thought_signature: inline } } } : {}),
        },
      ],
    },
    { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
  ];
  const buildWith = (messages: unknown[], extra: Record<string, unknown> = {}) =>
    build({ messages }, "gemini-helium-high", { antigravityCompat: true, signatures: new SignatureStore(), ...extra });
  const callPart = (built: ReturnType<typeof build>) => {
    const contents = (built.envelope.request as any).contents as any[];
    return contents.flatMap((content) => content.parts ?? []).find((part) => part.functionCall);
  };

  expect(callPart(buildWith(toolMessages()))?.thoughtSignature).toBe("skip_thought_signature_validator");
  expect(callPart(buildWith(toolMessages("sig-inline")))?.thoughtSignature).toBe("sig-inline");

  const store = new SignatureStore([
    {
      accountKey: "A",
      model: "gemini-helium-high",
      id: "call-1",
      name: "weather",
      args: { city: "Beijing" },
      signature: "sig-cached",
      conversationKey: "antigravity",
      expiresAt: T + 3600_000,
    },
  ]);
  expect(callPart(buildWith(toolMessages(), { signatures: store, accountKey: "A" }))?.thoughtSignature).toBe("sig-cached");

  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let call = 0;
  host.upstream.setGenerateHandler("A", () => {
    call += 1;
    if (call === 1) {
      return jsonResponse({
        response: {
          candidates: [
            {
              content: { parts: [{ functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } }, thoughtSignature: "sig-host-compat" }] },
              finishReason: "STOP",
            },
          ],
        },
      });
    }
    return jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] } });
  });
  const first = await host.chat(
    "A",
    { model: "gemini-helium-high", tools: [WEATHER_TOOL], messages: [{ role: "user", content: "weather" }] },
    { sessionID: "" },
  );
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as any;
  expect(firstBody.choices[0].message.tool_calls[0].id).toBe("call-1");
  expect(firstBody.choices[0].message.tool_calls[0].extra_content?.google?.thought_signature).toBe("sig-host-compat");
  const second = await host.chat(
    "A",
    {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "weather" },
        { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }] },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    },
    { sessionID: "" },
  );
  expect(second.status).toBe(200);
  const secondCall = host.upstream.generateCalls[1].envelope as any;
  const modelTurn = (secondCall.request.contents as any[]).find((content) => content.role === "model");
  expect(modelTurn.parts.find((part: any) => part.functionCall)?.thoughtSignature).toBe("sig-host-compat");
});

test("J05 keeps validation parity for stop, top_p and conflicting token limits", () => {
  expect(() =>
    validateChatRequest({
      model: "gemini-helium-high",
      messages: [{ role: "user", content: "hi" }],
      stop: ["a", "b", "c", "d", "e"],
      top_p: 0,
      max_tokens: 10,
      max_completion_tokens: 10,
    } as never),
  ).not.toThrow();
  expect(() =>
    validateChatRequest({
      model: "gemini-helium-high",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 10,
      max_completion_tokens: 20,
    } as never),
  ).toThrow();
  expect(() =>
    validateChatRequest({
      model: "gemini-helium-high",
      messages: [{ role: "user", content: "hi" }],
      stop: ["a", "b", "c", "d", "e", "f"],
    } as never),
  ).toThrow();
});

test("J06 accepts the whole Antigravity family (desktop app and CLI aliases) under the caller allowlist", async () => {
  const saved = process.env.OMNIGRAVITY_ALLOWED_CALLERS;
  process.env.OMNIGRAVITY_ALLOWED_CALLERS = "antigravity";
  try {
    const host = await createFakeHost({ accounts: [accountSeed("A")] });
    const request = {
      model: "gemini-helium-high",
      messages: [{ role: "user", content: "hi" }],
      service_tier: "auto",
      metadata: { trace: "x" },
      store: false,
    };
    for (const caller of ["antigravity", "agy", "antigravity-cli", "antigravity-app", "antigravity-client",
      "antigravity-desktop", "agy-cli", "agy-desktop"]) {
      const response = await host.chat("A", request, { headers: { "x-magpie-caller-agent": caller } });
      expect(response.status).toBe(200);
      const envelopeText = JSON.stringify(host.upstream.generateCalls.at(-1)?.envelope);
      expect(envelopeText).not.toContain("service_tier");
      expect(envelopeText).not.toContain("metadata");
    }
    const blocked = await host.chat("A", request, { headers: { "x-magpie-caller-agent": "codex" } });
    expect(blocked.status).toBe(403);
  } finally {
    if (saved === undefined) delete process.env.OMNIGRAVITY_ALLOWED_CALLERS;
    else process.env.OMNIGRAVITY_ALLOWED_CALLERS = saved;
  }
});

test("J07 Magpie 无调用方探测：15 个 Gemini 档位保留原型号，不额外指定思考参数", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  const bases = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium"];
  const models = bases.flatMap(
    base => (base.endsWith("carbon") ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"])
      .map(level => `${base}-${level}`),
  );
  host.upstream.setModelsResponse("A", availableModelsRaw(models));
  const listing = await host.models("A");
  expect(Object.keys(listing)).toEqual(models.map(id => id.replace("gemini-helium-", "gemini-4-helium-")));
  for (const entry of Object.values(listing)) {
    expect(entry).toMatchObject({ contextWindow: 512_000, limit: { context: 512_000 } });
  }
  expect(host.upstream.generateCalls).toHaveLength(0);
  for (const upstream of models) {
    const model = upstream.replace("gemini-helium-", "gemini-4-helium-");
    const response = await host.chat("A", {
      model, messages: [{ role: "user", content: "hi" }], max_tokens: 16,
    }, { sessionID: "", headers: { "x-magpie-fallback": "1" } });
    expect(response.status).toBe(200);
    const sent = host.upstream.generateCalls.at(-1)!;
    expect(sent.envelope?.model).toBe(upstream);
    expect(sent.request?.generationConfig).toBeUndefined();
  }
  expect(host.upstream.generateCalls).toHaveLength(15);
});

test("Antigravity 切档后按完整型号路由，不被残留的 medium 覆盖", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  const ids = ["carbon", "neon", "hydrogen", "helium"].flatMap(family =>
    (family === "carbon" ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"])
      .map(level => `${family === "helium" ? "gemini" : "gemini-4"}-${family}-${level}`));
  const displayNames = Object.fromEntries(ids.map(id => {
    const [family, level] = id.split("-").slice(-2);
    return [id, `Gemini ${family} (${level.toUpperCase()})`];
  }));
  host.upstream.setModelsResponse("A", availableModelsRaw(ids, { displayNames }));
  const models = await host.models("A");
  for (const upstream of ids) {
    const [family, level] = upstream.split("-").slice(-2);
    const model = `gemini-4-${family}-${level}`;
    expect(models[model]).toMatchObject({ id: model, name: `Gemini ${family}` });
    const response = await host.chat("A", {
      model, reasoning_effort: "medium", messages: [{ role: "user", content: "hi" }],
    }, { headers: { "x-magpie-caller-agent": "agy" } });
    expect(response.status).toBe(200);
    const sent = host.upstream.generateCalls.at(-1)!;
    expect(sent.envelope?.model).toBe(upstream);
    expect(sent.request?.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: level } });
  }
});

test("J08 导入模式不依赖调用方标记，Helium 按 Gemini 4 档位处理而不发预算", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-medium"]));
  for (const caller of ["", "agy", "antigravity-desktop", "other"]) {
    const response = await host.chat("A", {
      model: "gemini-helium-medium", messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "low", service_tier: "auto", metadata: { trace: "mock-trace" }, store: false,
      stream: true, stream_options: { include_usage: true },
    }, { sessionID: "", headers: caller ? { "x-magpie-caller-agent": caller } : {} });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("[DONE]");
    const sent = host.upstream.generateCalls.at(-1)!;
    expect(sent.request?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "medium" },
    });
    expect(JSON.stringify(sent.envelope)).not.toContain("mock-trace");
  }
  const tools = build({ tools: [WEATHER_TOOL] }, "gemini-helium-xhigh", { antigravityCompat: true });
  expect((tools.envelope.request as any).generationConfig.thinkingConfig.thinkingLevel).toBe("xhigh");
});

test("J09 上游 400 仅返回安全的字段分类，不重试、不回显原文", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  const request = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };
  for (const [message, hint] of [
    ["Thinking budget is not supported for this model.", "thinkingConfig"],
    ["Invalid value at 'request.generation_config.thinking_config.thinking_level'", "thinkingConfig"],
    ["Invalid value at 'request.contents[0].parts'", "contents"],
    ["Request is not valid for this model.", "invalid request"],
    ["Request contains an invalid argument.", "invalid request"],
    ["Invalid value at 'request.location'.", "invalid request"],
  ]) {
    host.upstream.setGenerateHandler("A", () => jsonResponse({
      error: { status: "INVALID_ARGUMENT", message: `${message} private-sentinel` },
    }, 400));
    const before = host.upstream.generateCalls.length;
    const response = await host.chat("A", request);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain(hint);
    expect(text).not.toContain("private-sentinel");
    expect(host.upstream.generateCalls).toHaveLength(before + 1);
  }
  host.upstream.setGenerateHandler("A", () => jsonResponse({
    error: { status: "INVALID_ARGUMENT", details: [{ fieldViolations: [
      { field: "request.generationConfig.thinkingConfig", description: "private-sentinel" },
    ] }] },
  }, 400));
  const detailed = await host.chat("A", request);
  expect(detailed.status).toBe(400);
  const details = await detailed.text();
  expect(details).toContain("thinkingConfig");
  expect(details).not.toContain("private-sentinel");
});

test("J10 Google 地区限制在普通和流式请求中均明确提示，不重试、不泄露原文", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  const model = "gemini-4-neon-high";
  host.upstream.setModelsResponse("A", availableModelsRaw([model]));
  for (const stream of [false, true]) {
    // 流式端点在开始推流前也可能返回标为 text/event-stream 的 JSON 错误。
    host.upstream.setGenerateHandler("A", () => jsonResponse({
      error: {
        code: 400, status: "FAILED_PRECONDITION", message: "User location is not supported for the API use.",
        details: [{ description: "private-sentinel" }],
      },
    }, 400, { "content-type": stream ? "text/event-stream" : "application/json" }));
    const response = await host.chat("A", { model, stream, messages: [{ role: "user", content: "hi" }] });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain("当前地区不支持");
    expect(text).not.toContain("private-sentinel");
    expect(text).not.toContain("invalid request");
  }
  expect(host.upstream.generateCalls).toHaveLength(2);
});

async function relayHost(port?: string) {
  const saved = process.env.OMNIGRAVITY_GEMINI_RELAY_PORT;
  try {
    if (port === undefined) delete process.env.OMNIGRAVITY_GEMINI_RELAY_PORT;
    else process.env.OMNIGRAVITY_GEMINI_RELAY_PORT = port;
    return await createFakeHost({ accounts: [accountSeed("A")], runtime: { antigravityCompat: true } });
  } finally {
    if (saved === undefined) delete process.env.OMNIGRAVITY_GEMINI_RELAY_PORT;
    else process.env.OMNIGRAVITY_GEMINI_RELAY_PORT = saved;
  }
}

test("J11 网页开关只改变 Gemini 推理出口，复用 loader 也读取最新选项", async () => {
  const host = await relayHost("8080");
  const gemini = "gemini-4-neon-high";
  const claude = "claude-opus-5-5-high";
  host.upstream.setModelsResponse("A", availableModelsRaw([gemini, claude]));
  const paths: string[] = [];
  host.upstream.addTransportFault((url, init) => {
    if (init && "proxy" in init) {
      expect(init.proxy).toBe("http://127.0.0.1:8080");
      paths.push(new URL(url).pathname);
    }
    return false;
  }, new Error("unexpected transport"));
  const loader = await host.loader("A");
  const chat = (model: string, stream = false, caller = "") => host.runInAccount("A", async () => {
    const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: caller ? { "x-magpie-caller-agent": caller } : undefined,
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
    });
    await response.text();
    expect(response.status).toBe(200);
  });
  await chat(gemini);
  expect(paths).toEqual([]);
  host.providerOptions.geminiRelay = true;
  await host.models("A", { refresh: true });
  await host.usage("A");
  await chat(claude, false, "antigravity-desktop");
  await chat(gemini);
  await chat("gemini-4-neon", true);
  expect(host.upstream.generateCalls.at(-1)?.model).toBe(gemini);
  host.providerOptions.geminiRelay = false;
  await chat(gemini);
  expect(paths).toEqual(["/v1internal:generateContent", "/v1internal:streamGenerateContent"]);
});

test("J12 专用转发断开不回退直连，也不泄露网络错误", async () => {
  const host = await relayHost("65535");
  host.providerOptions.geminiRelay = true;
  const model = "gemini-4-neon-high";
  host.upstream.setModelsResponse("A", availableModelsRaw([model]));
  let attempts = 0;
  host.upstream.addTransportFault((url, init) => {
    if (!url.endsWith(":generateContent")) return false;
    attempts++;
    return !!init && "proxy" in init;
  }, new Error("private-sentinel"));
  const response = await host.chat("A", { model, messages: [{ role: "user", content: "hi" }] });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private-sentinel");
  expect(attempts).toBe(1);
});

test("J13 转发端口缺失或不合法只拒绝已开启分流的 Gemini，错误不回显配置", async () => {
  const gemini = "gemini-4-neon-high", claude = "claude-opus-5-5-high";
  const messages = [{ role: "user", content: "hi" }];
  for (const port of [undefined, "", "0", "080", "65536", "-1", "1e3", "80\n", "80@private-sentinel"]) {
    const host = await relayHost(port);
    host.upstream.setModelsResponse("A", availableModelsRaw([gemini, claude]));
    host.providerOptions.geminiRelay = true;
    const response = await host.chat("A", { model: gemini, messages });
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain("relay_unavailable");
    expect(text).not.toContain("private-sentinel");
    expect(host.upstream.generateCalls).toHaveLength(0);
    expect((await host.chat("A", { model: claude, messages }, {
      headers: { "x-magpie-caller-agent": "antigravity-desktop" },
    })).status).toBe(200);
    host.providerOptions.geminiRelay = false;
    expect((await host.chat("A", { model: gemini, messages })).status).toBe(200);
  }
});

test("Claude 各档位在刷新及缓存目录均声明 512K，不覆盖其他模型族", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")] });
  const ids = ["claude-opus-5-5", "claude-sonnet-5-5"].flatMap(base =>
    ["low", "medium", "high"].map(level => `${base}-${level}`));
  const other = "gpt-oss-120b-high";
  host.upstream.setModelsResponse("A", availableModelsRaw([...ids, other]));
  for (const refresh of [true, false]) {
    const listing = await host.models("A", { refresh });
    for (const id of ids) {
      expect(listing[id]).toMatchObject({ contextWindow: 512_000, limit: { context: 512_000 } });
    }
    expect(listing[other].contextWindow).toBeUndefined();
    expect(listing[other].limit).toBeUndefined();
  }
  expect(host.upstream.modelsCalls).toHaveLength(1);
  expect(host.upstream.generateCalls).toHaveLength(0);
});

test("J14 Claude 型号只允许 Antigravity Desktop/CLI，其他 agent 被拒绝而 Gemini 不受影响", async () => {
  const host = await createFakeHost({ accounts: [accountSeed("A")] });
  const claude = "claude-opus-5-5-high";
  const gemini = "gemini-4-neon-high";
  host.upstream.setModelsResponse("A", availableModelsRaw([claude, gemini]));
  const messages = [{ role: "user", content: "hi" }];

  for (const caller of ["antigravity-desktop", "agy-cli"]) {
    expect((await host.chat("A", { model: claude, messages }, {
      headers: { "x-magpie-caller-agent": caller },
    })).status).toBe(200);
  }
  const blocked = await host.chat("A", { model: claude, messages }, {
    headers: { "x-magpie-caller-agent": "codex" },
  });
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { code: "claude_caller_not_allowed" } });

  expect((await host.chat("A", { model: gemini, messages }, {
    headers: { "x-magpie-caller-agent": "codex" },
  })).status).toBe(200);
  expect(host.upstream.generateCalls).toHaveLength(3);
});
