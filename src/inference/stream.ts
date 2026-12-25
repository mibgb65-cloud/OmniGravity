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
  privateTools?: boolean;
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

class SseProcessor {
  private done = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";
  private lineBytes = 0;
  private skipLF = false;
  private prefixBytes = 0;
  private delivered = false;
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
      privateTools: options.privateTools,
      onToolCalls: options.onToolCalls,
    });
  }

  get doneSeen(): boolean {
    return this.done;
  }

  private processPayload(payload: string): string | null {
    if (!payload.trim()) return null;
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

  // 每次仅解析到下一条可交付事件；换行位置和字节预算不依赖网络分片。
  *pushBytes(chunk: Uint8Array): Generator<string> {
    let start = 0;
    for (let i = 0; i <= chunk.length && !this.done; i++) {
      const byte = chunk[i];
      if (i < chunk.length && this.skipLF) {
        this.skipLF = false;
        if (byte === 10) { start = i + 1; continue; }
      }
      if (i < chunk.length && byte !== 10 && byte !== 13) continue;
      this.lineBytes += i - start;
      if (this.lineBytes + 1 > this.maxLineBytes) invalidUpstream("SSE line too large");
      this.buffer += this.decoder.decode(chunk.subarray(start, i), { stream: i === chunk.length });
      if (i === chunk.length) {
        if (!this.delivered && this.lineBytes > 5 && !this.buffer.startsWith("data:") &&
            this.prefixBytes + this.lineBytes > MAX_PREFLIGHT_BYTES) invalidUpstream("SSE prefix too large");
        break;
      }
      this.skipLF = byte === 13;
      start = i + 1;
      const data = this.buffer.startsWith("data:");
      const pending = this.pendingBytes;
      const result = this.processLine(this.buffer);
      if (!this.delivered && !result && !data) {
        this.prefixBytes += this.lineBytes + 1 + (this.buffer === "" ? pending : 0);
        if (this.prefixBytes > MAX_PREFLIGHT_BYTES) invalidUpstream("SSE prefix too large");
      }
      this.buffer = "";
      this.lineBytes = 0;
      if (result) { this.delivered = true; yield result; }
    }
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
    privateTools?: boolean;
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
      privateTools: options.privateTools,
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
  // 第一段通过后继续消费同一个转换器，避免重读首帧和重复提交工具签名。
  const transformed = transformUpstreamToChatSse(upstream, options);
  const reader = transformed.body!.getReader();
  try {
    const first = await reader.read();
    if (first.done) invalidUpstream("empty stream");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(first.value); },
      async pull(controller) {
        const result = await reader.read();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      },
      cancel(reason) { return reader.cancel(reason); },
    }, { highWaterMark: 0 });
    return { response: new Response(stream, { headers: transformed.headers }) };
  } catch (error) {
    if (isPluginError(error)) return { error };
    return { error: { status: 502, code: "upstream_stream_error", message: "上游流读取失败" } };
  }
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
  let pending: Generator<string> | undefined;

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
          const next = pending?.next();
          if (next && !next.done) {
            controller.enqueue(encoder.encode(`data: ${next.value}\n\n`));
            return;
          }
          pending = undefined;
          const { value, done } = processor.doneSeen ? { done: true, value: undefined } : await reader.read();
          if (closed) return;
          if (done) {
            if (processor.doneSeen) void reader.cancel().catch(() => undefined);
            const outputs = processor.end();
            for (const output of outputs) controller.enqueue(encoder.encode(`data: ${output}\n\n`));
            closed = true;
            if (timer !== undefined) clearTimeout(timer);
            if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
            controller.close();
            return;
          }
          if (value) pending = processor.pushBytes(value);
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
