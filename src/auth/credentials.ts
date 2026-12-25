import type { SecretRecord, SecretStore } from "../types";

export interface CredentialVault {
  save(ref: string, secret: SecretRecord, expectedAuthVersion?: string): Promise<void>;
  load(ref: string): Promise<SecretRecord | null>;
  remove(ref: string): Promise<void>;
  updateIfVersion(ref: string, expectedAuthVersion: string, secret: SecretRecord): Promise<boolean>;
  exists(ref: string): Promise<boolean>;
}

export function createCredentialVault(_store: SecretStore | undefined): CredentialVault {
  const unimplemented = (method: string): never => {
    throw new Error(`NOT_IMPLEMENTED: credential vault ${method}`);
  };
  return {
    save: async () => unimplemented("save"),
    load: async () => unimplemented("load"),
    remove: async () => unimplemented("remove"),
    updateIfVersion: async () => unimplemented("updateIfVersion"),
    exists: async () => unimplemented("exists"),
  };
}
