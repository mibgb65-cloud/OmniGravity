import type { AccountCatalog, ModelEntry } from "../types";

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

export function parseAvailableModels(_raw: unknown, _options: ParseCatalogOptions = {}): AccountCatalog {
  throw new Error("NOT_IMPLEMENTED: parseAvailableModels");
}

export class CatalogStore {
  constructor(_initial?: AccountCatalog[]) {}

  async refresh(
    _account: CatalogAccountRef,
    _fetchRaw: () => Promise<unknown>,
    _options: CatalogRefreshOptions = {},
  ): Promise<AccountCatalog> {
    throw new Error("NOT_IMPLEMENTED: CatalogStore.refresh");
  }

  get(_accountId: string, _authVersion?: string): AccountCatalog | undefined {
    throw new Error("NOT_IMPLEMENTED: CatalogStore.get");
  }

  invalidate(_accountId: string): void {
    throw new Error("NOT_IMPLEMENTED: CatalogStore.invalidate");
  }

  markStale(_accountId: string): void {
    throw new Error("NOT_IMPLEMENTED: CatalogStore.markStale");
  }

  publishForAccount(_accountId: string, _authVersion: string): Record<string, ModelEntry> {
    throw new Error("NOT_IMPLEMENTED: CatalogStore.publishForAccount");
  }
}
