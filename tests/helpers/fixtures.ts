import { T } from "./clock";
import type { AccountCatalog, HostCapabilities, QuotaGroup, QuotaSnapshot, RoutableModel } from "../../src/types";

export interface AccountSeed {
  id: string;
  subject: string;
  email: string;
  project: string;
  plan: string;
  tier: string;
  authVersion: string;
  credentialRef: string;
  accessToken: string;
  refreshToken: string;
  expires: number;
  scopes: string[];
  modelsResponse?: unknown;
  quotaResponse?: unknown;
}

export function accountSeed(id: string, overrides: Partial<AccountSeed> = {}): AccountSeed {
  const authVersion = overrides.authVersion ?? "v1";
  const subject = overrides.subject ?? `subject-${id}`;
  return {
    id: overrides.id ?? id,
    subject,
    email: overrides.email ?? `${id.toLowerCase()}@example.test`,
    project: overrides.project ?? `project-${id}`,
    plan: overrides.plan ?? "Ultra 20x",
    tier: overrides.tier ?? "g1-ultra-tier",
    authVersion,
    credentialRef: overrides.credentialRef ?? `cred-${id}-${authVersion}`,
    accessToken: overrides.accessToken ?? `access-${id}-${authVersion}`,
    refreshToken: overrides.refreshToken ?? `refresh-${id}-${authVersion}`,
    expires: overrides.expires ?? T + 3600_000,
    scopes: overrides.scopes ?? [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ],
    modelsResponse: overrides.modelsResponse,
    quotaResponse: overrides.quotaResponse,
  };
}

export function defaultAccounts(): AccountSeed[] {
  return [accountSeed("A"), accountSeed("B")];
}

export function availableModelsRaw(
  modelIds: string[],
  options: {
    displayNames?: Record<string, string>;
    internal?: string[];
    disabled?: string[];
    extraModels?: Record<string, unknown>;
    sorts?: unknown[];
    selectedIds?: string[];
  } = {},
): unknown {
  const models: Record<string, unknown> = {};
  for (const id of modelIds) {
    models[id] = { displayName: options.displayNames?.[id] ?? id };
  }
  for (const id of options.internal ?? []) {
    models[id] = { displayName: id, isInternal: true };
  }
  for (const id of options.disabled ?? []) {
    models[id] = { displayName: id, disabled: true };
  }
  Object.assign(models, options.extraModels ?? {});
  const selected = options.selectedIds ?? modelIds;
  return {
    models,
    agentModelSorts: options.sorts ?? [
      {
        groups: [{ modelIds: [...selected, ...(options.internal ?? []), ...(options.disabled ?? [])] }],
      },
    ],
  };
}

export function quotaSummaryRaw(groups?: unknown[]): unknown {
  return {
    groups:
      groups ??
      [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-five-hour",
              displayName: "5 hours",
              window: "5h",
              remainingFraction: 0.25,
              resetTime: new Date(T + 3600_000).toISOString(),
            },
            {
              bucketId: "gemini-week",
              displayName: "Week",
              window: "7d",
              remainingFraction: 0.5,
              resetTime: new Date(T + 5 * 24 * 3600_000).toISOString(),
            },
          ],
        },
      ],
  };
}

export function quotaSnapshot(
  accountId: string,
  authVersion: string,
  groups: QuotaGroup[],
  options: { fetchedAt?: number; stale?: boolean } = {},
): QuotaSnapshot {
  return {
    accountId,
    authVersion,
    fetchedAt: options.fetchedAt ?? T,
    stale: options.stale ?? false,
    groups,
  };
}

export function accountCatalog(
  accountId: string,
  project: string,
  models: string[] | Record<string, string> = ["gemini-helium-high"],
  options: { authVersion?: string; now?: number; stale?: boolean } = {},
): AccountCatalog {
  const ids = Array.isArray(models) ? models : Object.keys(models);
  const routable: Record<string, RoutableModel> = {};
  const published = [];
  for (const id of ids) {
    const name = Array.isArray(models) ? id : (models[id] ?? id);
    const family = id.startsWith("claude-")
      ? "claude"
      : id.startsWith("gpt-oss-")
        ? "gpt-oss"
        : id.startsWith("gemini-")
          ? "gemini"
          : "other";
    const entry: RoutableModel = { id, name, family };
    routable[id] = entry;
    published.push({ id, name, family, selected: true });
  }
  return {
    accountId,
    authVersion: options.authVersion ?? "v1",
    project,
    fetchedAt: options.now ?? T,
    stale: options.stale ?? false,
    published,
    routable,
  };
}

export function generateResponseJson(
  text = "好",
  options: {
    finishReason?: string;
    usage?: Record<string, unknown>;
    parts?: unknown[];
    responseId?: string;
    wrapped?: boolean;
    extra?: Record<string, unknown>;
  } = {},
): unknown {
  const inner: Record<string, unknown> = {
    candidates: [
      {
        content: { parts: options.parts ?? [{ text }] },
        finishReason: options.finishReason ?? "STOP",
      },
    ],
    usageMetadata: options.usage ?? {
      promptTokenCount: 10,
      candidatesTokenCount: 3,
      thoughtsTokenCount: 2,
      totalTokenCount: 15,
      cachedContentTokenCount: 4,
    },
    responseId: options.responseId ?? "resp-1",
    ...(options.extra ?? {}),
  };
  return options.wrapped === false ? inner : { response: inner };
}

export function sseFrame(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

export function sseResponse(
  frames: string | string[],
  options: { status?: number; headers?: Record<string, string>; splitEvery?: number; delayMs?: number } = {},
): Response {
  const text = Array.isArray(frames) ? frames.join("") : frames;
  const chunks = options.splitEvery ? byteChunks(text, options.splitEvery) : [new TextEncoder().encode(text)];
  const delayMs = options.delayMs ?? 0;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(options.headers ?? {}) },
  });
}

export function byteChunks(text: string, size: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.slice(offset, offset + size));
  }
  return chunks;
}

export function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers });
}

export function errorJson(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(body, status, headers);
}

export function baseHostCapabilities(overrides: Partial<HostCapabilities> = {}): HostCapabilities {
  return {
    version: overrides.version ?? "0.1.7582",
    providerEnabled: overrides.providerEnabled ?? true,
    hooks: {
      config: true,
      authMethods: true,
      authRefresh: true,
      authUsage: true,
      authLoader: true,
      providerModels: true,
      loopbackPaste: true,
      ...(overrides.hooks ?? {}),
    },
    quotaQuery: overrides.quotaQuery ?? "allowed",
    routing: {
      queue: true,
      balanced: true,
      preferredTier: true,
      fixedAccount: true,
      maxAttempts: 3,
      retryClassification: true,
      ...(overrides.routing ?? {}),
    },
  };
}

export function fixedNow(): number {
  return T;
}
