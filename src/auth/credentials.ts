import { failure } from "../errors";
import type { SecretRecord, SecretStore } from "../types";

export interface CredentialVault {
  save(ref: string, secret: SecretRecord, expectedAuthVersion?: string): Promise<void>;
  load(ref: string): Promise<SecretRecord | null>;
  remove(ref: string): Promise<void>;
  updateIfVersion(ref: string, expectedAuthVersion: string, secret: SecretRecord): Promise<boolean>;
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

const updatesInFlight = new WeakMap<SecretStore, Set<string>>();

function inFlightFor(store: SecretStore): Set<string> {
  let set = updatesInFlight.get(store);
  if (!set) {
    set = new Set<string>();
    updatesInFlight.set(store, set);
  }
  return set;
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
        await target.put(ref, value);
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
        await target.delete(ref);
      } catch {
        throw failure("credential_store_unavailable", 503, "凭据存储不可用 (secret store delete failed)");
      }
    },

    async updateIfVersion(ref: string, expectedAuthVersion: string, secret: SecretRecord): Promise<boolean> {
      const target = requireStore(store);
      requireProtected(target);
      const inFlight = inFlightFor(target);
      if (inFlight.has(ref)) return false;
      inFlight.add(ref);
      try {
        let current: SecretRecord | null;
        try {
          current = await target.get(ref);
        } catch {
          throw failure("credential_store_unavailable", 503, "凭据存储不可用 (secret store unavailable)");
        }
        if (!current) return false;
        if (typeof current.authVersion === "string" && current.authVersion !== expectedAuthVersion) {
          return false;
        }
        // Re-read immediately before writing so a concurrent replacement with a
        // different auth version or token is detected instead of overwritten.
        let confirm: SecretRecord | null;
        try {
          confirm = await target.get(ref);
        } catch {
          throw failure("credential_store_unavailable", 503, "凭据存储不可用 (secret store unavailable)");
        }
        if (!confirm) return false;
        if (typeof confirm.authVersion === "string" && confirm.authVersion !== expectedAuthVersion) {
          return false;
        }
        if (confirm.accessToken !== current.accessToken || confirm.refreshToken !== current.refreshToken) {
          return false;
        }
        const value: SecretRecord = { ...secret, authVersion: expectedAuthVersion };
        try {
          await target.put(ref, value);
        } catch (error) {
          if (error instanceof Error && /read-only|readonly|refus/i.test(error.message)) {
            throw failure("credential_store_readonly", 503, "凭据存储只读或被拒绝写入 (secret store readonly)");
          }
          throw failure("credential_store_write_failed", 503, "凭据存储写入失败 (secret store write failed)");
        }
        return true;
      } finally {
        inFlight.delete(ref);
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
