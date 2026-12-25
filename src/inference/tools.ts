import { failure } from "../errors";

export interface SignatureSeed {
  accountKey: string;
  model: string;
  id: string;
  name: string;
  args: unknown;
  signature: string;
  expiresAt?: number;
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

interface StoredSignature {
  accountKey: string;
  model: string;
  id: string;
  name: string;
  args: unknown;
  signature: string;
  expiresAt?: number;
}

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

function entryKey(accountKey: string, model: string, id: string): string {
  return `${accountKey}\u0000${model}\u0000${id}`;
}

export class SignatureStore {
  private readonly entries = new Map<string, StoredSignature>();

  constructor(initial?: SignatureSeed[]) {
    for (const seed of initial ?? []) {
      this.entries.set(entryKey(seed.accountKey, seed.model, seed.id), {
        accountKey: seed.accountKey,
        model: seed.model,
        id: seed.id,
        name: seed.name,
        args: seed.args,
        signature: seed.signature,
        expiresAt: seed.expiresAt,
      });
    }
  }

  remember(accountKey: string, model: string, calls: ToolCallInput[]): void {
    for (const call of calls) {
      if (!call || typeof call.signature !== "string" || call.signature.length === 0) continue;
      if (!call.id || !call.name) continue;
      const args = call.args !== undefined ? call.args : safeParseArgs(call.arguments);
      this.entries.set(entryKey(accountKey, model, call.id), {
        accountKey,
        model,
        id: call.id,
        name: call.name,
        args: args ?? {},
        signature: call.signature,
      });
    }
  }

  resolve(
    accountKey: string,
    model: string,
    call: { id: string; name: string; arguments: string; args?: unknown },
    now?: number,
  ): string | undefined {
    const entry = this.entries.get(entryKey(accountKey, model, call.id));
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
        this.entries.delete(key);
      }
    }
  }

  invalidateAll(): void {
    this.entries.clear();
  }

  snapshot(): unknown {
    return Array.from(this.entries.values()).map((entry) => ({
      accountKey: entry.accountKey,
      model: entry.model,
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
  for (const rawMessage of input.messages) {
    if (!rawMessage || typeof rawMessage !== "object") continue;
    const message = rawMessage as Record<string, unknown>;
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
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
        calls.push({ id, name, arguments: argumentsText, args });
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
    calls: calls.map((call) => ({
      ...call,
      ...(input.signatures.resolve(input.accountKey, input.model, call)
        ? { signature: input.signatures.resolve(input.accountKey, input.model, call) }
        : {}),
    })),
  };
}
