import { failure, isPluginError } from "../errors";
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

function invalid(message: string): never {
  throw failure("invalid_response", 502, `模型目录无效 invalid catalog: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidModelId(id: string): boolean {
  return MODEL_ID_PATTERN.test(id);
}

function isChatModel(id: string, entry: Record<string, unknown>, _selected: boolean): boolean {
  if (entry.isInternal === true || entry.disabled === true) return false;
  if (id.includes("embedding") || id.includes("tts") || id.includes("-image")) return false;
  if (/(^|[-_])(unknown|alien|completion|complete)([-_]|$)/i.test(id)) return false;
  if (id === "chat_completion" || id === "tab_complete") return false;
  if (id.startsWith("gemini-")) return true;
  if (id.startsWith("claude-")) return true;
  if (id.startsWith("gpt-oss-")) return true;
  return true;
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

  const published: PublishedModel[] = [];
  const publishedSet = new Set<string>();
  for (const id of selectedOrder) {
    const entry = entries[id];
    if (!isChatModel(id, entry, true)) continue;
    const rawName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
    const name = rawName.length > 0 ? rawName : id;
    published.push({ id, name, family: familyOf(id), selected: true });
    publishedSet.add(id);
  }

  const routable: Record<string, RoutableModel> = Object.create(null);
  for (const id of modelIds) {
    const entry = entries[id];
    const family = familyOf(id);
    const selected = selectedSet.has(id);
    if (!isChatModel(id, entry, selected)) continue;
    if (!selected && family !== "gemini") continue;
    const rawName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
    const name = rawName.length > 0 ? rawName : id;
    routable[id] = { id, name, family };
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
      models[published.id] = {
        id: published.id,
        name: entry?.name ?? published.name,
      };
    }
    return models;
  }
}
