import { failure } from "../errors";
import type { ToolCallInput } from "./tools";

export interface ChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: unknown[];
  };
  finish_reason: string;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: Record<string, unknown>;
}

export interface ParseResponseOptions {
  model: string;
  family?: string;
  now?: number;
  privateTools?: boolean;
  onToolCalls?: (calls: ToolCallInput[]) => void;
}

export interface ResponseAssemblerOptions {
  model: string;
  family?: string;
  now?: () => number;
  id?: string;
  maxTextBytes?: number;
  maxCalls?: number;
  privateTools?: boolean;
  onToolCalls?: (calls: unknown[]) => void;
}

export interface ResponseAssembler {
  accept(data: unknown): Record<string, unknown> | null;
  finish(): ChatCompletionResponse;
}

const MAX_COUNT = 1e12;
const DEFAULT_MAX_TEXT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CALLS = 128;
let generatedIdCounter = 0;

function invalid(message: string): never {
  throw failure("invalid_upstream_response", 502, `上游响应无效 invalid upstream response: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nextId(prefix = "chatcmpl"): string {
  generatedIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${generatedIdCounter}`;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function validateCount(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_COUNT) {
    invalid(`invalid ${name} count`);
  }
  return value;
}

export function chatUsage(
  input: number,
  output: number,
  thinking: number,
  total: number,
  cached: number | null | undefined,
): Record<string, unknown> {
  const prompt = validateCount(input, "prompt");
  const candidate = validateCount(output, "output");
  const thought = validateCount(thinking, "thinking");
  const totalTokens = validateCount(total, "total");
  const completion = candidate + thought;
  if (completion > MAX_COUNT) invalid("completion count too large");
  const usage: Record<string, unknown> = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: totalTokens,
  };
  if (cached !== null && cached !== undefined) {
    const cachedTokens = validateCount(cached, "cached");
    if (cachedTokens <= prompt) {
      usage.prompt_tokens_details = { cached_tokens: cachedTokens };
    }
  }
  return usage;
}

function mapUsageMetadata(meta: unknown): Record<string, unknown> | undefined {
  if (meta === undefined || meta === null) return undefined;
  if (!isPlainObject(meta)) invalid("usageMetadata is not an object");
  const read = (key: string): number => {
    const value = meta[key];
    if (value === undefined || value === null) return 0;
    if (typeof value !== "number") invalid(`invalid usage field ${key}`);
    return value;
  };
  const prompt = read("promptTokenCount");
  const candidates = read("candidatesTokenCount");
  const thoughts = read("thoughtsTokenCount");
  const rawTotal = meta.totalTokenCount;
  const total = rawTotal === undefined || rawTotal === null ? prompt + candidates + thoughts : read("totalTokenCount");
  const cachedRaw = meta.cachedContentTokenCount;
  const cached = cachedRaw === undefined || cachedRaw === null ? undefined : cachedRaw;
  if (cached !== undefined && typeof cached !== "number") invalid("invalid cachedContentTokenCount");
  return chatUsage(prompt, candidates, thoughts, total, cached as number | null | undefined);
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean, model: string, family?: string): string {
  if (typeof raw !== "string" || raw.length === 0) invalid("missing finishReason");
  switch (raw) {
    case "STOP":
      return hasToolCalls ? "tool_calls" : "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    case "OTHER": {
      const isClaude = family === "claude" || model.startsWith("claude-");
      if (isClaude && hasToolCalls) return "tool_calls";
      invalid("OTHER finishReason not accepted");
      break;
    }
    default:
      invalid("unknown finishReason");
  }
  invalid("unknown finishReason");
}

interface BuiltCall {
  call: Record<string, unknown>;
  info: ToolCallInput;
  index: number;
}

interface AccumulatorState {
  text: string;
  textBytes: number;
  maxTextBytes: number;
  maxCalls: number;
  calls: BuiltCall[];
  seenIds: Set<string>;
  privateTools?: boolean;
  callCounter: number;
  pendingSignature?: string;
  model: string;
}

function assignCallId(state: AccumulatorState, rawId: unknown): string {
  if (typeof rawId === "string" && rawId.length > 0 && !state.seenIds.has(rawId)) return rawId;
  let candidate: string;
  do {
    state.callCounter += 1;
    candidate = `call_auto_${state.callCounter}`;
  } while (state.seenIds.has(candidate));
  return candidate;
}

function processPart(state: AccumulatorState, part: unknown, delta: { text: string; calls: BuiltCall[] }): void {
  if (!isPlainObject(part)) invalid("part is not an object");
  if (
    part.inlineData !== undefined ||
    part.fileData !== undefined ||
    part.executableCode !== undefined ||
    part.codeExecutionResult !== undefined
  ) {
    invalid("unsupported output content");
  }
  if (part.functionCall !== undefined) {
    const rawCall = part.functionCall;
    if (!isPlainObject(rawCall)) invalid("functionCall is not an object");
    const name = rawCall.name;
    if (typeof name !== "string" || name.length === 0) invalid("functionCall name missing");
    const rawArgs = rawCall.args;
    if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) invalid("functionCall args is not an object");
    const args: Record<string, unknown> = isPlainObject(rawArgs) ? rawArgs : {};
    if (state.calls.length + 1 > state.maxCalls) invalid("too many tool calls");
    // 原生网关的会话标签本身不是认证凭证，工具 ID 另用不可预测的随机值。
    const id = state.privateTools ? `call_${crypto.randomUUID()}` : assignCallId(state, rawCall.id);
    const signature =
      typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0
        ? part.thoughtSignature
        : state.pendingSignature;
    if (signature !== undefined) state.pendingSignature = undefined;
    const call: Record<string, unknown> = {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    };
    if (!state.privateTools && signature !== undefined) {
      call.extra_content = { google: { thought_signature: signature } };
    }
    const info: ToolCallInput = {
      id,
      name,
      arguments: JSON.stringify(args),
      args,
      ...(signature !== undefined ? { signature } : {}),
    };
    state.seenIds.add(id);
    const built: BuiltCall = { call, info, index: state.calls.length };
    state.calls.push(built);
    delta.calls.push(built);
    return;
  }
  if (typeof part.text === "string") {
    if (part.thought === true) return;
    const text = part.text;
    if (text.length > 0) {
      state.text += text;
      state.textBytes += byteLength(text);
      if (state.textBytes > state.maxTextBytes) invalid("cumulative text too large");
      delta.text += text;
    }
    return;
  }
  if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) {
    state.pendingSignature = part.thoughtSignature;
    return;
  }
  invalid("unsupported part content");
}

function finalizePendingSignature(state: AccumulatorState): void {
  if (!state.pendingSignature) return;
  for (let index = state.calls.length - 1; index >= 0; index -= 1) {
    const built = state.calls[index];
    if (built.info.signature === undefined) {
      built.info.signature = state.pendingSignature;
      if (!state.privateTools) built.call.extra_content = { google: { thought_signature: state.pendingSignature } };
      break;
    }
  }
  state.pendingSignature = undefined;
}

function extractInner(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) invalid("response is not an object");
  if (raw.error !== undefined) invalid("embedded error");
  const inner = raw.response !== undefined ? raw.response : raw;
  if (!isPlainObject(inner)) invalid("response payload is not an object");
  if (inner.error !== undefined) invalid("embedded error");
  return inner;
}

export function parseGenerateResponse(raw: unknown, options: ParseResponseOptions): ChatCompletionResponse {
  const inner = extractInner(raw);
  const candidates = inner.candidates;
  if (!Array.isArray(candidates)) invalid("candidates missing");
  if (candidates.length !== 1) invalid("expected exactly one candidate");
  const candidate = candidates[0];
  if (!isPlainObject(candidate)) invalid("candidate is not an object");
  const content = candidate.content;
  if (content !== undefined && !isPlainObject(content)) invalid("candidate content is not an object");
  const parts = isPlainObject(content) ? content.parts : undefined;
  if (parts !== undefined && !Array.isArray(parts)) invalid("candidate parts is not an array");
  const state: AccumulatorState = {
    text: "",
    textBytes: 0,
    maxTextBytes: DEFAULT_MAX_TEXT_BYTES,
    maxCalls: DEFAULT_MAX_CALLS,
    calls: [],
    seenIds: new Set(),
    privateTools: options.privateTools,
    callCounter: 0,
    model: options.model,
  };
  const delta = { text: "", calls: [] as BuiltCall[] };
  for (const part of (parts as unknown[] | undefined) ?? []) {
    processPart(state, part, delta);
  }
  finalizePendingSignature(state);
  const hasCalls = state.calls.length > 0;
  const finishReason = mapFinishReason(candidate.finishReason, hasCalls, options.model, options.family);
  const usage = mapUsageMetadata(inner.usageMetadata);
  const responseId = typeof inner.responseId === "string" && inner.responseId.length > 0 ? inner.responseId : nextId();
  const now = options.now ?? Date.now();
  const toolCalls = state.calls.map((item) => item.call);
  const response: ChatCompletionResponse = {
    id: responseId,
    object: "chat.completion",
    created: Math.floor(now / 1000),
    model: options.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: hasCalls ? (state.text.length > 0 ? state.text : null) : state.text,
          ...(hasCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
  if (options.onToolCalls && state.calls.length > 0) {
    options.onToolCalls(state.calls.map((item) => item.info));
  }
  return response;
}

export function createResponseAssembler(options: ResponseAssemblerOptions): ResponseAssembler {
  const now = options.now ?? (() => Date.now());
  const id = options.id ?? nextId();
  const created = Math.floor(now() / 1000);
  const state: AccumulatorState = {
    text: "",
    textBytes: 0,
    maxTextBytes: options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
    maxCalls: options.maxCalls ?? DEFAULT_MAX_CALLS,
    calls: [],
    seenIds: new Set(),
    privateTools: options.privateTools,
    callCounter: 0,
    model: options.model,
  };
  let responseId: string | undefined;
  let finishRaw: string | undefined;
  let finishMapped: string | undefined;
  let finishEmitted = false;
  let usage: Record<string, unknown> | undefined;
  let emittedAny = false;

  return {
    accept(data: unknown): Record<string, unknown> | null {
      const inner = extractInner(data);
      if (typeof inner.responseId === "string" && inner.responseId.length > 0 && responseId === undefined) {
        responseId = inner.responseId;
      }
      let deltaText = "";
      const newCalls: BuiltCall[] = [];
      let hasFinishInFrame = false;
      if (inner.candidates !== undefined) {
        if (!Array.isArray(inner.candidates)) invalid("candidates is not an array");
        if (inner.candidates.length > 1) invalid("expected exactly one candidate");
        if (inner.candidates.length === 1) {
          const candidate = inner.candidates[0];
          if (!isPlainObject(candidate)) invalid("candidate is not an object");
          const content = candidate.content;
          if (content !== undefined && !isPlainObject(content)) invalid("candidate content is not an object");
          const parts = isPlainObject(content) ? content.parts : undefined;
          if (parts !== undefined && !Array.isArray(parts)) invalid("candidate parts is not an array");
          const delta = { text: "", calls: [] as BuiltCall[] };
          for (const part of (parts as unknown[] | undefined) ?? []) {
            processPart(state, part, delta);
          }
          deltaText = delta.text;
          newCalls.push(...delta.calls);
          if (candidate.finishReason !== undefined) {
            finalizePendingSignature(state);
            finishRaw = String(candidate.finishReason);
            finishMapped = mapFinishReason(finishRaw, state.calls.length > 0, options.model, options.family);
            hasFinishInFrame = true;
          }
        }
      }
      let usageInFrame = false;
      if (inner.usageMetadata !== undefined) {
        usage = mapUsageMetadata(inner.usageMetadata);
        usageInFrame = true;
      }
      if (newCalls.length > 0 && options.onToolCalls) {
        // tool calls are remembered only after a successful terminal frame
      }
      const hasDelta = deltaText.length > 0 || newCalls.length > 0;
      const shouldEmitFinish = hasFinishInFrame && !finishEmitted;
      if (shouldEmitFinish) finishEmitted = true;
      if (!hasDelta && !shouldEmitFinish && !usageInFrame) return null;
      const delta: Record<string, unknown> = {};
      if (!emittedAny) delta.role = "assistant";
      if (deltaText.length > 0) delta.content = deltaText;
      if (newCalls.length > 0) {
        delta.tool_calls = newCalls.map((item) => ({ ...item.call, index: item.index }));
      }
      emittedAny = true;
      const choice: Record<string, unknown> = {
        index: 0,
        delta,
        ...(shouldEmitFinish ? { finish_reason: finishMapped ?? null } : {}),
      };
      const chunk: Record<string, unknown> = {
        id,
        object: "chat.completion.chunk",
        created,
        model: options.model,
        choices: [choice],
      };
      if (usageInFrame && usage) chunk.usage = usage;
      return chunk;
    },

    finish(): ChatCompletionResponse {
      if (finishRaw === undefined || finishMapped === undefined) invalid("missing finishReason at EOF");
      if (state.calls.length > 0 && options.onToolCalls) {
        options.onToolCalls(state.calls.map((item) => item.info));
      }
      const hasCalls = state.calls.length > 0;
      return {
        id: responseId ?? id,
        object: "chat.completion",
        created,
        model: options.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: hasCalls ? (state.text.length > 0 ? state.text : null) : state.text,
              ...(hasCalls ? { tool_calls: state.calls.map((item) => item.call) } : {}),
            },
            finish_reason: finishMapped,
          },
        ],
        ...(usage ? { usage } : {}),
      };
    },
  };
}
