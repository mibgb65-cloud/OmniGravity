import { failure, isPluginError } from "../errors";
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
const MAX_PREFLIGHT_BYTES = 16 * 1024;

function invalidUpstream(message: string): never {
  throw failure("invalid_upstream_response", 502, `上游响应无效 invalid upstream response: ${message}`);
}

function contentTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").toLowerCase();
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

interface StreamReadResult {
  done: boolean;
  value?: Uint8Array;
}

class SseProcessor {
  private done = false;
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private pendingData: string[] = [];
  private pendingBytes = 0;
  private readonly assembler: ReturnType<typeof createResponseAssembler>;
  private readonly maxLineBytes: number;

  constructor(options: TransformSseOptions, maxLineBytes: number) {
    this.maxLineBytes = maxLineBytes;
    this.assembler = createResponseAssembler({
      model: options.model,
      family: options.family,
      now: options.now ?? (() => Date.now()),
      maxTextBytes: options.maxTextBytes,
      maxCalls: options.maxCalls,
      onToolCalls: options.onToolCalls,
    });
  }

  get doneSeen(): boolean {
    return this.done;
  }

  private processPayload(payload: string): string | null {
    if (payload === "[DONE]") {
      this.done = true;
      return null;
    }
    let data: unknown;
    try {
      data = JSON.parse(payload);
    } catch {
      invalidUpstream("invalid SSE JSON");
    }
    const chunk = this.assembler.accept(data);
    return chunk ? JSON.stringify(chunk) : null;
  }

  private processLine(line: string): string | null {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (byteLength(line) + 1 > this.maxLineBytes) invalidUpstream("SSE line too large");
    if (line === "") {
      if (this.pendingData.length === 0) return null;
      const payload = this.pendingData.join("\n");
      this.pendingData = [];
      this.pendingBytes = 0;
      return this.processPayload(payload);
    }
    if (line.startsWith(":")) return null;
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      this.pendingBytes += byteLength(value) + 1;
      if (this.pendingBytes > this.maxLineBytes) invalidUpstream("SSE event too large");
      this.pendingData.push(value);
      return null;
    }
    return null;
  }

  pushBytes(chunk: Uint8Array): string[] {
    const text = this.decoder.decode(chunk, { stream: true });
    this.buffer += text;
    const outputs: string[] = [];
    while (!this.done) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex < 0) break;
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const result = this.processLine(line);
      if (result) outputs.push(result);
    }
    if (!this.done && this.buffer.length > 0 && byteLength(this.buffer) + 1 > this.maxLineBytes) {
      invalidUpstream("SSE line too large");
    }
    return outputs;
  }

  end(): string[] {
    const outputs: string[] = [];
    if (!this.done) {
      const tail = this.decoder.decode();
      if (tail.length > 0) this.buffer += tail;
      if (this.buffer.length > 0) {
        const result = this.processLine(this.buffer);
        this.buffer = "";
        if (result) outputs.push(result);
      }
      if (!this.done && this.pendingData.length > 0) {
        const payload = this.pendingData.join("\n");
        this.pendingData = [];
        this.pendingBytes = 0;
        const result = this.processPayload(payload);
        if (result) outputs.push(result);
      }
    }
    const finalResponse = this.assembler.finish();
    if (!finalResponse) invalidUpstream("empty final response");
    outputs.push("[DONE]");
    return outputs;
  }
}

export async function transformUpstreamJsonToChat(
  upstream: Response,
  options: {
    model: string;
    family?: string;
    now?: () => number;
    onToolCalls?: (calls: unknown[]) => void;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<Response> {
  if (!contentTypeOf(upstream).includes("application/json")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  if (!upstream.body) invalidUpstream("empty body");
  if (options.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
  const reader = upstream.body.getReader();
  let timedOut = false;
  let rejectDeadline: ((reason: unknown) => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => rejectDeadline?.(new DOMException("The operation was aborted", "AbortError"));
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      rejectDeadline?.(new DOMException("The operation timed out", "TimeoutError"));
    }, options.timeoutMs);
  }
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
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
  } catch (error) {
    if (timedOut) {
      await reader.cancel().catch(() => undefined);
      throw failure("upstream_timeout", 504, "上游响应超时 upstream response timed out", { category: "upstream" });
    }
    if (options.signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new DOMException("The operation was aborted", "AbortError");
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface SsePreflightResult {
  response?: Response;
  error?: { status: number; code: string; message: string };
}

export async function preflightUpstreamSse(
  upstream: Response,
  options: TransformSseOptions,
): Promise<SsePreflightResult> {
  if (!contentTypeOf(upstream).includes("text/event-stream")) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "上游响应无效 invalid upstream response: unexpected media type",
      },
    };
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "上游响应无效 invalid upstream response: unexpected status",
      },
    };
  }
  if (!upstream.body) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "上游响应无效 invalid upstream response: empty stream",
      },
    };
  }
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const processor = new SseProcessor({ ...options, onToolCalls: undefined }, maxLineBytes);
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let pendingRead: Promise<StreamReadResult> | undefined;
  let doneSeen = false;
  let failureError: unknown;
  let readError: unknown;
  let timedOut = false;
  let preflightBytes = 0;
  let rejectDeadline: ((reason: unknown) => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => undefined);
  const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      rejectDeadline?.(new DOMException("The operation timed out", "TimeoutError"));
    }, timeoutMs);
  }
  const onAbort = () => rejectDeadline?.(new DOMException("The operation was aborted", "AbortError"));
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      const readPromise: Promise<StreamReadResult> = reader.read();
      let result: StreamReadResult;
      try {
        result = await Promise.race([readPromise, deadline]);
      } catch (error) {
        if (timedOut) {
          failureError = failure("upstream_timeout", 504, "上游流超时 upstream stream timed out", {
            category: "upstream",
          });
        } else if (options.signal?.aborted) {
          failureError = failure("cancelled", 499, "请求已取消 request cancelled", { category: "cancelled" });
        } else {
          readError = error;
        }
        break;
      }
      const { value, done } = result;
      if (done) {
        try {
          processor.end();
        } catch (error) {
          failureError = error;
        }
        doneSeen = true;
        break;
      }
      if (value) {
        chunks.push(value);
        try {
          const outputs = processor.pushBytes(value);
          if (processor.doneSeen) {
            try {
              processor.end();
            } catch (error) {
              failureError = error;
            }
            doneSeen = true;
            break;
          }
          if (outputs.length > 0) break;
          preflightBytes += value.byteLength;
          if (preflightBytes > MAX_PREFLIGHT_BYTES) {
            failureError = failure(
              "invalid_upstream_response",
              502,
              "上游响应无效 invalid upstream response: preflight stream too large",
            );
            break;
          }
        } catch (error) {
          failureError = error;
          break;
        }
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
  if (failureError) {
    await reader.cancel().catch(() => undefined);
    if (isPluginError(failureError)) {
      return {
        error: { status: failureError.status, code: failureError.code, message: failureError.message },
      };
    }
    return {
      error: { status: 502, code: "invalid_upstream_response", message: "上游响应无效 invalid upstream response" },
    };
  }
  if (readError) {
    await reader.cancel().catch(() => undefined);
    return {
      error: { status: 502, code: "upstream_stream_error", message: "上游流读取失败 upstream stream read failed" },
    };
  }
  const replay = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunks.length > 0) {
        controller.enqueue(chunks.shift() as Uint8Array);
        return;
      }
      if (doneSeen) {
        controller.close();
        return;
      }
      if (readError) {
        controller.error(readError);
        return;
      }
      try {
        let result: StreamReadResult;
        if (pendingRead) {
          const pending = pendingRead;
          pendingRead = undefined;
          result = await pending;
        } else {
          result = await reader.read();
        }
        if (result.done) {
          doneSeen = true;
          controller.close();
        } else if (result.value) {
          controller.enqueue(result.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return { response: new Response(replay, { status: upstream.status, headers: upstream.headers }) };
}

export function transformUpstreamToChatSse(upstream: Response, options: TransformSseOptions): Response {
  if (!contentTypeOf(upstream).includes("text/event-stream")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  if (!upstream.body) {
    return new Response(
      JSON.stringify({ error: { code: "invalid_upstream_response", message: "上游响应无效 invalid upstream response" } }),
      { status: 502, headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const processor = new SseProcessor(options, maxLineBytes);
  const reader = upstream.body.getReader();
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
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
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.error(error);
        } catch {
          // already closed
        }
        void reader.cancel(error).catch(() => undefined);
      };
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(failure("upstream_timeout", 504, "上游流超时 upstream stream timed out", { category: "upstream" }));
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
    },
    async pull(controller) {
      if (closed) return;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (closed) return;
          if (done) {
            const outputs = processor.end();
            for (const output of outputs) controller.enqueue(encoder.encode(`data: ${output}\n\n`));
            closed = true;
            if (timer !== undefined) clearTimeout(timer);
            if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
            controller.close();
            return;
          }
          if (value) {
            const outputs = processor.pushBytes(value);
            if (outputs.length > 0) {
              for (const output of outputs) controller.enqueue(encoder.encode(`data: ${output}\n\n`));
              if (processor.doneSeen) {
                const tailOutputs = processor.end();
                for (const output of tailOutputs) controller.enqueue(encoder.encode(`data: ${output}\n\n`));
                closed = true;
                if (timer !== undefined) clearTimeout(timer);
                if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
                controller.close();
                void reader.cancel().catch(() => undefined);
              }
              return;
            }
            if (processor.doneSeen) {
              const tailOutputs = processor.end();
              for (const output of tailOutputs) controller.enqueue(encoder.encode(`data: ${output}\n\n`));
              closed = true;
              if (timer !== undefined) clearTimeout(timer);
              if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
              controller.close();
              void reader.cancel().catch(() => undefined);
              return;
            }
          }
        }
      } catch (error) {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearTimeout(timer);
        if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
        const safeError = isPluginError(error)
          ? error
          : failure("upstream_stream_error", 502, "上游流读取失败 upstream stream failed", { category: "upstream" });
        try {
          controller.error(safeError);
        } catch {
          // already closed
        }
        void reader.cancel(safeError).catch(() => undefined);
      }
    },
    cancel(reason) {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
      return reader.cancel(reason).catch(() => undefined);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}
