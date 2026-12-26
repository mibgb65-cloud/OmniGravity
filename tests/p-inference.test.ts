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
import { SignatureStore, signatureConversationKey } from "../src/inference/tools";
import { isPluginError } from "../src/errors";
import type { PluginError } from "../src/errors";
import { createFakeHost } from "./helpers/fake_host";
import {
  accountSeed,
  availableModelsRaw,
  jsonResponse,
  sseFrame,
  sseResponse,
  textResponse,
} from "./helpers/fixtures";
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

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => collectStrings(item));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap((item) => collectStrings(item));
  }
  return [];
}

function functionResponseStrings(envelope: Record<string, unknown>): string[] {
  const request = envelope.request as Record<string, unknown> | undefined;
  const contents = Array.isArray(request?.contents) ? (request.contents as any[]) : [];
  const responses = contents
    .flatMap((content) => (Array.isArray(content?.parts) ? content.parts : []))
    .map((part: any) => part?.functionResponse)
    .filter(Boolean);
  return responses.flatMap((response: any) => collectStrings(response.response));
}

function modelToolCallPart(envelope: Record<string, unknown>): any {
  const request = envelope.request as Record<string, unknown> | undefined;
  const contents = Array.isArray(request?.contents) ? (request.contents as any[]) : [];
  for (const content of contents) {
    if (content?.role !== "model") continue;
    for (const part of content.parts ?? []) {
      if (part?.functionCall) return part;
    }
  }
  return undefined;
}

async function rejectedOr4xx(fn: () => Promise<Response>): Promise<boolean> {
  try {
    const response = await fn();
    await response.text().catch(() => undefined);
    return response.status >= 400;
  } catch {
    return true;
  }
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
  expect(systemText).not.toMatch(/[\u200B\u200C\u200D\uFEFF]/);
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
  // Start the request first; the host/plugin validates the first SSE frame
  // before returning a 200 response (P06). Deliver the first frame while
  // the request is in flight, then read the first segment before frame 2.
  const pendingResponse = host.chat("A", {
    model: "gemini-helium-high",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  });
  pendingResponse.catch(() => undefined);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let downstream = "";
  const readUntil = async (needle: string): Promise<void> => {
    const deadline = Date.now() + 1500;
    while (!downstream.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}; got ${downstream}`);
      const { value, done } = await reader!.read();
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
    upstreamController.enqueue(bytes1.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 10));
    upstreamController.enqueue(bytes1.slice(split));
    const response = await withTimeout(pendingResponse, 1500, "SSE response after first frame");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
    reader = response.body!.getReader();
    await withTimeout(readUntil("你"), 1500, "first SSE segment");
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
    await reader?.cancel().catch(() => undefined);
    try {
      upstreamController.close();
    } catch {
      // stream may already be closed
    }
  }

  const tailHost = await createFakeHost();
  tailHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  tailHost.upstream.setGenerateHandler("A", () =>
    sseResponse(
      sseFrame({
        response: {
          candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 15 },
        },
      }) + "data: [DONE]",
    ),
  );
  const tailResponse = await tailHost.chat("A", {
    model: "gemini-helium-high",
    stream: true,
    messages: [{ role: "user", content: "tail done" }],
  });
  expect(tailResponse.status).toBe(200);
  const tailText = await tailResponse.text();
  expect(tailText.split("data: [DONE]").length - 1).toBe(1);
  expect(tailText).toContain("finish_reason");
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

  const sentinel = "access-1";
  const delayedStream = (chunks: Uint8Array[], options: { error?: Error; delayMs?: number } = {}): Response => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 20));
        for (const chunk of chunks) controller.enqueue(chunk);
        if (options.error) controller.error(options.error);
        else controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const preDeliveryCases: Array<[string, () => Response]> = [
    ["delayed-only-done", () => delayedStream([new TextEncoder().encode("data: [DONE]\n\n")])],
    ["delayed-empty", () => delayedStream([])],
    ["delayed-bad-first-frame", () => delayedStream([new TextEncoder().encode("data: {bad\n\n")])],
    ["delayed-first-read-error", () => delayedStream([], { error: new Error(`reader failed ${sentinel}`) })],
  ];
  for (const [name, handler] of preDeliveryCases) {
    host.upstream.setGenerateHandler("A", handler);
    const response = await host.chat("A", { ...request, stream: true });
    expect(response.status).toBe(502);
    const text = await response.text().catch(() => "");
    expect(text).not.toContain("[DONE]");
    expect(text).not.toContain(sentinel);
    expect(name.length).toBeGreaterThan(0);
  }

  host.upstream.setGenerateHandler("A", () =>
    jsonResponse({
      response: {
        candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: `WHAT-${sentinel}` }],
      },
    }),
  );
  const unknownFinish = await host.chat("A", request);
  expect(unknownFinish.status).toBe(502);
  const unknownText = await unknownFinish.text();
  expect(unknownText).not.toContain(sentinel);

  // After delivery: downstream receives the first text segment, then the
  // upstream breaks. The stream must end with an error/no success terminal
  // and must not replay or start a new generation.
  const generateBefore = host.upstream.generateCalls.length;
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  host.upstream.setGenerateHandler("A", () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
  const pending = host.chat("A", { ...request, stream: true });
  pending.catch(() => undefined);
  controller.enqueue(encoder.encode(sseFrame({ response: { candidates: [{ content: { parts: [{ text: "你" }] } }] } })));
  const broken = await withTimeout(pending, 1500, "response after first delivered frame");
  expect(broken.status).toBe(200);
  const reader = broken.body!.getReader();
  const first = await withTimeout(reader.read(), 1500, "first delivered segment");
  const firstText = new TextDecoder().decode(first.value ?? new Uint8Array());
  expect(firstText).toContain("你");
  controller.error(new Error(`connection reset ${sentinel}`));
  let brokenText = firstText;
  let brokenError = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value) brokenText += new TextDecoder().decode(next.value);
    }
  } catch (error) {
    brokenError = error instanceof Error ? `${error.message} ${String(error.stack ?? "")}` : String(error);
  }
  expect(brokenText).not.toContain("finish_reason");
  expect(brokenText).not.toContain("[DONE]");
  expect(brokenText).not.toContain(sentinel);
  expect(brokenError).not.toContain(sentinel);
  // An upstream error after delivery must error/cancel the downstream stream,
  // not end it cleanly as a success.
  expect(brokenError.length).toBeGreaterThan(0);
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

  const bigChunk = "q".repeat(1024 * 1024);
  const multiLineEvent =
    `data: {"response":\n` +
    `data: {"candidates":\n` +
    `data: [{"content":\n` +
    `data: {"parts":[{"text":"${bigChunk}"},\n` +
    `data: {"text":"${bigChunk}"},\n` +
    `data: {"text":"${bigChunk}"}]},"finishReason":"STOP"}]}}\n\n`;
  const boundHost = await createFakeHost();
  boundHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  boundHost.upstream.setGenerateHandler("A", () => sseResponse(multiLineEvent));
  let bounded = false;
  try {
    const response = await boundHost.chat("A", {
      model: "gemini-helium-high",
      stream: true,
      messages: [{ role: "user", content: "multiline bound" }],
    });
    if (response.status >= 400) {
      bounded = true;
    } else {
      try {
        const text = await response.text();
        bounded = !text.includes("finish_reason") && !text.includes("[DONE]");
      } catch {
        bounded = true;
      }
    }
  } catch {
    bounded = true;
  }
  expect(bounded).toBe(true);

  // Stream preflight must be incrementally bounded: comments and empty
  // frames without any first model frame cannot make it buffer an entire
  // oversized stream before rejecting/cancelling.
  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 4000 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    const commentChunk = new TextEncoder().encode(": keepalive\n\n");
    let pulls = 0;
    let cancelled = false;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 2048) {
            controller.close();
            return;
          }
          controller.enqueue(commentChunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const pending = host.chat("A", {
      model: "gemini-helium-high",
      stream: true,
      messages: [{ role: "user", content: "comments only" }],
    });
    pending.catch(() => undefined);
    const response = await withTimeout(pending, 1500, "preflight comments-only bound");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(pulls).toBeLessThan(2048);
    await waitUntil(() => cancelled, 1000, "oversized comment stream cancelled");
  }

  // Comments and empty frames before a valid first frame are skipped, and a
  // small bounded prefix still streams normally.
  {
    const host = await createFakeHost();
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    host.upstream.setGenerateHandler("A", () =>
      sseResponse([
        ": keepalive\n\n",
        "\n\n",
        sseFrame({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }),
      ]),
    );
    const response = await withTimeout(
      host.chat("A", {
        model: "gemini-helium-high",
        stream: true,
        messages: [{ role: "user", content: "comments then frame" }],
      }),
      1500,
      "preflight comments then valid frame",
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("ok");
    expect(text).toContain("[DONE]");
  }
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
  let timeoutError: unknown;
  try {
    await withTimeout(reader3.read(), 1000, "stream timeout termination");
  } catch (error) {
    timeoutError = error;
  }
  expect(timeoutError).toBeDefined();
  const timeoutRecord = timeoutError as { code?: string; message?: string };
  expect(timeoutRecord.code ?? "").toMatch(/upstream_timeout/);
  expect(timeoutRecord.message ?? "").toMatch(/timeout|timed out|超时/i);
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

  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 40 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    let cancelledUpstream = false;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        start() {
          // never sends the first frame
        },
        cancel() {
          cancelledUpstream = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const startedAt = Date.now();
    const response = await withTimeout(
      host.chat("A", { model: "gemini-helium-high", stream: true, messages: [{ role: "user", content: "timeout" }] }),
      800,
      "plugin stream pre-delivery timeout",
    );
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(response.status).toBe(504);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("upstream_timeout");
    await waitUntil(() => cancelledUpstream, 1000, "upstream cancelled on plugin pre-delivery timeout");
    host.upstream.setGenerateHandler("A", () =>
      jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }),
    );
    const after = await withTimeout(
      host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "after timeout" }] }),
      800,
      "plugin recovery after timeout",
    );
    expect(after.status).toBe(200);
  }

  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 40 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    let cancelledAfterFirst = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          cancelledAfterFirst = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const pending = host.chat("A", {
      model: "gemini-helium-high",
      stream: true,
      messages: [{ role: "user", content: "timeout after first" }],
    });
    pending.catch(() => undefined);
    await waitUntil(() => controller !== undefined, 1000, "upstream stream controller ready");
    controller.enqueue(
      encoder.encode(sseFrame({ response: { candidates: [{ content: { parts: [{ text: "first" }] } }] } })),
    );
    const response = await withTimeout(pending, 1000, "stream response after first frame");
    expect(response.status).toBe(200);
    const streamReader = response.body!.getReader();
    const first = await withTimeout(streamReader.read(), 1000, "first segment");
    expect(decoder.decode(first.value ?? new Uint8Array())).toContain("first");
    let streamTimeout: unknown;
    try {
      await withTimeout(streamReader.read(), 1000, "post-first stream timeout");
    } catch (error) {
      streamTimeout = error;
    }
    expect(streamTimeout).toBeDefined();
    const record = streamTimeout as { code?: string; message?: string };
    expect(record.code ?? "").toBe("upstream_timeout");
    expect(record.message ?? "").toMatch(/timeout|timed out|超时/i);
    await waitUntil(() => cancelledAfterFirst, 1000, "upstream cancelled after first-frame timeout");
  }

  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 40 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    let cancelledJson = false;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"response":{"candidates":['));
        },
        cancel() {
          cancelledJson = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    const startedAt = Date.now();
    const response = await withTimeout(
      host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "json timeout" }] }),
      800,
      "plugin JSON request timeout",
    );
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(response.status).toBe(504);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("upstream_timeout");
    await waitUntil(() => cancelledJson, 1000, "upstream JSON cancelled on plugin timeout");
  }

  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 40 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    let slowCancelled = false;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":{"message":"service unavailable"'));
        },
        cancel() {
          slowCancelled = true;
        },
      });
      return new Response(stream, { status: 503, headers: { "content-type": "application/json" } });
    });
    const startedAt = Date.now();
    const response = await withTimeout(
      host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "slow 503" }] }),
      800,
      "plugin non-2xx body timeout",
    );
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(response.status).toBe(504);
    const slowBody = (await response.json()) as { error?: { code?: string } };
    expect(slowBody.error?.code).toBe("upstream_timeout");
    await waitUntil(() => slowCancelled, 1000, "slow non-2xx body cancelled");
  }

  {
    const host = await createFakeHost({ pluginOptions: { requestTimeoutMs: 500 } });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
    let pulls = 0;
    let hugeCancelled = false;
    host.upstream.setGenerateHandler("A", () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(encoder.encode("x".repeat(1024 * 1024)));
          if (pulls >= 20) controller.close();
        },
        cancel() {
          hugeCancelled = true;
        },
      });
      return new Response(stream, { status: 503, headers: { "content-type": "text/plain" } });
    });
    const response = await withTimeout(
      host.chat("A", { model: "gemini-helium-high", messages: [{ role: "user", content: "huge 503" }] }),
      1500,
      "plugin huge non-2xx body",
    );
    expect([503, 502, 504]).toContain(response.status);
    expect(pulls).toBeLessThanOrEqual(3);
    expect(hugeCancelled).toBe(true);
  }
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
  expect(streamedCalls.map((call) => call.index)).toEqual([0, 1]);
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

    const third = await host.chat("A", {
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
              extra_content: { google: { thought_signature: signatureSentinel } },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":21}' },
      ],
    });
    expect(third.status).toBe(200);
    const thirdEnvelope = host.upstream.generateCalls[2].envelope as Record<string, unknown>;
    expect(modelToolCallPart(thirdEnvelope)?.thoughtSignature).toBe(signatureSentinel);
  } finally {
    capture.restore();
  }

  const streamHost = await createFakeHost();
  streamHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const lateSignature = "sig-late-sentinel";
  let streamCall = 0;
  streamHost.upstream.setGenerateHandler("A", () => {
    streamCall += 1;
    if (streamCall === 1) {
      return sseResponse(
        sseFrame({
          response: {
            candidates: [
              {
                content: {
                  parts: [
                    { functionCall: { id: "call-stream", name: "weather", args: { city: "Paris" } } },
                  ],
                },
              },
            ],
          },
        }) +
          sseFrame({
            response: {
              candidates: [
                {
                  content: { parts: [{ thoughtSignature: lateSignature }] },
                  finishReason: "STOP",
                },
              ],
            },
          }),
      );
    }
    return jsonResponse({
      response: { candidates: [{ content: { parts: [{ text: "stream done" }] }, finishReason: "STOP" }] },
    });
  });
  const streamed = await streamHost.chat("A", {
    model: "gemini-helium-high",
    stream: true,
    tools: [WEATHER_TOOL],
    messages: [{ role: "user", content: "stream session" }],
  });
  expect(streamed.status).toBe(200);
  const streamedText = await streamed.text();
  expect(streamedText).toContain("call-stream");
  const streamSecond = await streamHost.chat("A", {
    model: "gemini-helium-high",
    tools: [WEATHER_TOOL],
    messages: [
      { role: "user", content: "stream session" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-stream",
            type: "function",
            function: { name: "weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call-stream", content: '{"temp":10}' },
    ],
  });
  expect(streamSecond.status).toBe(200);
  expect(streamHost.upstream.generateCalls.length).toBe(2);
  expect(
    modelToolCallPart(streamHost.upstream.generateCalls[1].envelope as Record<string, unknown>)?.thoughtSignature,
  ).toBe(lateSignature);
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
      conversationKey: signatureConversationKey("fixture", [{ role: "user", content: "weather in Beijing?" }]),
      expiresAt: T + 3600_000,
    },
  ]);
  const messages = (withResult = true, inlineSignature?: string) => [
    { role: "user", content: "weather in Beijing?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "weather", arguments: '{"city":"Beijing"}' },
          ...(inlineSignature
            ? { extra_content: { google: { thought_signature: inlineSignature } } }
            : {}),
        },
      ],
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
      sessionKey: "fixture",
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

  expectPluginFailure(
    () =>
      build({
        request: { messages: messages(true, "different-inline-signature") },
      }),
    400,
    /invalid_request|signature|invalid_tool|conflict/,
  );

  expectPluginFailure(
    () =>
      buildGenerateRequest({
        request: {
          model: "gemini-helium-high",
          tools: [WEATHER_TOOL],
          messages: messages(true, "forged-inline-signature"),
        },
        upstreamModel: "gemini-helium-high",
        project: "project-A",
        stream: false,
        accountKey: "A",
        signatures: new SignatureStore(),
        now: T,
      }),
    400,
    /invalid_request|signature|invalid_tool/,
  );

  const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 24 * 3600_000 })] });
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let hostCall = 0;
  host.upstream.setGenerateHandler("A", () => {
    hostCall += 1;
    if (hostCall === 1) {
      return jsonResponse({
        response: {
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } }, thoughtSignature: "sig-host" },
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
  const first = await host.chat("A", {
    model: "gemini-helium-high",
    tools: [WEATHER_TOOL],
    messages: [{ role: "user", content: "session one" }],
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

  const crossSession = await rejectedOr4xx(() =>
    host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "session two" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    }),
  );
  expect(crossSession).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(beforeInvalid);

  const crossSessionInline = await rejectedOr4xx(() =>
    host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "session three" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "weather", arguments: '{"city":"Beijing"}' },
              extra_content: { google: { thought_signature: "sig-host" } },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    }),
  );
  expect(crossSessionInline).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(beforeInvalid);

  host.clock.set(T + 2 * 3600_000);
  const expired = await rejectedOr4xx(() =>
    host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "session one" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    }),
  );
  expect(expired).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(beforeInvalid);

  const forgedHost = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 24 * 3600_000 })] });
  forgedHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  forgedHost.upstream.setGenerateHandler("A", () =>
    jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "should not run" }] }, finishReason: "STOP" }] } }),
  );
  const forged = await rejectedOr4xx(() =>
    forgedHost.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "forged session" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "weather", arguments: '{"city":"Beijing"}' },
              extra_content: { google: { thought_signature: "forged-sig" } },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
      ],
    }),
  );
  expect(forged).toBe(true);
  expect(forgedHost.upstream.generateCalls.length).toBe(0);

  const failedStreamHost = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 24 * 3600_000 })] });
  failedStreamHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let failedStreamCall = 0;
  failedStreamHost.upstream.setGenerateHandler("A", () => {
    failedStreamCall += 1;
    if (failedStreamCall === 1) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              sseFrame({
                response: {
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: { id: "call-fail", name: "weather", args: { city: "Rome" } },
                            thoughtSignature: "sig-failed",
                          },
                        ],
                      },
                    },
                  ],
                },
              }),
            ),
          );
          controller.error(new Error("stream broke"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "late" }] }, finishReason: "STOP" }] } });
  });
  const failedStream = await failedStreamHost.chat("A", {
    model: "gemini-helium-high",
    stream: true,
    tools: [WEATHER_TOOL],
    messages: [{ role: "user", content: "failed stream session" }],
  });
  await failedStream.text().catch(() => undefined);
  const afterFailedStream = await rejectedOr4xx(() =>
    failedStreamHost.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [
        { role: "user", content: "failed stream session" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call-fail", type: "function", function: { name: "weather", arguments: '{"city":"Rome"}' } }],
        },
        { role: "tool", tool_call_id: "call-fail", content: '{"temp":9}' },
      ],
    }),
  );
  expect(afterFailedStream).toBe(true);
  expect(failedStreamHost.upstream.generateCalls.length).toBe(1);

  // Same first prompt in two different host sessions (X-Magpie-Session) must
  // not share cached tool signatures.
  const sessionHost = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 24 * 3600_000 })] });
  sessionHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let sessionCall = 0;
  sessionHost.upstream.setGenerateHandler("A", () => {
    sessionCall += 1;
    if (sessionCall === 1) {
      return jsonResponse({
        response: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { id: "call-1", name: "weather", args: { city: "Beijing" } },
                    thoughtSignature: "sig-session-bound",
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      });
    }
    return jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }] } });
  });
  const firstSession = await sessionHost.chat(
    "A",
    {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [{ role: "user", content: "same prompt" }],
    },
    { sessionID: "ses-1" },
  );
  expect(firstSession.status).toBe(200);
  const sessionBefore = sessionHost.upstream.generateCalls.length;
  const crossHeader = await rejectedOr4xx(() =>
    sessionHost.chat(
      "A",
      {
        model: "gemini-helium-high",
        tools: [WEATHER_TOOL],
        messages: [
          { role: "user", content: "same prompt" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
          },
          { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
        ],
      },
      { sessionID: "ses-2", headers: { "x-magpie-session": "ses-1" } },
    ),
  );
  expect(crossHeader).toBe(true);
  expect(sessionHost.upstream.generateCalls.length).toBe(sessionBefore);
  const crossHeaderInline = await rejectedOr4xx(() =>
    sessionHost.chat(
      "A",
      {
        model: "gemini-helium-high",
        tools: [WEATHER_TOOL],
        messages: [
          { role: "user", content: "same prompt" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "weather", arguments: '{"city":"Beijing"}' },
                extra_content: { google: { thought_signature: "sig-session-bound" } },
              },
            ],
          },
          { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
        ],
      },
      { sessionID: "", headers: { "x-magpie-session": "ses-1" } },
    ),
  );
  expect(crossHeaderInline).toBe(true);
  expect(sessionHost.upstream.generateCalls.length).toBe(sessionBefore);

  // SignatureStore unit contract: session isolation, duplicate-id safety,
  // expiry cleanup and bounded whole-conversation capacity.
  const callA = { id: "call-1", name: "weather", arguments: '{"city":"Beijing"}', args: { city: "Beijing" } };
  const sessionStore = new SignatureStore();
  sessionStore.remember(
    "A",
    "gemini-helium-high",
    [{ ...callA, signature: "sig-session-1" }],
    { conversationKey: "ses-1", expiresAt: T + 3600_000 },
  );
  expect(sessionStore.resolve("A", "gemini-helium-high", callA, T, "ses-1")).toBe("sig-session-1");
  expect(sessionStore.resolve("A", "gemini-helium-high", callA, T, "ses-2")).toBeUndefined();
  expect(sessionStore.resolve("A", "gemini-helium-high", callA, T)).toBeUndefined();

  const dupStore = new SignatureStore();
  dupStore.remember(
    "A",
    "m",
    [{ id: "dup", name: "weather", arguments: '{"city":"A"}', args: { city: "A" }, signature: "sig-A" }],
    { conversationKey: "conv-1", expiresAt: T + 3600_000 },
  );
  dupStore.remember(
    "A",
    "m",
    [{ id: "dup", name: "weather", arguments: '{"city":"B"}', args: { city: "B" }, signature: "sig-B" }],
    { conversationKey: "conv-2", expiresAt: T + 3600_000 },
  );
  expect(
    dupStore.resolve(
      "A",
      "m",
      { id: "dup", name: "weather", arguments: '{"city":"A"}', args: { city: "A" } },
      T,
      "conv-1",
    ),
  ).toBe("sig-A");

  const expiryStore = new SignatureStore();
  expiryStore.remember(
    "A",
    "m",
    [{ id: "expired", name: "weather", arguments: '{"x":1}', args: { x: 1 }, signature: "sig-expired" }],
    { conversationKey: "conv-exp", expiresAt: T - 1 },
  );
  const beforeExpiryCount = (expiryStore.snapshot() as unknown[]).length;
  expect(
    expiryStore.resolve("A", "m", { id: "expired", name: "weather", arguments: '{"x":1}', args: { x: 1 } }, T, "conv-exp"),
  ).toBeUndefined();
  expect((expiryStore.snapshot() as unknown[]).length).toBeLessThan(beforeExpiryCount);

  const capStore = new SignatureStore();
  for (let index = 0; index < 150; index += 1) {
    const conversation = `conv-${index}`;
    capStore.remember(
      "A",
      "m",
      [
        { id: `c-${index}-a`, name: "weather", arguments: JSON.stringify({ i: index, k: "a" }), args: { i: index, k: "a" }, signature: `sig-${index}-a` },
        { id: `c-${index}-b`, name: "weather", arguments: JSON.stringify({ i: index, k: "b" }), args: { i: index, k: "b" }, signature: `sig-${index}-b` },
      ],
      { conversationKey: conversation, expiresAt: T + 3600_000 },
    );
  }
  const snapshot = capStore.snapshot() as unknown[];
  expect(snapshot.length).toBeLessThanOrEqual(256);
  expect(
    capStore.resolve("A", "m", { id: "c-0-a", name: "weather", arguments: '{"i":0,"k":"a"}', args: { i: 0, k: "a" } }, T, "conv-0"),
  ).toBeUndefined();
  expect(
    capStore.resolve("A", "m", { id: "c-0-b", name: "weather", arguments: '{"i":0,"k":"b"}', args: { i: 0, k: "b" } }, T, "conv-0"),
  ).toBeUndefined();
  expect(
    capStore.resolve("A", "m", { id: "c-149-a", name: "weather", arguments: '{"i":149,"k":"a"}', args: { i: 149, k: "a" } }, T, "conv-149"),
  ).toBe("sig-149-a");

  // Diagnostics snapshots must not leak tool argument bodies, conversation
  // session keys or the signature itself.
  {
    const snapStore = new SignatureStore();
    snapStore.remember(
      "A",
      "m",
      [
        {
          id: "snap-call",
          name: "weather",
          arguments: '{"city":"SecretCity"}',
          args: { city: "SecretCity" },
          signature: "sig-secret-snapshot",
        },
      ],
      { conversationKey: "ses-secret-snapshot", expiresAt: T + 3600_000 },
    );
    const snapText = JSON.stringify(snapStore.snapshot());
    expect(snapText).not.toContain("sig-secret-snapshot");
    expect(snapText).not.toContain("SecretCity");
    expect(snapText).not.toMatch(/conversationKey|ses-secret-snapshot|sessionKey|signature|arguments/i);
  }

  // Without a trusted session, entries are not borrowed across sessions:
  // a wildcard entry is not used for a session-scoped continuation and a
  // session-scoped entry is not used for a sessionless continuation.
  {
    const wildStore = new SignatureStore();
    wildStore.remember(
      "A",
      "m",
      [{ ...callA, signature: "sig-wildcard" }],
      { expiresAt: T + 3600_000 },
    );
    expect(wildStore.resolve("A", "m", callA, T, "ses-1")).toBeUndefined();
    expect(wildStore.resolve("A", "m", callA, T)).toBeUndefined();
    const sessionOnlyStore = new SignatureStore();
    sessionOnlyStore.remember(
      "A",
      "m",
      [{ ...callA, signature: "sig-session-only" }],
      { conversationKey: "ses-only", expiresAt: T + 3600_000 },
    );
    expect(sessionOnlyStore.resolve("A", "m", callA, T)).toBeUndefined();
    expect(sessionOnlyStore.resolve("A", "m", callA, T, "ses-only")).toBe("sig-session-only");
  }

  // Oversized signatures or argument bodies exceed the cache byte bound and
  // are not retained.
  {
    const hugeSig = "s".repeat(1024 * 1024);
    const hugeSigStore = new SignatureStore();
    hugeSigStore.remember(
      "A",
      "m",
      [{ id: "big-sig", name: "weather", arguments: '{"x":1}', args: { x: 1 }, signature: hugeSig }],
      { conversationKey: "ses-big-sig", expiresAt: T + 3600_000 },
    );
    expect(
      hugeSigStore.resolve(
        "A",
        "m",
        { id: "big-sig", name: "weather", arguments: '{"x":1}', args: { x: 1 } },
        T,
        "ses-big-sig",
      ),
    ).toBeUndefined();
    expect(JSON.stringify(hugeSigStore.snapshot()).length).toBeLessThan(100_000);
    const hugeArgs = { blob: "a".repeat(1024 * 1024) };
    const hugeArgsText = JSON.stringify(hugeArgs);
    const hugeArgsStore = new SignatureStore();
    hugeArgsStore.remember(
      "A",
      "m",
      [{ id: "big-args", name: "weather", arguments: hugeArgsText, args: hugeArgs, signature: "sig-small" }],
      { conversationKey: "ses-big-args", expiresAt: T + 3600_000 },
    );
    expect(
      hugeArgsStore.resolve(
        "A",
        "m",
        { id: "big-args", name: "weather", arguments: hugeArgsText, args: hugeArgs },
        T,
        "ses-big-args",
      ),
    ).toBeUndefined();
  }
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
    const error = expectPluginFailure(fn, 400, /invalid_request|unsupported_content|unsupported|invalid_tool/);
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
    { min_p: 0.1 },
    { top_a: 0.1 },
    { repetition_penalty: 1.1 },
    { top_p: 2 },
    { top_p: -0.1 },
    { temperature: 3 },
    { temperature: -1 },
    { max_tokens: 0.2 },
    { max_tokens: 0 },
    { max_tokens: -1 },
    { max_completion_tokens: 0 },
    { max_tokens: 1 << 21 },
    { stop: ["a", "b", "c", "d", "e", "f"] },
    { stop: "" },
    { stop: "x".repeat(257) },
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
  for (const parameters of [
    "not-an-object",
    { type: "array", items: { type: "string" } },
    { type: "object", properties: "bad" },
    { type: "object", properties: { city: { type: 123 } } },
    { type: "object", properties: {}, required: "city" },
    { type: "object", properties: {}, additionalProperties: "yes" },
    { type: "object", properties: {}, enum: "not-array" },
    { type: "object", properties: { city: { type: "not-a-type" } } },
    { type: "object", properties: { nested: { type: "object", properties: { x: { type: 42 } } } } },
    { type: "object", properties: {}, required: ["city", 1] },
  ]) {
    expectBad(() =>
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
    );
  }
  const valid = buildGenerateRequest({
    request: { ...base, top_p: 1, temperature: 2, max_tokens: 1 },
    upstreamModel: "gemini-helium-high",
    project: "project-A",
    stream: false,
  });
  const validConfig = (valid.envelope.request as any).generationConfig;
  expect(validConfig.topP).toBe(1);
  expect(validConfig.temperature).toBe(2);
  // 与 OmniProxy 一致：Gemini/GPT-OSS 不下发 maxOutputTokens，仅 Claude 下发。
  expect(validConfig.maxOutputTokens).toBeUndefined();
  const claude = buildGenerateRequest({
    request: { ...base, max_tokens: 1 },
    upstreamModel: "claude-opus-5-5-high",
    project: "project-A",
    stream: false,
  });
  expect((claude.envelope.request as any).generationConfig.maxOutputTokens).toBe(1);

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
    const store = new SignatureStore([
      {
        accountKey: "A",
        model: "gemini-helium-high",
        id: "call-1",
        name: "weather",
        args: { city: "Beijing" },
        signature: "sig-p15",
        conversationKey: signatureConversationKey("fixture", [{ role: "user", content: "check resources" }]),
        expiresAt: T + 3600_000,
      },
    ]);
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
              },
            ],
          },
          { role: "tool", tool_call_id: "call-1", content: resultText },
        ],
      },
      upstreamModel: "gemini-helium-high",
      project: "project-A",
      stream: false,
      accountKey: "A",
      signatures: store,
      sessionKey: "fixture",
      now: T,
    });
    const responseStrings = functionResponseStrings(built.envelope);
    expect(responseStrings).toContain(resultText);
    expect(responseStrings.join("\n")).toContain(localFile);
    expect(responseStrings.join("\n")).toContain("https://evil.example/image.png?x=1");
    expect(responseStrings.join("\n")).not.toContain(fileSentinel);

    const host = await createFakeHost({ accounts: [accountSeed("A", { expires: T + 24 * 3600_000 })] });
    host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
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
                      thoughtSignature: "sig-p15-host",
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
        response: { candidates: [{ content: { parts: [{ text: "checked" }] }, finishReason: "STOP" }] },
      });
    });
    const first = await host.chat("A", {
      model: "gemini-helium-high",
      tools: [WEATHER_TOOL],
      messages: [{ role: "user", content: "check resources" }],
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as any;
    expect(firstBody.choices[0].finish_reason).toBe("tool_calls");
    const second = await host.chat("A", {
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
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: resultText },
      ],
    });
    expect(second.status).toBe(200);
    expect(host.upstream.externalCalls).toEqual([]);
    expect(host.upstream.generateCalls.length).toBe(2);
    const call = host.upstream.generateCalls[1];
    const hostResponseStrings = functionResponseStrings(call.envelope as Record<string, unknown>);
    expect(hostResponseStrings).toContain(resultText);
    expect(hostResponseStrings.join("\n")).toContain(localFile);
    expect(hostResponseStrings.join("\n")).not.toContain(fileSentinel);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
