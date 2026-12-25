import { failure } from "../errors";
import type { SecretRecord, SecretStore } from "../types";

export interface CredentialVault {
  save(ref: string, secret: SecretRecord, expectedAuthVersion?: string): Promise<void>;
  load(ref: string): Promise<SecretRecord | null>;
  remove(ref: string): Promise<void>;
  updateIfVersion(ref: string, expectedAuthVersion: string, secret: SecretRecord, original?: SecretRecord): Promise<boolean>;
  exists(ref: string): Promise<boolean>;
}

function requireStore(store: SecretStore | undefined): SecretStore {
  if (!store) {
    throw failure("credential_store_unavailable", 503, "凭据存储不可用：缺少受保护的 secret store (credential store unavailable)");
  }
  return store;
}

function requireProtected(store: SecretStore): void {
  if (!store.isProtected) {
    throw failure(
      "credential_store_unprotected",
      503,
      "凭据存储未受保护：拒绝明文保存 (secret store plaintext not protected)",
    );
  }
}

function bound(value: SecretRecord): boolean {
  return [value.authVersion, value.subject, value.project, value.accessToken, value.refreshToken]
    .every(v => typeof v === "string" && v.trim().length > 0) && Number.isFinite(value.expiresAt) && value.expiresAt > 0;
}

export function createCredentialVault(store: SecretStore | undefined): CredentialVault {
  return {
    async save(ref: string, secret: SecretRecord, expectedAuthVersion?: string): Promise<void> {
      const target = requireStore(store);
      requireProtected(target);
      if (!ref) throw failure("credential_store_invalid", 500, "凭据引用无效 credential reference invalid");
      const value: SecretRecord = {
        ...secret,
        ...(expectedAuthVersion ? { authVersion: expectedAuthVersion } : {}),
      };
      try {
        if (!bound(value) || !await target.compareExchange(ref, null, value)) throw new Error("invalid or occupied");
      } catch (error) {
        if (error instanceof Error && /read-only|readonly|refus/i.test(error.message)) {
          throw failure(
            "credential_store_readonly",
            503,
            "凭据存储只读或被拒绝写入 (secret store readonly write refused)",
          );
        }
        throw failure(
          "credential_store_write_failed",
          503,
          "凭据存储写入失败 (secret store unavailable/write failed)",
        );
      }
    },

    async load(ref: string): Promise<SecretRecord | null> {
      const target = requireStore(store);
      requireProtected(target);
      if (!ref) throw failure("credential_store_invalid", 500, "凭据引用无效 credential reference invalid");
      try {
        return await target.get(ref);
      } catch {
        throw failure(
          "credential_store_unavailable",
          503,
          "凭据存储不可用 (secret store unavailable/credential read failed)",
        );
      }
    },

    async remove(ref: string): Promise<void> {
      const target = requireStore(store);
      requireProtected(target);
      try {
        const current = await target.get(ref);
        if (current && !await target.compareExchange(ref, current, null)) throw new Error("changed");
      } catch {
        throw failure("credential_store_unavailable", 503, "凭据存储不可用 (secret store delete failed)");
      }
    },

    async updateIfVersion(ref: string, expectedAuthVersion: string, secret: SecretRecord, original?: SecretRecord): Promise<boolean> {
      const target = requireStore(store);
      requireProtected(target);
      try {
        const current = original ?? await target.get(ref);
        if (!current || !bound(current) || current.authVersion !== expectedAuthVersion) return false;
        const next = { ...current, ...secret };
        if (!bound(next) || next.subject !== current.subject || next.project !== current.project ||
            next.authVersion !== current.authVersion) return false;
        return await target.compareExchange(ref, current, next);
      } catch {
        throw failure("credential_store_write_failed", 503, "凭据条件更新失败");
      }
    },

    async exists(ref: string): Promise<boolean> {
      const target = requireStore(store);
      requireProtected(target);
      try {
        return (await target.get(ref)) !== null;
      } catch {
        throw failure("credential_store_unavailable", 503, "凭据存储不可用 (secret store unavailable)");
      }
    },
  };
}
