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
    for (const caller of ["antigravity", "agy", "antigravity-cli", "antigravity-app", "antigravity-client"]) {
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
