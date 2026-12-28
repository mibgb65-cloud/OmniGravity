import { publicModelId } from "../models/naming";

export interface CooldownEntry {
  accountId: string;
  authVersion: string;
  model: string;
  until: number;
  code: string;
}

function keyOf(accountId: string, model: string): string {
  return `${accountId}|${publicModelId(model)}`;
}

export class CooldownStore {
  private readonly entries = new Map<string, CooldownEntry>();

  constructor(initial?: CooldownEntry[]) {
    for (const entry of initial ?? []) {
      this.set(entry);
    }
  }

  set(entry: CooldownEntry): void {
    const key = keyOf(entry.accountId, entry.model);
    const existing = this.entries.get(key);
    if (existing && existing.authVersion === entry.authVersion && existing.until > entry.until) {
      return;
    }
    this.entries.set(key, { ...entry });
  }

  wait(accountId: string, authVersion: string, model: string, now: number): number {
    const entry = this.entries.get(keyOf(accountId, model));
    if (!entry) return 0;
    if (entry.authVersion !== authVersion) return 0;
    if (entry.until <= now) return 0;
    return entry.until - now;
  }

  clear(accountId: string): void {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.accountId === accountId) this.entries.delete(key);
    }
  }

  snapshot(): CooldownEntry[] {
    return Array.from(this.entries.values()).map((entry) => ({ ...entry }));
  }

  get(accountId: string, model: string): CooldownEntry | undefined {
    const entry = this.entries.get(keyOf(accountId, model));
    return entry ? { ...entry } : undefined;
  }
}
