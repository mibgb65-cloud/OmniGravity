import type { SecretRecord, SecretStore } from "../../src/types";

export type SecretStoreMode = "ok" | "unavailable" | "readonly" | "plaintext";

export class FakeSecretStore implements SecretStore {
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

  async put(ref: string, value: SecretRecord): Promise<void> {
    if (this.mode === "unavailable") throw new Error("secret store unavailable");
    if (this.mode === "readonly") throw new Error("secret store is read-only");
    this.puts.push({ ref, value: structuredClone(value) });
    this.map.set(ref, structuredClone(value));
  }

  async get(ref: string): Promise<SecretRecord | null> {
    if (this.mode === "unavailable") throw new Error("secret store unavailable");
    this.gets.push(ref);
    const value = this.map.get(ref);
    return value ? structuredClone(value) : null;
  }

  async delete(ref: string): Promise<void> {
    if (this.mode === "unavailable") throw new Error("secret store unavailable");
    if (this.mode === "readonly") throw new Error("secret store is read-only");
    this.deletes.push(ref);
    this.map.delete(ref);
  }
}
