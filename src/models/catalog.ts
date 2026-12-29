import { failure, isPluginError } from "../errors";
import { publicModelId } from "./naming";
import type { AccountCatalog, ModelEntry, PublishedModel, RoutableModel } from "../types";

export interface ParseCatalogOptions {
  accountId?: string;
  authVersion?: string;
  project?: string;
  now?: number;
}

export interface CatalogAccountRef {
  id: string;
  project: string;
  authVersion: string;
}

export interface CatalogRefreshOptions {
  force?: boolean;
  signal?: AbortSignal;
  now?: number;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_MODELS = 1000;
const MAX_SORTS = 32;
const MAX_GROUPS = 64;
const MAX_IDS_PER_GROUP = 1000;
// Kettu 的模型选择器按千进制显示 token 数，524288 会显示为 524K。
const DEFAULT_CONTEXT_TOKENS = 512_000;

// Kettu 的 Antigravity ACP 会把同一基础型号的多个 `-low/-medium/...` 条目
// 合并成一个型号并生成 thought_level。不能同时发布裸基础 ID，否则 ACP 会关闭
// 这项分组能力；裸 ID 仍保留在内部路由表中，兼容直接请求。
const ANTIGRAVITY_EFFORT_GROUPS: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-helium": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-3.8-flash": ["low", "medium", "high"],
};

// 编排角色可能只出现在 models 中。这里只定义已知角色的备用名称，不生成上游未返回的型号。
const ORCHESTRATOR_NAMES = new Map([
  ["gemini-pro-orchestrator", "Orchestrator"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
  ["gemini-pro-orchestrator-carbon", "Orchestrator (Carbon)"],
  ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)"],
  ["gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon · G1 Pro)"],
]);

function invalid(message: string): never {
  throw failure("invalid_response", 502, `模型目录无效 invalid catalog: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidModelId(id: string): boolean {
  return MODEL_ID_PATTERN.test(id);
}

function isChatModel(id: string, entry: Record<string, unknown>): boolean {
  if ((entry.isInternal !== undefined && entry.isInternal !== false) ||
      (entry.disabled !== undefined && entry.disabled !== false)) return false;
  if (id.includes("embedding") || id.includes("tts") || id.includes("-image")) return false;
  if (/(^|[-_])(unknown|alien|completion|complete)([-_]|$)/i.test(id)) return false;
  if (id === "chat_completion" || id === "tab_complete") return false;
  return true;
}

function groupedGeminiEffortLevels(
  id: string,
  visible: Set<string>,
): string[] | undefined {
  const baseId = Object.keys(ANTIGRAVITY_EFFORT_GROUPS).find(
    (candidate) => id === candidate || ANTIGRAVITY_EFFORT_GROUPS[candidate].some(level => id === `${candidate}-${level}`),
  );
  if (!baseId) return undefined;
  const levels = ANTIGRAVITY_EFFORT_GROUPS[baseId];
  const availableLevels = levels.filter(level => visible.has(`${baseId}-${level}`));
  return availableLevels.length >= 2 ? availableLevels : undefined;
}

// Kettu 会另行显示当前思考强度，代表型号的静态档位不能作为组名的一部分。
function groupedDisplayName(id: string, name: string): string {
  const suffix = name.match(/\s*\((low|medium|high|xhigh)\)$/i);
  if (!suffix || !id.endsWith(`-${suffix[1].toLowerCase()}`)) return name;
  return name.slice(0, suffix.index).trim() || name;
}

function familyOf(id: string): string {
  if (id.startsWith("claude-")) return "claude";
  if (id.startsWith("gpt-oss-")) return "gpt-oss";
  if (id.startsWith("gemini-")) return "gemini";
  return "other";
}

export function parseAvailableModels(raw: unknown, options: ParseCatalogOptions = {}): AccountCatalog {
  if (!isPlainObject(raw)) invalid("response is not an object");
  if (!isPlainObject(raw.models)) invalid("models table missing");
  const models = raw.models;
  const modelIds = Object.keys(models);
  if (modelIds.length > MAX_MODELS) invalid("too many models");
  const entries: Record<string, Record<string, unknown>> = Object.create(null);
  for (const id of modelIds) {
    if (!isValidModelId(id)) invalid(`invalid model id`);
    const value = models[id];
    if (!isPlainObject(value)) invalid(`model entry is not an object`);
    entries[id] = value;
  }

  const selectedOrder: string[] = [];
  const selectedSet = new Set<string>();
  if (raw.agentModelSorts !== undefined) {
    if (!Array.isArray(raw.agentModelSorts)) invalid("agentModelSorts is not an array");
    if (raw.agentModelSorts.length > MAX_SORTS) invalid("too many agentModelSorts");
    for (const sort of raw.agentModelSorts) {
      if (!isPlainObject(sort)) invalid("sort entry is not an object");
      if (!Array.isArray(sort.groups)) invalid("sort groups missing");
      if (sort.groups.length > MAX_GROUPS) invalid("too many groups in sort");
      for (const group of sort.groups) {
        if (!isPlainObject(group)) invalid("group is not an object");
        if (!Array.isArray(group.modelIds)) invalid("group modelIds missing");
        if (group.modelIds.length > MAX_IDS_PER_GROUP) invalid("too many ids in group");
        for (const rawId of group.modelIds) {
          if (typeof rawId !== "string" || !isValidModelId(rawId)) invalid("invalid selector model id");
          if (!Object.prototype.hasOwnProperty.call(entries, rawId)) invalid(`dangling selector reference`);
          if (!selectedSet.has(rawId)) {
            selectedSet.add(rawId);
            selectedOrder.push(rawId);
          }
        }
      }
    }
  }

  const routable: Record<string, RoutableModel> = Object.create(null);
  const visible = new Set(selectedOrder.filter(id => isChatModel(id, entries[id])).map(publicModelId));
  const publishedOrder = [...selectedOrder];
  for (const id of modelIds) {
    const entry = entries[id];
    const family = familyOf(id);
    const selected = selectedSet.has(id);
    if (!isChatModel(id, entry)) continue;
    if (!selected && family !== "gemini") continue;
    const rawName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
    const role = ORCHESTRATOR_NAMES.get(id);
    const name = rawName && rawName !== id ? rawName : role ?? id;
    const reasoningLevels = selected ? groupedGeminiEffortLevels(publicModelId(id), visible) : undefined;
    routable[id] = {
      id,
      name,
      family,
      ...(family === "gemini" || family === "claude"
        ? {
            contextWindow: DEFAULT_CONTEXT_TOKENS,
            limit: { context: DEFAULT_CONTEXT_TOKENS, output: 0 },
          }
        : {}),
      ...(reasoningLevels ? { reasoning: true, reasoningLevels } : {}),
    };
    if (role && !selected) publishedOrder.push(id);
  }

  const published: PublishedModel[] = [];
  for (const id of publishedOrder) {
    const model = routable[id];
    if (!model) continue;
    // 有两个以上档位时，不把裸基础 ID 与档位一起交给 Antigravity；
    // 否则 `agy acp` 会取消分组，Kettu 只能显示“当前模型不支持”。
    if (Object.hasOwn(ANTIGRAVITY_EFFORT_GROUPS, publicModelId(id)) && model.reasoningLevels) continue;
    const selected = selectedSet.has(id);
    published.push({ id, name: model.name, family: model.family, selected });
  }

  return {
    accountId: options.accountId ?? "",
    authVersion: options.authVersion ?? "",
    project: options.project ?? "",
    fetchedAt: options.now ?? Date.now(),
    stale: false,
    published,
    routable,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return true;
    if (/timed?\s*out/i.test(error.message)) return true;
  }
  return false;
}

export class CatalogStore {
  private readonly catalogs = new Map<string, AccountCatalog>();

  constructor(initial?: AccountCatalog[]) {
    for (const catalog of initial ?? []) {
      this.catalogs.set(catalog.accountId, catalog);
    }
  }

  async refresh(
    account: CatalogAccountRef,
    fetchRaw: () => Promise<unknown>,
    options: CatalogRefreshOptions = {},
  ): Promise<AccountCatalog> {
    const existing = this.get(account.id, account.authVersion);
    if (
      !options.force &&
      existing &&
      existing.project === account.project &&
      !existing.stale
    ) {
      return existing;
    }
    let raw: unknown;
    try {
      raw = await fetchRaw();
    } catch (error) {
      if (isTimeoutError(error)) {
        this.markStale(account.id);
        throw failure("catalog_timeout", 504, "模型目录请求超时 catalog timeout");
      }
      if (isPluginError(error)) {
        throw error;
      }
      throw failure("catalog_unavailable", 502, "模型目录不可用 catalog unavailable");
    }
    const parsed = parseAvailableModels(raw, {
      accountId: account.id,
      authVersion: account.authVersion,
      project: account.project,
      now: options.now ?? Date.now(),
    });
    this.catalogs.set(account.id, parsed);
    return parsed;
  }

  get(accountId: string, authVersion?: string): AccountCatalog | undefined {
    const catalog = this.catalogs.get(accountId);
    if (!catalog) return undefined;
    if (authVersion !== undefined && catalog.authVersion !== authVersion) return undefined;
    return catalog;
  }

  invalidate(accountId: string): void {
    this.catalogs.delete(accountId);
  }

  markStale(accountId: string): void {
    const existing = this.catalogs.get(accountId);
    if (existing) {
      this.catalogs.set(accountId, { ...existing, stale: true });
    }
  }

  publishForAccount(accountId: string, authVersion: string): Record<string, ModelEntry> {
    const catalog = this.get(accountId, authVersion);
    if (!catalog) {
      throw failure("catalog_unavailable", 404, "模型目录不可用 catalog unavailable");
    }
    const models: Record<string, ModelEntry> = Object.create(null);
    for (const published of catalog.published) {
      const entry = Object.prototype.hasOwnProperty.call(catalog.routable, published.id)
        ? catalog.routable[published.id]
        : undefined;
      const id = publicModelId(published.id);
      // 两种拼法并存时，原生新 ID 的元数据优先，与精确路由保持一致。
      if (id !== published.id && models[id]) continue;
      const name = entry?.name ?? published.name;
      models[id] = {
        id,
        name: name === published.id ? id : entry?.reasoningLevels ? groupedDisplayName(id, name) : name,
        ...(entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        ...(entry?.limit !== undefined ? { limit: entry.limit } : {}),
        ...(entry?.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
        ...(entry?.reasoningLevels ? { reasoningLevels: [...entry.reasoningLevels] } : {}),
      };
    }
    return models;
  }
}
