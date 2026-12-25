import { failure } from "../errors";
import { createResponseAssembler, parseGenerateResponse } from "./response";

export interface TransformSseOptions {
  model: string;
  family?: string;
  signal?: AbortSignal;
  now?: () => number;
  maxLineBytes?: number;
  maxTextBytes?: number;
  maxCalls?: number;
  timeoutMs?: number;
  onToolCalls?: (calls: unknown[]) => void;
}

const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

function invalidUpstream(message: string): never {
  throw failure("invalid_upstream_response", 502, `上游响应无效 invalid upstream response: ${message}`);
}

function contentTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").toLowerCase();
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export async function transformUpstreamJsonToChat(
  upstream: Response,
  options: {
    model: string;
    family?: string;
    now?: () => number;
    onToolCalls?: (calls: unknown[]) => void;
  },
): Promise<Response> {
  if (!contentTypeOf(upstream).includes("application/json")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  if (!upstream.body) invalidUpstream("empty body");
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) {
          await reader.cancel().catch(() => undefined);
          invalidUpstream("response too large");
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "PluginError") throw error;
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "invalid_upstream_response") {
      throw error;
    }
    throw error;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    invalidUpstream("invalid utf-8");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    invalidUpstream("invalid json");
  }
  const parsed = parseGenerateResponse(raw, {
    model: options.model,
    family: options.family,
    now: options.now ? options.now() : Date.now(),
    onToolCalls: options.onToolCalls,
  });
  return new Response(JSON.stringify(parsed), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function transformUpstreamToChatSse(upstream: Response, options: TransformSseOptions): Response {
  if (!contentTypeOf(upstream).includes("text/event-stream")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const now = options.now ?? (() => Date.now());
  const assembler = createResponseAssembler({
    model: options.model,
    family: options.family,
    now,
    maxTextBytes: options.maxTextBytes,
    maxCalls: options.maxCalls,
    onToolCalls: options.onToolCalls,
  });

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let encoder = new TextEncoder();
  let decoder = new TextDecoder("utf-8");
  let buffer = "";
  let pendingData: string[] = [];
  let finished = false;
  let failed = false;
  let cancelled = false;
  let sawDone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (abortListener && options.signal) {
      options.signal.removeEventListener("abort", abortListener);
      abortListener = undefined;
    }
  };

  const fail = (error: unknown): void => {
    if (failed || finished || cancelled) return;
    failed = true;
    cleanup();
    const reason = error instanceof Error ? error : new Error(String(error));
    try {
      controllerRef?.error(reason);
    } catch {
      // controller may already be closed
    }
    if (reader) {
      void reader.cancel(reason).catch(() => undefined);
    } else if (upstream.body) {
      void upstream.body.cancel(reason).catch(() => undefined);
    }
  };

  const enqueue = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    controller.enqueue(encoder.encode(text));
  };

  const processPayload = (payload: string): string | null => {
    if (payload === "[DONE]") {
      sawDone = true;
      return null;
    }
    let data: unknown;
    try {
      data = JSON.parse(payload);
    } catch {
      invalidUpstream("invalid SSE JSON");
    }
    const chunk = assembler.accept(data);
    return chunk ? JSON.stringify(chunk) : null;
  };

  const processLine = (line: string): string | null => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (byteLength(line) + 1 > maxLineBytes) invalidUpstream("SSE line too large");
    if (line === "") {
      if (pendingData.length === 0) return null;
      const payload = pendingData.join("\n");
      pendingData = [];
      return processPayload(payload);
    }
    if (line.startsWith(":")) return null;
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      pendingData.push(value);
      return null;
    }
    return null;
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      controllerRef = controller;
      if (failed || finished || cancelled) return;
      try {
        if (!reader) {
          if (!upstream.body) invalidUpstream("missing SSE body");
          reader = upstream.body.getReader();
        }
        for (;;) {
          if (options.signal?.aborted) {
            fail(failure("cancelled", 499, "请求已取消 request cancelled", { category: "cancelled" }));
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail.length > 0) buffer += tail;
            const outputs: string[] = [];
            if (buffer.length > 0) {
              const result = processLine(buffer);
              buffer = "";
              if (result) outputs.push(result);
            }
            if (pendingData.length > 0) {
              const payload = pendingData.join("\n");
              pendingData = [];
              const result = processPayload(payload);
              if (result) outputs.push(result);
            }
            for (const output of outputs) enqueue(controller, `data: ${output}\n\n`);
            const finalResponse = assembler.finish();
            if (!finalResponse) invalidUpstream("empty final response");
            if (!sawDone) {
              enqueue(controller, "data: [DONE]\n\n");
            }
            finished = true;
            cleanup();
            controller.close();
            return;
          }
          const text = value ? decoder.decode(value, { stream: true }) : "";
          if (text.length > 0) {
            buffer += text;
            const outputs: string[] = [];
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex >= 0) {
              const line = buffer.slice(0, newlineIndex);
              buffer = buffer.slice(newlineIndex + 1);
              const result = processLine(line);
              if (result) outputs.push(result);
              if (sawDone) break;
              newlineIndex = buffer.indexOf("\n");
            }
            if (sawDone) {
              for (const output of outputs) enqueue(controller, `data: ${output}\n\n`);
              const finalResponse = assembler.finish();
              if (!finalResponse) invalidUpstream("empty final response");
              enqueue(controller, "data: [DONE]\n\n");
              finished = true;
              cleanup();
              void reader.cancel().catch(() => undefined);
              controller.close();
              return;
            }
            if (buffer.length > 0 && byteLength(buffer) + 1 > maxLineBytes) {
              invalidUpstream("SSE line too large");
            }
            if (outputs.length > 0) {
              for (const output of outputs) enqueue(controller, `data: ${output}\n\n`);
              return;
            }
          }
        }
      } catch (error) {
        fail(error);
      }
    },
    cancel(reason) {
      cancelled = true;
      cleanup();
      if (reader) {
        return reader.cancel(reason).catch(() => undefined);
      }
      if (upstream.body) {
        return upstream.body.cancel(reason).catch(() => undefined);
      }
      return undefined;
    },
  });

  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      fail(failure("upstream_timeout", 504, "上游流超时 upstream stream timed out"));
    }, options.timeoutMs);
  }
  if (options.signal) {
    abortListener = () => {
      fail(failure("cancelled", 499, "请求已取消 request cancelled", { category: "cancelled" }));
    };
    if (options.signal.aborted) {
      queueMicrotask(abortListener);
    } else {
      options.signal.addEventListener("abort", abortListener, { once: true });
    }
  }

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}
