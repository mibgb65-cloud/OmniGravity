import { createHash, randomBytes } from "node:crypto";
import { FIXED_ENDPOINTS } from "../config";
import { failure } from "../errors";
import { KNOWN_EFFORTS } from "../models/naming";
import type { ChatCompletionRequest, ChatMessage, ChatTool } from "../types";
import type { SignatureStore, ToolContinuationState } from "./tools";
import { signatureConversationKey } from "./tools";

export interface BuildRequestInput {
  request: ChatCompletionRequest;
  upstreamModel: string;
  project: string;
  stream: boolean;
  effort?: string;
  accountKey?: string;
  signatures?: SignatureStore;
  continuation?: ToolContinuationState;
  now?: number;
  sessionKey?: string;
  antigravityCompat?: boolean;
}

export interface UpstreamGenerateRequest {
  endpoint: string;
  body: string;
  envelope: Record<string, unknown>;
  systemText?: string;
}

const ALLOWED_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const ALLOWED_REQUEST_KEYS = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "stream",
  "stream_options",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "n",
  "user",
  "parallel_tool_calls",
  "reasoning_effort",
  "project",
]);

const SKIP_SIGNATURE = "skip_thought_signature_validator";
const INTERRUPTED_TOOL_NOTE = "[The result of this tool call is unavailable: the turn was interrupted.]";
const CONTINUED_PROMPT = "[Continuing from previous AI thoughts...]";
const MODEL_LAST_PROMPT = "Continue.";
const MAX_REPAIRED_MESSAGES = 2000;
const COMPAT_CONVERSATION_KEY = "antigravity";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function badRequest(message: string, code = "invalid_request"): never {
  throw failure(code, 400, message);
}

function validateContentBlocks(content: unknown, role: string): void {
  if (content === undefined || content === null) {
    if (role !== "assistant") badRequest("消息内容缺失 invalid message content");
    return;
  }
  if (typeof content === "string") return;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isPlainObject(block)) badRequest("内容块无效 invalid content block");
      if (block.type !== "text") {
        badRequest("不支持的内容块 unsupported content block", "unsupported_content");
      }
      if (typeof block.text !== "string") badRequest("文本内容块无效 invalid text block");
    }
    return;
  }
  badRequest("消息内容类型无效 invalid message content type");
}

const JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function validateSchemaType(type: unknown): void {
  if (typeof type === "string") {
    if (!JSON_SCHEMA_TYPES.has(type)) badRequest("schema type 无效 invalid schema", "invalid_tool");
    return;
  }
  if (Array.isArray(type)) {
    if (type.length === 0 || type.some((item) => typeof item !== "string" || !JSON_SCHEMA_TYPES.has(item))) {
      badRequest("schema type 无效 invalid schema", "invalid_tool");
    }
    return;
  }
  badRequest("schema type 无效 invalid schema", "invalid_tool");
}

function validateSchema(schema: unknown): void {
  if (!isPlainObject(schema)) badRequest("工具参数 schema 无效 invalid tool schema", "invalid_tool");
  if (schema.type !== undefined) validateSchemaType(schema.type);
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) badRequest("schema properties 无效 invalid schema", "invalid_tool");
    for (const property of Object.values(schema.properties)) validateSchema(property);
  }
  if (schema.items !== undefined) validateSchema(schema.items);
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== "string")) {
      badRequest("schema required 无效 invalid schema", "invalid_tool");
    }
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean" &&
    !isPlainObject(schema.additionalProperties)
  ) {
    badRequest("schema additionalProperties 无效 invalid schema", "invalid_tool");
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    badRequest("schema enum 无效 invalid schema", "invalid_tool");
  }
}

function validateTool(tool: unknown): void {
  if (!isPlainObject(tool)) badRequest("工具定义无效 invalid tool definition", "invalid_tool");
  if (tool.type !== "function") badRequest("仅支持 function 工具 invalid tool type", "invalid_tool");
  const fn = tool.function;
  if (!isPlainObject(fn)) badRequest("工具函数定义无效 invalid tool function", "invalid_tool");
  if (typeof fn.name !== "string" || fn.name.length === 0) {
    badRequest("工具名称无效 invalid tool name", "invalid_tool");
  }
  if (fn.description !== undefined && typeof fn.description !== "string") {
    badRequest("工具描述无效 invalid tool description", "invalid_tool");
  }
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") {
    badRequest("工具 strict 参数无效 invalid tool strict", "invalid_tool");
  }
  if (fn.parameters !== undefined) {
    if (!isPlainObject(fn.parameters)) {
      badRequest("工具参数 schema 必须是对象 invalid tool schema", "invalid_tool");
    }
    if (fn.parameters.type !== undefined && fn.parameters.type !== "object") {
      badRequest("工具参数 schema 必须是 object 类型 invalid tool schema", "invalid_tool");
    }
    validateSchema(fn.parameters);
  }
}

function validateStop(stop: unknown): void {
  const check = (value: unknown): void => {
    if (typeof value !== "string" || value.length === 0 || value.length > 256) {
      badRequest("stop 参数无效 invalid stop");
    }
  };
  if (typeof stop === "string") {
    check(stop);
    return;
  }
  if (Array.isArray(stop)) {
    if (stop.length === 0 || stop.length > 5) badRequest("stop 数量无效 invalid stop count");
    for (const item of stop) check(item);
    return;
  }
  badRequest("stop 参数无效 invalid stop");
}

export function validateChatRequest(request: ChatCompletionRequest): void {
  if (!isPlainObject(request)) badRequest("请求必须是对象 invalid request");
  if (typeof request.model !== "string" || request.model.length === 0) badRequest("缺少模型 model");
  if (!Array.isArray(request.messages)) badRequest("缺少消息 messages");
  if (request.messages.length === 0) badRequest("消息列表为空 empty messages");
  if (request.messages.length > 1000) badRequest("消息数量超过上限 too many messages");
  if (request.stream !== undefined && typeof request.stream !== "boolean") badRequest("stream 参数无效 invalid stream");

  for (const rawMessage of request.messages) {
    if (!isPlainObject(rawMessage)) badRequest("消息格式无效 invalid message");
    const role = rawMessage.role;
    if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) badRequest("角色非法 invalid role");
    validateContentBlocks(rawMessage.content, role);
    if (role === "tool") {
      if (typeof rawMessage.tool_call_id !== "string" || rawMessage.tool_call_id.length === 0) {
        badRequest("工具结果缺少 tool_call_id");
      }
    }
    if (rawMessage.tool_calls !== undefined) {
      if (!Array.isArray(rawMessage.tool_calls)) badRequest("tool_calls 格式无效 invalid tool_calls");
      for (const rawCall of rawMessage.tool_calls) {
        if (!isPlainObject(rawCall)) badRequest("工具调用无效 invalid tool call");
        if (rawCall.type !== undefined && rawCall.type !== "function") {
          badRequest("工具调用类型无效 invalid tool call", "invalid_tool");
        }
        const fn = rawCall.function;
        if (!isPlainObject(fn)) badRequest("工具调用函数无效 invalid tool call", "invalid_tool");
        if (typeof fn.name !== "string" || fn.name.length === 0) {
          badRequest("工具调用名称无效 invalid tool call", "invalid_tool");
        }
        if (typeof fn.arguments !== "string") {
          badRequest("工具调用参数必须是字符串 invalid tool call", "invalid_tool");
        }
      }
    }
  }

  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) badRequest("tools 格式无效 invalid tools", "invalid_tool");
    if (request.tools.length > 128) badRequest("工具数量超过上限 too many tools");
    const names = new Set<string>();
    for (const tool of request.tools) {
      validateTool(tool);
      const name = (tool as ChatTool).function.name;
      if (names.has(name)) badRequest("工具名称重复 duplicate tool name", "invalid_tool");
      names.add(name);
    }
  }

  if (request.tool_choice !== undefined) {
    const choice = request.tool_choice;
    if (typeof choice === "string") {
      if (!["auto", "none", "required"].includes(choice)) {
        badRequest("tool_choice 无效 invalid tool_choice", "invalid_tool");
      }
    } else if (isPlainObject(choice)) {
      if (choice.type !== "function") badRequest("tool_choice 类型无效 invalid tool_choice", "invalid_tool");
      const fn = choice.function;
      if (!isPlainObject(fn) || typeof fn.name !== "string" || fn.name.length === 0) {
        badRequest("tool_choice 函数无效 invalid tool_choice", "invalid_tool");
      }
    } else {
      badRequest("tool_choice 格式无效 invalid tool_choice", "invalid_tool");
    }
    if (!Array.isArray(request.tools) || request.tools.length === 0) {
      badRequest("tool_choice 需要已声明工具 invalid tool_choice", "invalid_tool");
    }
  }

  const record = request as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && !ALLOWED_REQUEST_KEYS.has(key)) {
      badRequest(`不支持的参数 unsupported parameter: ${key}`, "unsupported_parameter");
    }
  }
  if (record.n !== undefined && record.n !== null && record.n !== 1) {
    badRequest("不支持的参数 unsupported parameter: n", "unsupported_parameter");
  }
  if (record.parallel_tool_calls !== undefined && record.parallel_tool_calls !== null && record.parallel_tool_calls !== true) {
    badRequest("不支持的参数 unsupported_content: parallel_tool_calls", "unsupported_content");
  }
  // Magpie 的 Chat 转换器会要求流式用量；不把控制字段透传给 Google。
  if (record.stream_options !== undefined) {
    const options = record.stream_options;
    if (record.stream !== true || !isPlainObject(options) || options.include_usage !== true || Object.keys(options).length !== 1) {
      badRequest("stream_options 参数无效 invalid stream_options");
    }
  }
  if (record.temperature !== undefined) {
    const value = record.temperature;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2) {
      badRequest("temperature 超出范围 invalid temperature");
    }
  }
  if (record.top_p !== undefined && record.top_p !== null) {
    const value = record.top_p;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      badRequest("top_p 超出范围 invalid top_p");
    }
  }
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = record[key];
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 1_000_000)
    ) {
      badRequest(`${key} 超出范围 invalid ${key}`);
    }
  }
  if (
    typeof record.max_tokens === "number" &&
    typeof record.max_completion_tokens === "number" &&
    record.max_tokens !== record.max_completion_tokens
  ) {
    badRequest("max_tokens 与 max_completion_tokens 冲突 invalid token limit");
  }
  if (record.stop !== undefined) validateStop(record.stop);
  if (record.reasoning_effort !== undefined && record.reasoning_effort !== null && typeof record.reasoning_effort !== "string") {
    badRequest("reasoning_effort 无效 invalid reasoning_effort");
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (isPlainObject(block) && typeof block.text === "string" ? block.text : ""))
      .join("");
  }
  return "";
}

function parseArguments(argumentsText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText.length > 0 ? argumentsText : "{}");
  } catch {
    badRequest("工具调用参数不是合法 JSON invalid tool arguments", "invalid_tool");
  }
  if (!isPlainObject(parsed)) badRequest("工具调用参数必须是对象 invalid tool arguments", "invalid_tool");
  return parsed;
}

function inlineSignature(call: unknown): string | undefined {
  if (!isPlainObject(call)) return undefined;
  const extra = call.extra_content;
  if (!isPlainObject(extra)) return undefined;
  const google = extra.google;
  if (!isPlainObject(google)) return undefined;
  const signature = google.thought_signature;
  return typeof signature === "string" && signature.length > 0 ? signature : undefined;
}

function sessionIdFor(firstUser: string): string {
  if (firstUser.length === 0) {
    return `-${(randomBytes(8).readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`;
  }
  const digest = createHash("sha256").update(firstUser).digest();
  return `-${(digest.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`;
}

type ModelFamily = "gemini" | "claude" | "gpt-oss" | "other";

function modelFamilyOf(model: string): ModelFamily {
  const name = model.toLowerCase();
  if (name.startsWith("gemini-")) return "gemini";
  if (name.startsWith("claude-")) return "claude";
  if (name.startsWith("gpt-oss")) return "gpt-oss";
  return "other";
}

function generationOf(model: string): number {
  const name = model.toLowerCase();
  // 目录同时使用 gemini-helium 和 gemini-4-helium；两者只接受档位，不接受 2.5 的预算。
  if (/^gemini-helium(?:-|$)/.test(name)) return 4;
  const index = name.indexOf("gemini-");
  if (index < 0) return 0;
  const rest = name.slice(index + "gemini-".length);
  let end = 0;
  while (end < rest.length) {
    const code = rest.charCodeAt(end);
    if (code < 48 || code > 57) break;
    end += 1;
  }
  if (end === 0) return 0;
  return Number(rest.slice(0, end));
}

function effortSuffixOf(model: string): string | undefined {
  const lower = model.toLowerCase();
  const tieredIndex = lower.indexOf("-tiered");
  if (tieredIndex > 0) {
    const after = lower.slice(tieredIndex + "-tiered".length);
    if (after.startsWith("-") && KNOWN_EFFORTS.has(after.slice(1))) return after.slice(1);
    const before = lower.slice(0, tieredIndex);
    const last = before.lastIndexOf("-");
    if (last > 0 && KNOWN_EFFORTS.has(before.slice(last + 1))) return before.slice(last + 1);
    return undefined;
  }
  const last = lower.lastIndexOf("-");
  if (last > 0 && KNOWN_EFFORTS.has(lower.slice(last + 1))) return lower.slice(last + 1);
  return undefined;
}

const THINKING_BUDGETS: Record<string, number> = {
  low: 4096,
  medium: 10000,
  high: 24000,
  xhigh: 32000,
  max: 32000,
};
const DEFAULT_THINKING_BUDGET = 10000;

function budgetOf(effort: string): number {
  return THINKING_BUDGETS[effort.trim().toLowerCase()] ?? DEFAULT_THINKING_BUDGET;
}

function levelOf(effort: string, model: string): string {
  const name = model.toLowerCase();
  switch (effort.trim().toLowerCase()) {
    case "minimal":
    case "none":
    case "low":
      return "low";
    case "medium":
      return name.includes("flash") || generationOf(model) > 3 ? "medium" : "high";
    case "xhigh":
      return "xhigh";
    default:
      return "high";
  }
}

function thinkingOptions(
  effort: string,
  model: string,
  family: ModelFamily,
  maxTokens: number,
): Record<string, unknown> | undefined {
  const level = effort.trim().toLowerCase();
  if (family === "gpt-oss") return undefined;
  if (family === "claude" && !model.toLowerCase().includes("thinking")) return undefined;
  if (level.length === 0 && family !== "claude") return undefined;
  const config: Record<string, unknown> = { includeThoughts: true };
  if (generationOf(model) >= 3 || model.toLowerCase().startsWith("gemini-pro-agent")) {
    if (level.length > 0) config.thinkingLevel = levelOf(level, model);
    return config;
  }
  let budget = budgetOf(level);
  if (family === "claude" && maxTokens > 0 && budget >= maxTokens) {
    budget = maxTokens - 1;
    if (budget < 1024) return undefined;
  }
  config.thinkingBudget = budget;
  return config;
}

function repairMessages(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set<string>();
  const declared = new Set<string>();
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of toolCalls) {
        const id = typeof call?.id === "string" ? call.id : "";
        if (id.length > 0) {
          declared.add(id);
          answered.delete(id);
        }
      }
    } else if (message.role === "tool") {
      const id = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      if (!declared.has(id)) badRequest("工具结果缺少对应调用 invalid orphan tool result");
      if (answered.has(id)) continue;
      answered.add(id);
    }
    out.push(message);
  }
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const call of toolCalls) {
      const id = typeof call?.id === "string" ? call.id : "";
      if (id.length === 0 || answered.has(id)) continue;
      out.push({ role: "tool", tool_call_id: id, content: INTERRUPTED_TOOL_NOTE });
      answered.add(id);
    }
  }
  let first = -1;
  let last = -1;
  for (let index = 0; index < out.length; index += 1) {
    const role = out[index].role;
    if (role === "system" || role === "developer") continue;
    if (first < 0) first = index;
    last = index;
  }
  if (first < 0) badRequest("缺少消息 invalid request");
  if (out[first]!.role === "assistant") {
    out.unshift({ role: "user", content: CONTINUED_PROMPT });
    last += 1;
  }
  const lastMessage = out[last];
  if (
    lastMessage?.role === "assistant" &&
    !(Array.isArray(lastMessage.tool_calls) && lastMessage.tool_calls.length > 0)
  ) {
    out.push({ role: "user", content: MODEL_LAST_PROMPT });
  }
  if (out.length > MAX_REPAIRED_MESSAGES) badRequest("消息数量超过上限 too many messages");
  return out;
}

function hasResponsePart(parts: Array<Record<string, unknown>>): boolean {
  return parts.some((part) => part.functionResponse !== undefined);
}

function mergeTurns(contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>): void {
  const out: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  for (const content of contents) {
    const previous = out[out.length - 1];
    if (
      previous &&
      previous.role === content.role &&
      !hasResponsePart(previous.parts) &&
      !hasResponsePart(content.parts)
    ) {
      previous.parts.push(...content.parts);
    } else {
      out.push(content);
    }
  }
  contents.length = 0;
  contents.push(...out);
}

export function buildGenerateRequest(input: BuildRequestInput): UpstreamGenerateRequest {
  const request = input.request;
  validateChatRequest(request);
  if (typeof input.upstreamModel !== "string" || input.upstreamModel.length === 0) badRequest("缺少上游模型 invalid model");
  if (typeof input.project !== "string" || input.project.length === 0) badRequest("缺少项目 invalid project");
  const compat = input.antigravityCompat === true;
  const family = modelFamilyOf(input.upstreamModel);
  const messages = compat ? repairMessages(request.messages) : request.messages;

  const tools = Array.isArray(request.tools) ? request.tools : [];
  const toolNames = new Set(tools.map((tool) => tool.function.name));
  const declarations = tools.map((tool) => {
    if (tool.function.strict === true) {
      badRequest("不支持的参数 unsupported_content: strict", "unsupported_content");
    }
    if (tool.function.name.length > 128) badRequest("工具名称过长 invalid tool name", "invalid_tool");
    if (tool.function.description !== undefined && tool.function.description.length > 65536) {
      badRequest("工具描述过长 invalid tool description", "invalid_tool");
    }
    const declaration: Record<string, unknown> = { name: tool.function.name };
    if (tool.function.description !== undefined) declaration.description = tool.function.description;
    const parameters = tool.function.parameters ?? { type: "object", properties: {} };
    if (family === "gemini") declaration.parametersJsonSchema = parameters;
    else declaration.parameters = parameters;
    return declaration;
  });

  let toolConfig: Record<string, unknown> | undefined;
  if (request.tool_choice !== undefined) {
    const choice = request.tool_choice;
    if (choice === "auto") {
      toolConfig = { functionCallingConfig: { mode: family === "claude" ? "VALIDATED" : "AUTO" } };
    } else if (choice === "none") {
      toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (choice === "required") {
      toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else if (isPlainObject(choice)) {
      const fn = choice.function as Record<string, unknown>;
      const name = fn.name as string;
      if (!toolNames.has(name)) badRequest("tool_choice 引用了未声明的函数 invalid tool choice", "invalid_tool");
      toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
    }
  }

  const systemParts: string[] = [];
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const answered = new Set<string>();
  let toolGroupIndex: number | null = null;
  let firstUserText = "";
  const now = input.now ?? Date.now();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex] as ChatMessage;
    if (message.role === "system" || message.role === "developer") {
      const text = contentText(message.content);
      if (text.length > 0) systemParts.push(text);
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "user") {
      const text = contentText(message.content);
      if (firstUserText.length === 0) firstUserText = text;
      if (compat && text.length === 0) badRequest("消息内容为空 invalid message content", "unsupported_content");
      contents.push({ role: "user", parts: [{ text }] });
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      const text = contentText(message.content);
      if (text.length > 0) parts.push({ text });
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const conversationKey = compat
        ? COMPAT_CONVERSATION_KEY
        : signatureConversationKey(input.sessionKey, messages, messageIndex);
      for (const rawCall of toolCalls) {
        const id = rawCall.id;
        if (typeof id !== "string" || id.length === 0) badRequest("工具调用缺少 ID invalid tool call id", "invalid_tool");
        if (calls.has(id)) badRequest("工具调用 ID 重复 invalid duplicate tool call id", "invalid_tool");
        const name = rawCall.function.name;
        const argumentsText = rawCall.function.arguments;
        const args = parseArguments(argumentsText);
        calls.set(id, { name, args });
        const inline = inlineSignature(rawCall);
        let signature: string | undefined;
        if (compat) {
          signature = inline;
          if (signature === undefined && input.signatures) {
            signature = input.signatures.resolve(
              input.accountKey ?? "",
              input.upstreamModel,
              { id, name, arguments: argumentsText, args },
              now,
              conversationKey,
            );
          }
        } else if (input.signatures) {
          if (!input.sessionKey) badRequest("缺少可信会话 invalid tool signature session");
          signature = input.signatures.resolve(
            input.accountKey ?? "",
            input.upstreamModel,
            { id, name, arguments: argumentsText, args },
            now,
            conversationKey,
          );
          if (signature === undefined) {
            badRequest("工具调用签名无法安全续接 invalid tool signature continuation");
          }
          if (inline !== undefined && inline !== signature) {
            badRequest("工具调用签名冲突 invalid tool signature conflict");
          }
        } else {
          signature = inline;
        }
        const part: Record<string, unknown> = {
          functionCall: { id, name, args },
        };
        if (signature !== undefined) part.thoughtSignature = signature;
        parts.push(part);
      }
      if (compat) {
        const callParts = parts.filter((part) => part.functionCall !== undefined);
        const signed = parts.some(
          (part) => typeof part.thoughtSignature === "string" && (part.thoughtSignature as string).length > 0,
        );
        if (callParts.length > 0 && !signed) {
          for (const part of callParts) part.thoughtSignature = SKIP_SIGNATURE;
        }
      }
      if (parts.length > 0) {
        contents.push({ role: "model", parts });
      } else if (compat) {
        badRequest("消息内容为空 invalid message content", "unsupported_content");
      }
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "tool") {
      const id = message.tool_call_id as string;
      const call = calls.get(id);
      if (!call) badRequest("工具结果缺少对应调用 invalid orphan tool result");
      if (answered.has(id)) {
        if (compat) continue;
        badRequest("工具结果重复 invalid duplicate tool result");
      }
      answered.add(id);
      const text = contentText(message.content);
      const part = {
        functionResponse: {
          id,
          name: call.name,
          response: { result: text },
        },
      };
      if (compat) {
        contents.push({ role: "user", parts: [part] });
      } else if (toolGroupIndex !== null) {
        contents[toolGroupIndex].parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
        toolGroupIndex = contents.length - 1;
      }
      continue;
    }
  }
  if (compat) {
    if (contents.length === 0) badRequest("缺少消息 invalid request");
    mergeTurns(contents);
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof request.temperature === "number") generationConfig.temperature = request.temperature;
  if (typeof request.top_p === "number") generationConfig.topP = request.top_p;
  const maxTokens =
    typeof request.max_completion_tokens === "number"
      ? request.max_completion_tokens
      : typeof request.max_tokens === "number"
        ? request.max_tokens
        : 0;
  if (maxTokens > 0 && family === "claude") generationConfig.maxOutputTokens = maxTokens;
  if (request.stop !== undefined) {
    generationConfig.stopSequences = Array.isArray(request.stop) ? [...request.stop] : [request.stop];
  }
  // Magpie 测试和普通文本请求只选具体型号，并未要求额外思考参数。
  // 已带档位的 Gemini 4 保留完整型号；工具请求和显式推理请求仍以型号档位为准。
  const variant = effortSuffixOf(input.upstreamModel);
  const explicit = typeof request.reasoning_effort === "string" ? request.reasoning_effort.trim() : "";
  const useVariantOnly = compat && family === "gemini" && generationOf(input.upstreamModel) === 4 &&
    variant && !explicit && !tools.length && !calls.size;
  const effortLevel = useVariantOnly ? "" : variant ?? input.effort ?? explicit;
  const thinking = thinkingOptions(effortLevel, input.upstreamModel, family, maxTokens);
  if (thinking) {
    generationConfig.thinkingConfig = thinking;
    if (
      typeof thinking.thinkingBudget === "number" &&
      family === "claude" &&
      generationConfig.maxOutputTokens === undefined
    ) {
      generationConfig.maxOutputTokens = thinking.thinkingBudget + 32000;
    }
  }

  const systemText = systemParts.join("\n");
  const native: Record<string, unknown> = { contents };
  if (systemText.length > 0) native.systemInstruction = { parts: [{ text: systemText }] };
  if (tools.length > 0) native.tools = [{ functionDeclarations: declarations }];
  if (toolConfig) native.toolConfig = toolConfig;
  if (Object.keys(generationConfig).length > 0) native.generationConfig = generationConfig;
  native.sessionId = sessionIdFor(firstUserText);

  const envelope: Record<string, unknown> = {
    model: input.upstreamModel,
    project: input.project,
    userAgent: "antigravity",
    requestType: "agent",
    requestId: `agent-${randomBytes(16).toString("hex")}`,
    request: native,
  };
  const endpoint = `${FIXED_ENDPOINTS.inference}/v1internal:${input.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  return {
    endpoint,
    body: JSON.stringify(envelope),
    envelope,
    ...(systemText.length > 0 ? { systemText } : {}),
  };
}
