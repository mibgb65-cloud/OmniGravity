import { failure } from "../errors";

export interface SignatureSeed {
  accountKey: string;
  model: string;
  id: string;
  name: string;
  args: unknown;
  signature: string;
  expiresAt?: number;
  conversationKey?: string;
}

export interface ToolCallInput {
  id: string;
  name: string;
  arguments: string;
  args?: unknown;
  signature?: string;
}

export interface ToolContinuationState {
  conversationId?: string;
  accountKey?: string;
  model?: string;
  calls?: ToolCallInput[];
}

export interface RememberOptions {
  conversationKey?: string;
  expiresAt?: number;
}

interface StoredSignature {
  accountKey: string;
  model: string;
  id: string;
  name: string;
  args: unknown;
  signature: string;
  expiresAt?: number;
  conversationKey?: string;
  trustedSeed?: boolean;
  chars: number;
}

const MAX_SIGNATURES = 256;
const MAX_SIGNATURE_CHARS = 32 * 1024;
const MAX_ARGS_CHARS = 128 * 1024;
const MAX_CACHE_CHARS = 512 * 1024;
const WILDCARD_CONVERSATION = "*";

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(",")}}`;
}

function safeParseArgs(argumentsText: string): unknown {
  try {
    return JSON.parse(argumentsText);
  } catch {
    return undefined;
  }
}

function entryKey(accountKey: string, model: string, conversationKey: string | undefined, id: string): string {
  return `${accountKey}\u0000${model}\u0000${conversationKey ?? WILDCARD_CONVERSATION}\u0000${id}`;
}

function messageForKey(message: unknown): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  const keys = ["role", "content", "tool_call_id", "tool_calls"];
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

export function conversationKeyForMessages(messages: unknown[], beforeIndex = messages.length): string {
  if (!Array.isArray(messages)) return "";
  const slice = messages.slice(0, Math.max(0, Math.min(beforeIndex, messages.length))).map(messageForKey);
  return canonicalize(slice);
}

export function signatureConversationKey(
  sessionKey: string | undefined,
  messages: unknown[],
  beforeIndex = messages.length,
): string {
  return `${sessionKey ?? ""}\u0001${conversationKeyForMessages(messages, beforeIndex)}`;
}

export class SignatureStore {
  private readonly entries = new Map<string, StoredSignature>();
  private latestNow: number | undefined;
  private totalChars = 0;

  constructor(initial?: SignatureSeed[]) {
    for (const seed of initial ?? []) {
      const args = seed.args ?? {};
      const chars =
        seed.signature.length + canonicalize(args).length + seed.id.length + seed.name.length + (seed.conversationKey?.length ?? 0);
      this.entries.set(entryKey(seed.accountKey, seed.model, seed.conversationKey, seed.id), {
        accountKey: seed.accountKey,
        model: seed.model,
        id: seed.id,
        name: seed.name,
        args: seed.args,
        signature: seed.signature,
        ...(seed.expiresAt !== undefined ? { expiresAt: seed.expiresAt } : {}),
        ...(seed.conversationKey !== undefined ? { conversationKey: seed.conversationKey } : {}),
        ...(seed.conversationKey === undefined ? { trustedSeed: true } : {}),
        chars,
      });
      this.totalChars += chars;
    }
    this.evict();
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.totalChars = Math.max(0, this.totalChars - existing.chars);
  }

  private evict(): void {
    while (this.entries.size > MAX_SIGNATURES || this.totalChars > MAX_CACHE_CHARS) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.deleteKey(oldest.value);
    }
  }

  remember(accountKey: string, model: string, calls: ToolCallInput[], options: RememberOptions = {}): void {
    for (const call of calls) {
      if (!call || typeof call.signature !== "string" || call.signature.length === 0) continue;
      if (call.signature.length > MAX_SIGNATURE_CHARS) continue;
      if (!call.id || !call.name) continue;
      const args = call.args !== undefined ? call.args : safeParseArgs(call.arguments);
      const serializedArgs = canonicalize(args ?? {});
      if (serializedArgs.length > MAX_ARGS_CHARS) continue;
      const key = entryKey(accountKey, model, options.conversationKey, call.id);
      this.deleteKey(key);
      const chars =
        call.signature.length +
        serializedArgs.length +
        call.id.length +
        call.name.length +
        (options.conversationKey?.length ?? 0);
      if (chars > MAX_CACHE_CHARS) continue;
      this.entries.set(key, {
        accountKey,
        model,
        id: call.id,
        name: call.name,
        args: args ?? {},
        signature: call.signature,
        ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
        ...(options.conversationKey !== undefined ? { conversationKey: options.conversationKey } : {}),
        chars,
      });
      this.totalChars += chars;
      this.evict();
    }
  }

  private noteNow(now: number | undefined): void {
    if (now === undefined) return;
    this.latestNow = this.latestNow === undefined ? now : Math.max(this.latestNow, now);
  }

  resolve(
    accountKey: string,
    model: string,
    call: { id: string; name: string; arguments: string; args?: unknown },
    now?: number,
    conversationKey?: string,
  ): string | undefined {
    this.noteNow(now);
    let entry: StoredSignature | undefined;
    if (conversationKey !== undefined) {
      entry = this.entries.get(entryKey(accountKey, model, conversationKey, call.id));
      if (!entry) {
        const wildcard = this.entries.get(entryKey(accountKey, model, undefined, call.id));
        if (wildcard?.trustedSeed) entry = wildcard;
      }
    } else {
      entry = this.entries.get(entryKey(accountKey, model, undefined, call.id));
    }
    if (!entry) return undefined;
    if (entry.name !== call.name) return undefined;
    if (entry.expiresAt !== undefined) {
      const reference = now ?? Date.now();
      if (entry.expiresAt <= reference) return undefined;
    }
    const callArgs = call.args !== undefined ? call.args : safeParseArgs(call.arguments);
    if (callArgs === undefined) return undefined;
    if (canonicalize(entry.args) !== canonicalize(callArgs)) return undefined;
    return entry.signature;
  }

  invalidateAccount(accountId: string): void {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (
        entry.accountKey === accountId ||
        entry.accountKey.startsWith(`${accountId}@`) ||
        entry.accountKey.startsWith(`${accountId}:`) ||
        entry.accountKey.startsWith(`${accountId}|`)
      ) {
        this.deleteKey(key);
      }
    }
  }

  invalidateAll(): void {
    this.entries.clear();
    this.totalChars = 0;
  }

  snapshot(): unknown {
    if (this.latestNow !== undefined) {
      for (const [key, entry] of Array.from(this.entries.entries())) {
        if (entry.expiresAt !== undefined && entry.expiresAt <= this.latestNow) {
          this.deleteKey(key);
        }
      }
    }
    return Array.from(this.entries.values()).map((entry) => ({
      id: entry.id,
      name: entry.name,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    }));
  }
}

export function prepareToolContinuation(input: {
  messages: unknown[];
  conversationId?: string;
  accountKey: string;
  model: string;
  signatures: SignatureStore;
}): ToolContinuationState {
  if (!Array.isArray(input.messages)) {
    throw failure("invalid_request", 400, "消息历史无效 invalid messages");
  }
  const calls: ToolCallInput[] = [];
  const callIds = new Set<string>();
  const answered = new Set<string>();
  for (let index = 0; index < input.messages.length; index += 1) {
    const rawMessage = input.messages[index];
    if (!rawMessage || typeof rawMessage !== "object") continue;
    const message = rawMessage as Record<string, unknown>;
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      const conversationKey = signatureConversationKey(undefined, input.messages, index);
      for (const rawCall of message.tool_calls) {
        if (!rawCall || typeof rawCall !== "object") {
          throw failure("invalid_request", 400, "工具调用无效 invalid tool call");
        }
        const call = rawCall as Record<string, unknown>;
        const fn = call.function as Record<string, unknown> | undefined;
        const id = typeof call.id === "string" ? call.id : "";
        const name = typeof fn?.name === "string" ? fn.name : "";
        const argumentsText = typeof fn?.arguments === "string" ? fn.arguments : "{}";
        if (!id || !name || callIds.has(id)) {
          throw failure("invalid_request", 400, "工具调用缺少有效 ID 或重复 invalid tool call id");
        }
        callIds.add(id);
        const args = safeParseArgs(argumentsText);
        if (args === undefined || typeof args !== "object" || args === null || Array.isArray(args)) {
          throw failure("invalid_request", 400, "工具调用参数无效 invalid tool arguments");
        }
        const signature = input.signatures.resolve(
          input.accountKey,
          input.model,
          { id, name, arguments: argumentsText, args },
          undefined,
          conversationKey,
        );
        calls.push({ id, name, arguments: argumentsText, args, ...(signature ? { signature } : {}) });
      }
    }
    if (message.role === "tool") {
      const id = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      if (!id || !callIds.has(id)) {
        throw failure("invalid_request", 400, "工具结果缺少对应调用 invalid tool result");
      }
      if (answered.has(id)) {
        throw failure("invalid_request", 400, "工具结果重复 invalid duplicate tool result");
      }
      answered.add(id);
    }
  }
  return {
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    accountKey: input.accountKey,
    model: input.model,
    calls,
  };
}
