import type { SecretRecord, SecretStore } from "../../src/types";

export type SecretStoreMode = "ok" | "unavailable" | "readonly" | "plaintext";

import { CredentialEnvelope } from "../../src/auth/envelope";
import { randomBytes } from "node:crypto";

export class FakeSecretStore extends CredentialEnvelope implements SecretStore {
  constructor() { super(randomBytes(32)); }

  override async seal(ref: string, value: SecretRecord) {
    if (this.mode !== "ok") throw new Error("store unavailable");
    return super.seal(ref, value);
  }

  // 比较和修改在同一同步段执行，阻塞点必须在它们之前。
  async compareExchange(ref: string, expected: SecretRecord | null, next: SecretRecord | null) {
    if (this.mode !== "ok") throw new Error("store unavailable");
    if (JSON.stringify(this.map.get(ref) ?? null) !== JSON.stringify(expected)) return false;
    if (!next) {
      this.deletes.push(ref);
      this.map.delete(ref);
    } else {
      this.puts.push({ ref, value: structuredClone(next) });
      this.map.set(ref, structuredClone(next));
    }
    return true;
  }
  mode: SecretStoreMode = "ok";
  readonly map = new Map<string, SecretRecord>();
  readonly puts: Array<{ ref: string; value: SecretRecord }> = [];
  readonly gets: string[] = [];
  readonly deletes: string[] = [];

  get isProtected(): boolean {
    return this.mode !== "plaintext";
  }

  seed(ref: string, value: SecretRecord): void {
    this.map.set(ref, structuredClone(value));
  }

  async get(ref: string): Promise<SecretRecord | null> {
    if (this.mode === "unavailable") throw new Error("secret store unavailable");
    this.gets.push(ref);
    const value = this.map.get(ref);
    return value ? structuredClone(value) : null;
  }
}
