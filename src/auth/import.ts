import { randomBytes } from "node:crypto";
import { UPSTREAM_USER_AGENT } from "../config";
import { failure, isPluginError } from "../errors";
import type { AuthCallbackResult, SecretRecord } from "../types";
import type { ResolvedRuntime } from "../runtime";
import { CredentialEnvelope } from "./envelope";
import { REQUIRED_SCOPES } from "./permissions";
import { planForTier, refreshOAuthToken } from "./oauth";
import type { ExistingAuthorization } from "./oauth";

export interface ImportedCredential {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  subject: string;
  email: string;
  project: string;
  plan: string;
  tier: string;
}

const IMPORT_FORMAT = "omnigravity-import";
const IMPORT_VERSION = 1;
const MAX_IMPORT_ACCOUNTS = 100;
const MAX_JSON_BYTES = 1024 * 1024;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(raw: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    if (raw[name] !== undefined && raw[name] !== null) return raw[name];
  }
  return undefined;
}

function invalidField(label: string): never {
  throw failure("invalid_import", 400, `导入字段无效 invalid import field: ${label}`);
}

function requiredString(raw: Record<string, unknown>, names: string[], label: string, max: number): string {
  const value = pick(raw, names);
  if (typeof value !== "string") invalidField(label);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max || CONTROL_CHARS.test(trimmed)) invalidField(label);
  return trimmed;
}

function optionalString(raw: Record<string, unknown>, names: string[], label: string, max: number): string {
  const value = pick(raw, names);
  if (value === undefined) return "";
  if (typeof value !== "string") invalidField(label);
  const trimmed = value.trim();
  if (trimmed.length > max || CONTROL_CHARS.test(trimmed)) invalidField(label);
  return trimmed;
}

function parseExpiresAt(raw: Record<string, unknown>): number {
  const value = pick(raw, ["expiresAt", "expires_at", "expires"]);
  let ms = Number.NaN;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === "string" && value.trim().length > 0 && value.length <= 64) {
    ms = Date.parse(value.trim());
  }
  if (!Number.isFinite(ms) || ms <= 0) invalidField("expiresAt");
  return ms;
}

export function parseImportedCredential(raw: Record<string, unknown>): ImportedCredential {
  const clientId = requiredString(raw, ["clientId", "client_id"], "clientId", 512);
  const clientSecret = requiredString(raw, ["clientSecret", "client_secret"], "clientSecret", 512);
  const accessToken = requiredString(raw, ["accessToken", "access_token"], "accessToken", 16384);
  const refreshToken = requiredString(raw, ["refreshToken", "refresh_token"], "refreshToken", 16384);
  const expiresAt = parseExpiresAt(raw);
  const subject = requiredString(raw, ["subject"], "subject", 256);
  const email = requiredString(raw, ["email"], "email", 320);
  if (!email.includes("@")) invalidField("email");
  const project = requiredString(raw, ["project"], "project", 256);
  const plan = optionalString(raw, ["plan"], "plan", 80);
  const tier = optionalString(raw, ["tier"], "tier", 80);
  return { clientId, clientSecret, accessToken, refreshToken, expiresAt, subject, email, project, plan, tier };
}

// 接受 OmniProxy 导出脚本的 {accounts:[...]}、单个账号对象、{account:{...}} 或对象数组。
export function parseImportEntries(text: string): Record<string, unknown>[] {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_JSON_BYTES) {
    throw failure("invalid_import", 400, "导入内容必须是单个不超过 1 MiB 的 JSON 文件");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw failure("invalid_import", 400, "导入文件不是合法 JSON invalid import JSON");
  }
  let list: unknown[];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed.accounts)) {
    if (parsed.format !== undefined && parsed.format !== IMPORT_FORMAT) {
      throw failure("invalid_import", 400, "不支持的导入格式 unsupported import format");
    }
    if (parsed.version !== undefined && parsed.version !== IMPORT_VERSION) {
      throw failure("invalid_import", 400, "不支持的导入版本 unsupported import version");
    }
    list = parsed.accounts;
  } else if (isPlainObject(parsed) && isPlainObject(parsed.account)) {
    list = [parsed.account];
  } else if (isPlainObject(parsed)) {
    list = [parsed];
  } else {
    throw failure("invalid_import", 400, "导入文件格式无效 invalid import file");
  }
  if (list.length === 0) throw failure("invalid_import", 400, "导入文件没有账号 no accounts in import file");
  if (list.length > MAX_IMPORT_ACCOUNTS) {
    throw failure("invalid_import", 400, "一次导入的账号过多 too many accounts in import file");
  }
  return list.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw failure("invalid_import", 400, `第 ${index + 1} 个账号格式无效 invalid account entry`);
    }
    return entry;
  });
}

function importFailure(error: unknown): AuthCallbackResult {
  if (isPluginError(error)) {
    return {
      type: "failed",
      error: error.message,
      code: error.code,
      ...(error.blockers ? { blockers: error.blockers } : {}),
      ...(error.category === "cancelled" ? { cancelled: true } : {}),
    };
  }
  if (error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message))) {
    return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
  }
  return { type: "failed", error: "导入失败 import failed", code: "import_failed" };
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    const value = JSON.parse(text + decoder.decode());
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function deadline(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function projectFromBody(body: Record<string, unknown>): string {
  const raw = body.cloudaicompanionProject;
  if (typeof raw === "string") return raw.trim();
  if (isPlainObject(raw) && typeof raw.id === "string") return raw.id.trim();
  return "";
}

function tierFromBody(body: Record<string, unknown>): string {
  const paid = isPlainObject(body.paidTier) && typeof body.paidTier.id === "string" ? body.paidTier.id.trim() : "";
  if (paid) return paid;
  const current = isPlainObject(body.currentTier) && typeof body.currentTier.id === "string" ? body.currentTier.id.trim() : "";
  return current;
}

function defaultTierFromBody(body: Record<string, unknown>): string {
  const allowed = Array.isArray(body.allowedTiers) ? body.allowedTiers : [];
  for (const item of allowed) {
    if (isPlainObject(item) && item.isDefault === true && typeof item.id === "string" && item.id.trim().length > 0) {
      return item.id.trim();
    }
  }
  for (const item of allowed) {
    if (isPlainObject(item) && typeof item.id === "string" && item.id.trim().length > 0) return item.id.trim();
  }
  return "";
}

// loadCodeAssist 没有返回项目时，按官方客户端的 onboardUser 流程初始化并等待完成。
async function onboardProject(
  runtime: ResolvedRuntime,
  accessToken: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const tier = defaultTierFromBody(body);
  if (!tier || tier.length > 80) return "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (signal?.aborted) return "";
    const scope = deadline(signal, 30000);
    let project = "";
    let done = false;
    try {
      const response = await runtime.transport(`${runtime.endpoints.inference}/v1internal:onboardUser`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": UPSTREAM_USER_AGENT,
          "x-goog-api-client": "gl-node/22.21.1",
        },
        body: JSON.stringify({
          tier_id: tier,
          metadata: { ide_type: "ANTIGRAVITY", ide_version: "2.23.0", ide_name: "antigravity" },
        }),
        signal: scope.signal,
        redirect: "manual",
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return "";
      }
      const payload = await readJsonObject(response);
      const inner = isPlainObject(payload?.response) ? payload.response : payload;
      project = inner ? projectFromBody(inner) : "";
      done = payload?.done === true;
    } catch {
      return "";
    } finally {
      scope.cleanup();
    }
    if (done) return project;
    if (attempt < 4) {
      try {
        await runtime.sleep(1000, signal);
      } catch {
        return "";
      }
    }
  }
  return "";
}

export async function importAuthorization(input: {
  runtime: ResolvedRuntime;
  raw: Record<string, unknown>;
  signal?: AbortSignal;
  existingAccount?: ExistingAuthorization;
  resolveExisting?: (subject: string) => ExistingAuthorization | undefined;
}): Promise<AuthCallbackResult> {
  const { runtime } = input;
  if (input.signal?.aborted) {
    return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
  }
  let entry: ImportedCredential;
  try {
    entry = parseImportedCredential(input.raw);
  } catch (error) {
    return importFailure(error);
  }
  try {
    let accessToken = entry.accessToken;
    let refreshToken = entry.refreshToken;
    let expiresAt = entry.expiresAt;
    if (expiresAt <= runtime.now() + 60_000) {
      const scope = deadline(input.signal, 30000);
      try {
        const token = await refreshOAuthToken({
          runtime,
          refreshToken,
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
          signal: scope.signal,
        });
        accessToken = token.accessToken;
        refreshToken = token.refreshToken ?? refreshToken;
        expiresAt = token.expiresAt;
      } finally {
        scope.cleanup();
      }
    }
    if (input.signal?.aborted) {
      return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
    }

    const identityScope = deadline(input.signal, 30000);
    let identity: Record<string, unknown> | null;
    try {
      let response: Response;
      try {
        response = await runtime.transport(runtime.endpoints.userInfo, {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
          signal: identityScope.signal,
          redirect: "manual",
        });
      } catch {
        return { type: "failed", error: "身份验证失败 identity verification failed (network)", code: "identity_unavailable" };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return { type: "failed", error: "身份验证失败 identity verification failed", code: "identity_unavailable" };
      }
      identity = await readJsonObject(response);
    } finally {
      identityScope.cleanup();
    }
    const subject = typeof identity?.id === "string" ? identity.id.trim() : "";
    const email = typeof identity?.email === "string" ? identity.email.trim() : "";
    if (!subject || !email) {
      return { type: "failed", error: "身份信息不完整 identity subject/email missing", code: "invalid_identity" };
    }
    if (identity?.verified_email !== true) {
      return { type: "failed", error: "邮箱未验证 email not verified", code: "email_not_verified" };
    }
    if (subject !== entry.subject) {
      return {
        type: "failed",
        error: "导入凭据主体与令牌身份不一致 credential subject mismatch",
        code: "subject_changed",
      };
    }

    const projectScope = deadline(input.signal, 30000);
    let projectBody: Record<string, unknown> | null;
    try {
      let response: Response;
      try {
        response = await runtime.transport(`${runtime.endpoints.control}/v1internal:loadCodeAssist`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": UPSTREAM_USER_AGENT,
          },
          body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
          signal: projectScope.signal,
          redirect: "manual",
        });
      } catch {
        return { type: "failed", error: "项目不可用或无访问权限 project unavailable (network)", code: "project_unavailable" };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return { type: "failed", error: "项目不可用或无访问权限 project unavailable/access denied", code: "project_unavailable" };
      }
      projectBody = await readJsonObject(response);
    } finally {
      projectScope.cleanup();
    }
    let project = projectBody ? projectFromBody(projectBody) : "";
    if (!project && projectBody) {
      project = await onboardProject(runtime, accessToken, projectBody, input.signal);
    }
    if (!project || project.length > 256) {
      return {
        type: "failed",
        error: "项目不可用或无访问权限 project unavailable (no accessible project)",
        code: "project_unavailable",
      };
    }
    const tierId = projectBody ? tierFromBody(projectBody) : "";
    const tier = tierId.length > 0 && tierId.length <= 80 ? tierId : entry.tier;
    const plan = planForTier(tier);

    const existing: ExistingAuthorization | undefined =
      input.existingAccount && (!input.existingAccount.subject || input.existingAccount.subject === subject)
        ? input.existingAccount
        : input.resolveExisting?.(subject);
    const authVersion = Buffer.from(runtime.randomBytes(16)).toString("hex");
    const credentialRef = `og-cred-${Buffer.from(runtime.randomBytes(16)).toString("hex")}`;
    const accountId = existing?.accountId ?? subject;
    if (input.signal?.aborted) {
      return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    const scopes = [...REQUIRED_SCOPES];
    const record = {
      credentialRef,
      expires: expiresAt,
      subject,
      email,
      project,
      plan,
      tier,
      authVersion,
      scopes,
      accountId,
    };
    const store = runtime.secretStore;
    if (!(store instanceof CredentialEnvelope) || !store.isProtected) {
      return { type: "failed", code: "credential_store_unavailable", error: "缺少受保护凭据存储 protected store" };
    }
    const secret: SecretRecord = {
      accessToken,
      refreshToken,
      expiresAt,
      subject,
      project,
      authVersion,
      email,
      plan,
      tier,
      clientId: entry.clientId,
      clientSecret: entry.clientSecret,
    };
    const sealed = await store.seal(credentialRef, secret).catch(() => {
      throw failure("credential_store_write_failed", 503, "凭据封装失败 credential store unavailable");
    });
    if (input.signal?.aborted) {
      return { type: "failed", error: "导入已取消 (cancelled)", code: "cancelled", cancelled: true };
    }
    return { type: "success", ...record, ...sealed };
  } catch (error) {
    return importFailure(error);
  }
}
