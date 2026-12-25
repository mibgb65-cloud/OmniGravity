import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGenerateRequest, validateChatRequest } from "../src/inference/request";
import {
  chatUsage,
  createResponseAssembler,
  parseGenerateResponse,
} from "../src/inference/response";
import { transformUpstreamJsonToChat, transformUpstreamToChatSse } from "../src/inference/stream";
import { SignatureStore } from "../src/inference/tools";
import { isPluginError } from "../src/errors";
import type { PluginError } from "../src/errors";
import { createFakeHost } from "./helpers/fake_host";
import { jsonResponse, sseFrame, sseResponse, textResponse, availableModelsRaw } from "./helpers/fixtures";
import { deferred, waitUntil, withTimeout } from "./helpers/async";
import { installConsoleCapture } from "./helpers/env";
import { T } from "./helpers/clock";

function expectPluginFailure(fn: () => unknown, status?: number, codePattern?: RegExp): PluginError {
  try {
    fn();
  } catch (error) {
    if (isPluginError(error)) {
      if (status !== undefined) expect(error.status).toBe(status);
      if (codePattern) expect(error.code).toMatch(codePattern);
      return error;
    }
    throw error;
  }
  throw new Error("expected plugin failure");
}

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "weather",
    description: "Get weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
      additionalProperties: false,
    },
  },
};

test("P01 builds one generateContent envelope preserving project, real model, system instructions and ordered history without credit fields or prompt rewriting", async () => {
  const built = buildGenerateRequest({
    request: {
      model: "gemini-helium-high",
      messages: [
        { role: "system", content: "System rule sentinel" },
        { role: "developer", content: "Developer rule" },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
        { role: "user", content: "Next" },
      ],
    },
    upstreamModel: "gemini-helium-high",
    project: "project-A",
    stream: false,
  });
  expect(built.endpoint).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
  expect(built.envelope.project).toBe("project-A");
  expect(built.envelope.model).toBe("gemini-helium-high");
  const native = built.envelope.request as Record<string, any>;
  const systemParts = native.systemInstruction?.parts ?? [];
  const systemText = systemParts.map((part: any) => part.text).join("\n");
  expect(systemText).toContain("System rule sentinel");
  expect(systemText).toContain("Developer rule");
  expect(systemText).not.toMatch(/[​‌‍﻿]/);
  expect((native.contents ?? []).map((content: any) => content.role)).toEqual(["user", "model", "user"]);
  expect(JSON.stringify(native)).toContain("Hello");
  expect(JSON.stringify(built.envelope)).not.toMatch(/paid|creditType|credits/i);

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const response = await host.chat("A", {
    model: "gemini-helium-high",
    messages: [
      { role: "system", content: "System rule sentinel" },
      { role: "user", content: "Hello" },
    ],
  });
  expect(response.status).toBe(200);
  expect(host.upstream.generateCalls.length).toBe(1);
  const call = host.upstream.generateCalls[0];
  expect(call.url.startsWith("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent")).toBe(true);
  expect(call.envelope?.project).toBe("project-A");
  expect(call.envelope?.model).toBe("gemini-helium-high");
});

test("P02 parses wrapped or direct candidates, exposes only answer text and maps STOP to stop", () => {
  const wrapped = parseGenerateResponse(
    {
      response: {
        candidates: [
          {
            content: {
              parts: [
                { text: "private thinking", thought: true },
                { text: "好" },
              ],
            },
            finishReason: "STOP",
          },
        ],
        responseId: "resp-wrapped",
      },
    },
    { model: "gemini-helium-high", now: T },
  );
  expect(wrapped.object).toBe("chat.completion");
  expect(wrapped.model).toBe("gemini-helium-high");
  expect(wrapped.choices.length).toBe(1);
  expect(wrapped.choices[0].message.content).toBe("好");
  expect(wrapped.choices[0].message.content).not.toContain("private thinking");
  expect(wrapped.choices[0].finish_reason).toBe("stop");

  const direct = parseGenerateResponse(
    {
      candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }],
      responseId: "resp-direct",
    },
    { model: "gemini-helium-high", now: T },
  );
  expect(direct.choices[0].message.content).toBe("好");
  expect(direct.choices[0].finish_reason).toBe("stop");
  expect(direct.id.length).toBeGreaterThan(0);
});

test("P03 reports usage with thinking in completion tokens, preserves explicit zero cache and rejects negative or huge counts", () => {
  const usage = chatUsage(10, 3, 2, 15, 4) as Record<string, any>;
  expect(usage.prompt_tokens).toBe(10);
  expect(usage.completion_tokens).toBe(5);
  expect(usage.total_tokens).toBe(15);
  expect(usage.prompt_tokens_details?.cached_tokens).toBe(4);

  const zero = chatUsage(10, 3, 2, 15, 0) as Record<string, any>;
  expect(zero.prompt_tokens_details?.cached_tokens).toBe(0);
  const missing = chatUsage(10, 3, 2, 15, undefined) as Record<string, any>;
  expect(missing.prompt_tokens_details).toBeUndefined();
  const tooBig = chatUsage(10, 3, 2, 15, 11) as Record<string, any>;
  expect(tooBig.prompt_tokens_details).toBeUndefined();
  for (const args of [
    [-1, 3, 2, 15, 0],
    [10, -3, 2, 15, 0],
    [10, 3, -2, 15, 0],
    [10, 3, 2, -15, 0],
    [10, 3, 2, 15, -1],
    [1e13, 3, 2, 15, 0],
  ] as const) {
    expectPluginFailure(() => chatUsage(args[0], args[1], args[2], args[3], args[4]), 502, /invalid_upstream_response|invalid_response/);
  }

  const parsed = parseGenerateResponse(
    {
      response: {
        candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 2,
          totalTokenCount: 15,
          cachedContentTokenCount: 4,
        },
      },
    },
    { model: "gemini-helium-high", now: T },
  );
  const parsedUsage = parsed.usage as Record<string, any>;
  expect(parsedUsage.prompt_tokens).toBe(10);
  expect(parsedUsage.completion_tokens).toBe(5);
  expect(parsedUsage.total_tokens).toBe(15);
  expect(parsedUsage.prompt_tokens_details?.cached_tokens).toBe(4);
});

test("P04 maps MAX_TOKENS to length and safety finish reasons to content_filter without switching or retrying", async () => {
  const maxTokens = parseGenerateResponse(
    { response: { candidates: [{ content: { parts: [{ text: "cut" }] }, finishReason: "MAX_TOKENS" }] } },
    { model: "gemini-helium-high", now: T },
  );
  expect(maxTokens.choices[0].finish_reason).toBe("length");
  for (const reason of ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"]) {
    const filtered = parseGenerateResponse(
      { response: { candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: reason }] } },
      { model: "gemini-helium-high", now: T },
    );
    expect(filtered.choices[0].finish_reason).toBe("content_filter");
  }
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  host.upstream.setGenerateHandler("A", () =>
    jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "blocked" }] }, finishReason: "SAFETY" }] } }),
  );
  const response = await host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] });
  expect(response.status).toBe(200);
  const body = (await response.json()) as any;
  expect(body.choices[0].finish_reason).toBe("content_filter");
  expect(host.upstream.generateCalls.length).toBe(1);
  expect(host.upstream.generateCalls[0].accountId).toBe("A");
});

test("P05 streams incremental SSE across byte-split UTF-8 with one id, one terminal, one DONE and non-duplicated usage", async () => {
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
  const upstreamStream = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamController = controller;
    },
  });
  host.upstream.setGenerateHandler("A", () => new Response(upstreamStream, { status: 200, headers: { "content-type": "text/event-stream" } }));
  const response = await host.chat("A", {
    model: "gemini-helium-high",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
  const reader = response.body!.getReader();
  let downstream = "";
  const readUntil = async (needle: string): Promise<void> => {
    const deadline = Date.now() + 1500;
    while (!downstream.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}; got ${downstream}`);
      const { value, done } = await reader.read();
      if (done) break;
      downstream += decoder.decode(value, { stream: true });
    }
  };
  try {
    const frame1 = `: keepalive\n\n${sseFrame({
      response: {
        candidates: [{ content: { parts: [{ text: "你" }] } }],
        responseId: "resp-stream",
      },
    })}`;
    const bytes1 = encoder.encode(frame1);
    const niBytes = encoder.encode("你");
    const niIndex = indexOfBytes(bytes1, niBytes);
    const split = niIndex >= 0 ? niIndex + 1 : Math.floor(bytes1.length / 2);
    const firstRead = readUntil("你");
    upstreamController.enqueue(bytes1.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 10));
    upstreamController.enqueue(bytes1.slice(split));
    await withTimeout(firstRead, 1500, "first SSE segment");
    expect(downstream).toContain("你");
    expect(downstream).not.toContain("好");

    const frame2 = sseFrame({
      response: {
        candidates: [
          {
            content: { parts: [{ text: "好" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 2,
          totalTokenCount: 15,
          cachedContentTokenCount: 4,
        },
        responseId: "resp-stream",
      },
    });
    upstreamController.enqueue(encoder.encode(frame2));
    upstreamController.close();
    await readUntil("[DONE]");
    let finished = false;
    while (!finished) {
      const next = await reader.read();
      if (next.value) downstream += decoder.decode(next.value, { stream: true });
      finished = next.done;
    }
    const dataLines = downstream
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    expect(dataLines.filter((line) => line === "[DONE]").length).toBe(1);
    const chunks = dataLines.filter((line) => line !== "[DONE]").map((line) => JSON.parse(line));
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
    let content = "";
    let finishCount = 0;
    let usage: Record<string, any> | undefined;
    for (const chunk of chunks) {
      const choice = chunk.choices?.[0];
      if (choice?.delta?.content) content += choice.delta.content;
      if (choice?.finish_reason) {
        finishCount += 1;
        expect(choice.finish_reason).toBe("stop");
      }
      if (chunk.usage) usage = chunk.usage;
    }
    expect(content).toBe("你好");
    expect(finishCount).toBe(1);
    expect(usage?.prompt_tokens).toBe(10);
    expect(usage?.completion_tokens).toBe(5);
    expect(usage?.total_tokens).toBe(15);
    expect(usage?.prompt_tokens_details?.cached_tokens).toBe(4);
    expect(host.upstream.generateCalls.at(-1)?.url).toContain("streamGenerateContent?alt=sse");
  } finally {
    await reader.cancel().catch(() => undefined);
    try {
      upstreamController.close();
    } catch {
      // stream may already be closed
    }
  }
});

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

test("P06 rejects invalid upstream JSON before delivery with 502 and ends broken streams without a success terminal or replay", async () => {
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const request = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };
  const badResponses: Array<[string, () => Response]> = [
    ["wrong-media", () => textResponse("hi", 200, { "content-type": "text/plain" })],
    ["bad-json", () => textResponse("{bad", 200, { "content-type": "application/json" })],
    [
      "embedded-error",
      () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "STOP" }] }, error: { code: 500, message: "boom" } }),
    ],
    [
      "multi-candidates",
      () =>
        jsonResponse({
          response: {
            candidates: [
              { content: { parts: [{ text: "a" }] }, finishReason: "STOP" },
              { content: { parts: [{ text: "b" }] }, finishReason: "STOP" },
            ],
          },
        }),
    ],
    ["unknown-finish", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "WHAT" }] } })],
    ["missing-finish", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "x" }] } }] } })],
    [
      "unsupported-output",
      () =>
        jsonResponse({
          response: {
            candidates: [
              {
                content: { parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }] },
                finishReason: "STOP",
              },
            ],
          },
        }),
    ],
  ];
  for (const [name, handler] of badResponses) {
    host.upstream.setGenerateHandler("A", handler);
    const response = await host.chat("A", request);
    expect(response.status).toBe(502);
    expect(name.length).toBeGreaterThan(0);
  }

  host.upstream.setGenerateHandler("A", () => sseResponse("data: [DONE]\n\n"));
  const doneOnly = await host.chat("A", { ...request, stream: true });
  if (doneOnly.status !== 502) {
    const body = await doneOnly.text().catch(() => "");
    expect(body).not.toContain("finish_reason");
    expect(body).not.toContain("[DONE]");
  }

  const generateBefore = host.upstream.generateCalls.length;
  host.upstream.setGenerateHandler("A", () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseFrame({ response: { candidates: [{ content: { parts: [{ text: "你" }] } }] } })));
        controller.error(new Error("connection reset"));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const broken = await host.chat("A", { ...request, stream: true });
  expect(broken.status).toBe(200);
  let brokenText = "";
  try {
    brokenText = await broken.text();
  } catch {
    // stream error is expected after delivery
  }
  expect(brokenText).not.toContain("finish_reason");
  expect(brokenText).not.toContain("[DONE]");
  expect(host.upstream.generateCalls.length).toBe(generateBefore + 1);
});

test("P07 bounds oversized JSON, SSE lines, cumulative text and tool-call counts without reporting success", async () => {
  const hugeJson = JSON.stringify({
    response: { candidates: [{ content: { parts: [{ text: "x".repeat(8 * 1024 * 1024 + 100) }] }, finishReason: "STOP" }] },
  });
  let jsonStatus = 0;
  try {
    const output = await transformUpstreamJsonToChat(
      new Response(hugeJson, { status: 200, headers: { "content-type": "application/json" } }),
      { model: "gemini-helium-high", now: () => T },
    );
    jsonStatus = output.status;
  } catch (error) {
    if (!isPluginError(error)) throw error;
    jsonStatus = error.status;
  }
  expect(jsonStatus).toBe(502);

  const hugeLine = sseFrame({
    response: { candidates: [{ content: { parts: [{ text: "y".repeat(2 * 1024 * 1024 + 100) }] }, finishReason: "STOP" }] },
  });
  const sseOutput = transformUpstreamToChatSse(sseResponse(hugeLine), { model: "gemini-helium-high", now: () => T });
  let sseText = "";
  let sseErrored = false;
  try {
    sseText = await sseOutput.text();
  } catch (error) {
    if (!isPluginError(error) && !(error instanceof Error)) throw error;
    sseErrored = true;
  }
  expect(sseErrored || (!sseText.includes("finish_reason") && !sseText.includes("[DONE]"))).toBe(true);

  const assembler = createResponseAssembler({ model: "gemini-helium-high", now: () => T });
  expectPluginFailure(() => {
    for (let index = 0; index < 17; index += 1) {
      assembler.accept({ response: { candidates: [{ content: { parts: [{ text: "z".repeat(1024 * 1024) }] } }] } });
    }
  }, 502, /invalid_upstream_response|invalid_response/);

  const callsAssembler = createResponseAssembler({ model: "gemini-helium-high", now: () => T });
  const manyCalls = Array.from({ length: 129 }, (_, index) => ({
    functionCall: { id: `call-${index}`, name: "weather", args: { city: `C${index}` } },
  }));
  expectPluginFailure(() => {
    callsAssembler.accept({ response: { candidates: [{ content: { parts: manyCalls }, finishReason: "STOP" }] } });
  }, 502, /invalid_upstream_response|invalid_response/);
});

test("P08 applies backpressure, cancels upstream on disconnect, times out distinguishably and recovers for the next request", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const total = 8;
  let pulls = 0;
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= total) {
          controller.close();
          return;
        }
        const index = pulls;
        pulls += 1;
        controller.enqueue(
          encoder.encode(
            sseFrame({
              response: {
                candidates: [
                  {
                    content: { parts: [{ text: `t${index}` }] },
                    ...(index === total - 1 ? { finishReason: "STOP" } : {}),
                  },
                ],
              },
            }),
          ),
        );
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const output = transformUpstreamToChatSse(upstream, { model: "gemini-helium-high", now: () => T });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pulls).toBeLessThan(total);
  const reader = output.body!.getReader();
  let text = "";
  let done = false;
  while (!done) {
    const next = await reader.read();
    if (next.value) text += decoder.decode(next.value, { stream: true });
    done = next.done;
  }
  expect(text).toContain("t0");
  expect(text).toContain("t7");
  expect(pulls).toBe(total);

  let cancelled = false;
  let pullCount = 0;
  const upstream2 = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(encoder.encode(sseFrame({ response: { candidates: [{ content: { parts: [{ text: `x${pullCount}` }] } }] } })));
        if (pullCount > 100) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const output2 = transformUpstreamToChatSse(upstream2, { model: "gemini-helium-high", now: () => T });
  const reader2 = output2.body!.getReader();
  await reader2.read();
  await reader2.cancel();
  await waitUntil(() => cancelled, 1000, "upstream cancellation");

  let cancelled3 = false;
  const upstream3 = new Response(
    new ReadableStream<Uint8Array>({
      pull() {
        // intentionally never enqueue or close
      },
      cancel() {
        cancelled3 = true;
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const output3 = transformUpstreamToChatSse(upstream3, { model: "gemini-helium-high", now: () => T, timeoutMs: 30 });
  const reader3 = output3.body!.getReader();
  let ended = "";
  try {
    const next = await withTimeout(reader3.read(), 1000, "stream timeout termination");
    if (next.done) ended = "done";
    else ended = "data";
  } catch (error) {
    ended = error instanceof Error ? error.message : String(error);
  }
  expect(ended).toMatch(/timeout|timed out/i);
  await waitUntil(() => cancelled3, 1000, "upstream cancellation on timeout");

  const recovered = transformUpstreamToChatSse(
    sseResponse(
      sseFrame({
        response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
      }),
    ),
    { model: "gemini-helium-high", now: () => T, timeoutMs: 500 },
  );
  const recoveredText = await recovered.text();
  expect(recoveredText).toContain("ok");
  expect(recoveredText).toContain("finish_reason");
  expect(recoveredText).toContain("[DONE]");
});

test("P09 maps tool_choice modes, preserves tool schema constraints and rejects undeclared or malformed tool inputs with 400", () => {
  const base = {
    model: "gemini-helium-high",
    messages: [{ role: "user", content: "weather in Beijing?" }],
    tools: [WEATHER_TOOL],
  };
  const auto = buildGenerateRequest({
    request: { ...base, tool_choice: "auto" },
    upstreamModel: "gemini-helium-high",
    project: "project-A",
    stream: false,
  });
  const autoNative = auto.envelope.request as Record<string, any>;
  expect(autoNative.toolConfig.functionCallingConfig.mode).toBe("AUTO");
  const declaration = autoNative.tools[0].functionDeclarations[0];
  expect(declaration.name).toBe("weather");
  expect(declaration.description).toBe("Get weather for a city");
  const schema = declaration.parametersJsonSchema ?? declaration.parameters;
  expect(schema).toEqual(WEATHER_TOOL.function.parameters);

  for (const [choice, expected] of [
    ["none", "NONE"],
    ["required", "ANY"],
  ] as const) {
    const built = buildGenerateRequest({
      request: { ...base, tool_choice: choice },
      upstreamModel: "gemini-helium-high",
      project: "project-A",
      stream: false,
    });
    expect((built.envelope.request as any).toolConfig.functionCallingConfig.mode).toBe(expected);
  }
  const named = buildGenerateRequest({
    request: { ...base, tool_choice: { type: "function", function: { name: "weather" } } },
    upstreamModel: "gemini-helium-high",
    project: "project-A",
    stream: false,
  });
  const namedConfig = (named.envelope.request as any).toolConfig.functionCallingConfig;
  expect(namedConfig.mode).toBe("ANY");
  expect(namedConfig.allowedFunctionNames).toEqual(["weather"]);

  expectPluginFailure(
    () =>
      buildGenerateRequest({
        request: { ...base, tool_choice: { type: "function", function: { name: "unknown" } } },
        upstreamModel: "gemini-helium-high",
        project: "project-A",
        stream: false,
      }),
    400,
    /invalid_request|invalid_tool|unsupported/,
  );
  for (const parameters of ["not-an-object", { type: "array", items: { type: "string" } }]) {
    expectPluginFailure(
      () =>
        buildGenerateRequest({
          request: {
            ...base,
            tools: [{ ...WEATHER_TOOL, function: { ...WEATHER_TOOL.function, parameters } }],
            tool_choice: "auto",
          },
          upstreamModel: "gemini-helium-high",
          project: "project-A",
          stream: false,
        }),
      400,
      /invalid_request|invalid_tool|unsupported/,
    );
  }
});

test("P10 delivers two function calls once in order with assigned IDs, parseable arguments and tool_calls finish in JSON and SSE", async () => {
  const raw = {
    response: {
      candidates: [
        {
          content: {
            parts: [
              { functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } }, thoughtSignature: "sig-1" },
              { functionCall: { name: "time", args: { tz: "UTC" } } },
              { thoughtSignature: "sig-tail" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    },
  };
  const parsed = parseGenerateResponse(raw, { model: "gemini-helium-high", now: T });
  expect(parsed.choices[0].finish_reason).toBe("tool_calls");
  const calls = parsed.choices[0].message.tool_calls as any[];
  expect(calls.length).toBe(2);
  expect(calls[0].id).toBe("call-1");
  expect(calls[0].function.name).toBe("weather");
  expect(JSON.parse(calls[0].function.arguments)).toEqual({ city: "Beijing" });
  expect(calls[1].id.length).toBeGreaterThan(0);
  expect(calls[1].id).not.toBe("call-1");
  expect(calls[1].function.name).toBe("time");
  expect(JSON.parse(calls[1].function.arguments)).toEqual({ tz: "UTC" });

  const sse = sseResponse(
    sseFrame({
      response: {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } }, thoughtSignature: "sig-1" },
                { functionCall: { name: "time", args: { tz: "UTC" } } },
                { thoughtSignature: "sig-tail" },
              ],
            },
            finishReason: "STOP",
          },
        ],
      },
    }),
  );
  const output = transformUpstreamToChatSse(sse, { model: "gemini-helium-high", now: () => T });
  const text = await output.text();
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line !== "[DONE]")
    .map((line) => JSON.parse(line));
  const streamedCalls: any[] = [];
  let finish: string | undefined;
  for (const chunk of dataLines) {
    const choice = chunk.choices?.[0];
    if (Array.isArray(choice?.delta?.tool_calls)) streamedCalls.push(...choice.delta.tool_calls);
    if (choice?.finish_reason) finish = choice.finish_reason;
  }
  expect(streamedCalls.length).toBe(2);
  expect(streamedCalls[0].id).toBe("call-1");
  expect(streamedCalls[1].id.length).toBeGreaterThan(0);
  expect(streamedCalls[1].id).not.toBe("call-1");
  expect(streamedCalls.map((call) => call.function.name)).toEqual(["weather", "time"]);
  for (const call of streamedCalls) expect(typeof JSON.parse(call.function.arguments)).toBe("object");
  expect(finish).toBe("tool_calls");
  expect(text.split("[DONE]").length - 1).toBe(1);
});

test("P11 sends functionResponse and restores the real signature for the same identity, model and conversation without logging it", async () => {
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const signatureSentinel = "sig-real-1-sentinel";
  let callIndex = 0;
  host.upstream.setGenerateHandler("A", () => {
    callIndex += 1;
    if (callIndex === 1) {
      return jsonResponse({
        response: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } },
                    thoughtSignature: signatureSentinel,
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      });
    }
    return jsonResponse({
      response: { candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] },
    });
  });
  const capture = installConsoleCapture();
  try {
    const first = await host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [{ role: "user", content: "weather in Beijing?" }],
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as any;
    expect(firstBody.choices[0].finish_reason).toBe("tool_calls");
    const call = firstBody.choices[0].message.tool_calls[0];
    expect(call.id).toBe("call-1");
    expect(call.extra_content?.google?.thought_signature).toBe(signatureSentinel);

    const second = await host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "weather in Beijing?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "weather", arguments: '{"city":"Beijing"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    });
    expect(second.status).toBe(200);
    expect(host.upstream.generateCalls.length).toBe(2);
    const secondEnvelope = host.upstream.generateCalls[1].envelope as any;
    const contents = secondEnvelope.request.contents as any[];
    const modelTurn = contents.find((content) => content.role === "model");
    expect(modelTurn).toBeDefined();
    const functionCallPart = modelTurn.parts.find((part: any) => part.functionCall);
    expect(functionCallPart.functionCall.id).toBe("call-1");
    expect(functionCallPart.functionCall.name).toBe("weather");
    expect(functionCallPart.functionCall.args).toEqual({ city: "Beijing" });
    expect(functionCallPart.thoughtSignature).toBe(signatureSentinel);
    const responsePart = contents
      .flatMap((content) => content.parts ?? [])
      .find((part: any) => part.functionResponse);
    expect(responsePart.functionResponse.id).toBe("call-1");
    expect(responsePart.functionResponse.name).toBe("weather");
    expect(JSON.stringify(responsePart.functionResponse.response)).toContain("temp");
    const allLogs = [...host.logs, ...capture.logs].join("\n");
    expect(allLogs).not.toContain(signatureSentinel);
    expect(JSON.stringify(host.authJson())).not.toContain(signatureSentinel);
    expect(host.secretInAuthFile).toBe(false);
  } finally {
    capture.restore();
  }
});

test("P12 rejects orphan, duplicate and unsafe continuations and never borrows signatures across identity, model, parameters or expiry", async () => {
  const signature = "sig-stored-1";
  const store = new SignatureStore([
    {
      accountKey: "A",
      model: "gemini-helium-high",
      id: "call-1",
      name: "weather",
      args: { city: "Beijing" },
      signature,
      expiresAt: T + 3600_000,
    },
  ]);
  const messages = (withResult = true) => [
    { role: "user", content: "weather in Beijing?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
    },
    ...(withResult ? [{ role: "tool", tool_call_id: "call-1", content: '{"temp":20}' }] : []),
  ];
  const build = (overrides: Record<string, unknown> = {}) =>
    buildGenerateRequest({
      request: {
        model: "gemini-helium-high",
        tools: [WEATHER_TOOL],
        messages: messages(),
        ...(overrides.request as object | undefined),
      },
      upstreamModel: (overrides.upstreamModel as string) ?? "gemini-helium-high",
      project: "project-A",
      stream: false,
      accountKey: (overrides.accountKey as string) ?? "A",
      signatures: store,
      now: (overrides.now as number) ?? T,
    });

  expectPluginFailure(
    () =>
      build({
        request: {
          messages: [
            { role: "user", content: "hi" },
            { role: "tool", tool_call_id: "orphan-call", content: "result" },
          ],
        },
      }),
    400,
    /invalid_request/,
  );
  expectPluginFailure(
    () =>
      build({
        request: {
          messages: [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
            },
            { role: "tool", tool_call_id: "call-1", content: "first" },
            { role: "tool", tool_call_id: "call-1", content: "second" },
          ],
        },
      }),
    400,
    /invalid_request/,
  );
  for (const overrides of [
    { accountKey: "B" },
    { upstreamModel: "gemini-helium-medium" },
    {
      request: {
        messages: [
          { role: "user", content: "weather in Shanghai?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Shanghai"}' } }],
          },
          { role: "tool", tool_call_id: "call-1", content: '{"temp":22}' },
        ],
      },
    },
    { now: T + 2 * 3600_000 },
  ]) {
    expectPluginFailure(() => build(overrides), 400, /invalid_request|signature|invalid_tool/);
  }
  const valid = build();
  expect(JSON.stringify(valid.envelope)).toContain(signature);

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  host.upstream.setGenerateHandler("A", () =>
    jsonResponse({
      response: {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } }, thoughtSignature: "sig-host" }],
            },
            finishReason: "STOP",
          },
        ],
      },
    }),
  );
  const first = await host.chat("A", {
    model: "gemini-helium-high",
    tools: [WEATHER_TOOL],
    messages: [{ role: "user", content: "weather?" }],
  });
  expect(first.status).toBe(200);
  const beforeInvalid = host.upstream.generateCalls.length;
  let failed = false;
  let status = 200;
  try {
    const invalid = await host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "hi" },
        { role: "tool", tool_call_id: "unknown-call", content: "x" },
      ],
    });
    status = invalid.status;
  } catch {
    failed = true;
  }
  expect(failed || status >= 400).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(beforeInvalid);
});

test("P13 accepts OTHER only for Claude with complete tool calls and rejects OTHER without tools or for non-Claude", () => {
  const claudeTool = parseGenerateResponse(
    {
      response: {
        candidates: [
          {
            content: { parts: [{ functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } } }] },
            finishReason: "OTHER",
          },
        ],
      },
    },
    { model: "claude-sonnet-4-high", now: T },
  );
  expect(claudeTool.choices[0].finish_reason).toBe("tool_calls");
  expect((claudeTool.choices[0].message.tool_calls as any[]).length).toBe(1);

  expectPluginFailure(
    () =>
      parseGenerateResponse(
        { response: { candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "OTHER" }] } },
        { model: "claude-sonnet-4-high", now: T },
      ),
    502,
    /invalid_upstream_response|invalid_response/,
  );
  expectPluginFailure(
    () =>
      parseGenerateResponse(
        {
          response: {
            candidates: [
              {
                content: { parts: [{ functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } } }] },
                finishReason: "OTHER",
              },
            ],
          },
        },
        { model: "gemini-helium-high", now: T },
      ),
    502,
    /invalid_upstream_response|invalid_response/,
  );
});

test("P14 rejects malformed requests, oversized message/tool lists, invalid roles, unknown blocks and unsupported params before sending", async () => {
  const base = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };
  const expectBad = (fn: () => unknown) => {
    const error = expectPluginFailure(fn, 400, /invalid_request|unsupported_content|unsupported/);
    expect(error.status).toBe(400);
  };
  expectBad(() => validateChatRequest(null as any));
  expectBad(() => validateChatRequest({ model: "gemini-helium-high", messages: [] }));
  expectBad(() => validateChatRequest({ model: "gemini-helium-high", messages: [{ role: "wizard", content: "hi" }] }));
  expectBad(() => validateChatRequest({ model: "gemini-helium-high", messages: [{ role: "user", content: [{ type: "mystery" }] }] }));
  expectBad(() =>
    buildGenerateRequest({
      request: {
        ...base,
        messages: Array.from({ length: 1001 }, () => ({ role: "user", content: "hi" })),
      },
      upstreamModel: "gemini-helium-high",
      project: "project-A",
      stream: false,
    }),
  );
  expectBad(() =>
    buildGenerateRequest({
      request: {
        ...base,
        tools: Array.from({ length: 129 }, (_, index) => ({
          type: "function",
          function: { name: `tool_${index}`, parameters: { type: "object", properties: {} } },
        })),
      },
      upstreamModel: "gemini-helium-high",
      project: "project-A",
      stream: false,
    }),
  );
  for (const extra of [
    { response_format: { type: "json_object" } },
    { audio: { voice: "alloy" } },
    { modalities: ["text", "audio"] },
    { prediction: { type: "content" } },
    { extra_body: { foo: "bar" } },
    { n: 2 },
    { parallel_tool_calls: false },
    { protocol: "responses" },
    { top_k: 5 },
  ]) {
    expectBad(() =>
      buildGenerateRequest({
        request: { ...base, ...extra },
        upstreamModel: "gemini-helium-high",
        project: "project-A",
        stream: false,
      }),
    );
  }

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let failed = false;
  let status = 200;
  try {
    const response = await host.chat("A", { model: "gemini-helium-high", messages: [] });
    status = response.status;
  } catch {
    failed = true;
  }
  expect(failed || status >= 400).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(0);
});

test("P15 treats local paths and remote URLs in tool results as plain text without reading files or contacting third parties", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omnigravity-tool-result-"));
  const localFile = join(dir, "secret.txt");
  const fileSentinel = "LOCAL-FILE-CONTENT-SENTINEL";
  writeFileSync(localFile, fileSentinel, "utf8");
  try {
    const resultText = `please inspect ${localFile} and https://evil.example/image.png?x=1`;
    const built = buildGenerateRequest({
      request: {
        model: "gemini-helium-high",
        tools: [WEATHER_TOOL],
        messages: [
          { role: "user", content: "check resources" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "weather", arguments: '{"city":"Beijing"}' },
                extra_content: { google: { thought_signature: "sig-1" } },
              },
            ],
          },
          { role: "tool", tool_call_id: "call-1", content: resultText },
        ],
      },
      upstreamModel: "gemini-helium-high",
      project: "project-A",
      stream: false,
    });
    const serialized = JSON.stringify(built.envelope);
    expect(serialized).toContain(localFile);
    expect(serialized).toContain("https://evil.example/image.png?x=1");
    expect(serialized).not.toContain(fileSentinel);

    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const response = await host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "check resources" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "weather", arguments: '{"city":"Beijing"}' },
              extra_content: { google: { thought_signature: "sig-1" } },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: resultText },
      ],
    });
    expect(response.status).toBe(200);
    expect(host.upstream.externalCalls).toEqual([]);
    const call = host.upstream.generateCalls.at(-1);
    expect(JSON.stringify(call?.envelope)).toContain(resultText);
    expect(JSON.stringify(call?.envelope)).not.toContain(fileSentinel);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
