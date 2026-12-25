import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { failure } from "../errors";
import type { SecretRecord } from "../types";

// 令牌只随宿主的一次账号写入持久化。宿主比较 refresh/access 而非自定义字段，
// 因而 refresh 放随机修订号，不放真正的刷新令牌。每次续期也要换修订号。
export class CredentialEnvelope {
  readonly #key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) throw failure("invalid_key", 503, "凭据保护密钥无效");
    this.#key = Buffer.from(key);
  }

  get isProtected() { return true; }

  async seal(ref: string, value: SecretRecord) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(`omnigravity:v1:${ref}`));
    const revision = `og-${randomBytes(16).toString("hex")}`;
    const body = cipher.update(JSON.stringify({ ...value, revision }));
    const envelope = Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64url");
    if (envelope.length > 65536) throw failure("invalid_secret", 503, "凭据过大");
    return { refresh: revision, revision, envelope };
  }

  open(ref: string, envelope: unknown): SecretRecord {
    try {
      if (typeof envelope !== "string" || envelope.length > 65536 || !/^[\w-]+$/.test(envelope)) throw Error();
      const data = Buffer.from(envelope, "base64url");
      if (data.toString("base64url") !== envelope) throw Error();
      const cipher = createDecipheriv("aes-256-gcm", this.#key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(`omnigravity:v1:${ref}`));
      cipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
    } catch {
      throw failure("invalid_credential", 401, "凭据封套无效或密钥不匹配");
    }
  }
}
