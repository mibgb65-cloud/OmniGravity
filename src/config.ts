import { failure } from "./errors";
import type { ModelEntry, ProviderConfigEntry, RoutingConfig } from "./types";

export const PROVIDER_ID = "omnigravity";
export const PROVIDER_NAME = "OmniGravity";
export const PROVIDER_NPM = "@ai-sdk/openai-compatible";
export const PROVIDER_API = "https://omnigravity.invalid/v1";
// 官方 Antigravity 协议按 User-Agent 识别客户端；缺失时真实接口返回 403 或不返回项目。
export const UPSTREAM_USER_AGENT = "antigravity/hub/2.23.0 linux/amd64 OmniGravity";

// 入站调用方白名单。值为空表示不限制；antigravity/agy 等 Antigravity 家族名称会展开为全部别名。
export const ANTIGRAVITY_CALLER_ALIASES = [
  "antigravity",
  "agy",
  "antigravity-cli",
  "antigravity-desktop",
  "antigravity-app",
  "agy-cli",
  "agy-desktop",
  "agy-app",
  "antigravity-client",
] as const;

export function isAntigravityCallerName(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (ANTIGRAVITY_CALLER_ALIASES as readonly string[]).includes(normalized);
}

export function isClaudeModelName(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  const modelId = normalized.slice(normalized.lastIndexOf("/") + 1);
  return modelId.startsWith("claude-");
}

export function parseAllowedCallers(raw: string | undefined): Set<string> {
  const allowed = new Set<string>();
  if (!raw) return allowed;
  for (const item of raw.split(/[,\s]+/)) {
    const value = item.trim().toLowerCase();
    if (!value) continue;
    if (isAntigravityCallerName(value)) {
      for (const alias of ANTIGRAVITY_CALLER_ALIASES) allowed.add(alias);
      continue;
    }
    allowed.add(value);
  }
  return allowed;
}

export const FIXED_ENDPOINTS = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  userInfo: "https://www.googleapis.com/oauth2/v2/userinfo",
  control: "https://cloudcode-pa.googleapis.com",
  inference: "https://daily-cloudcode-pa.googleapis.com",
} as const;

export interface PluginSettings {
  routing?: Partial<RoutingConfig>;
  allowQuotaAutoRead?: boolean;
  requestTimeoutMs?: number;
  catalogTimeoutMs?: number;
  quotaTimeoutMs?: number;
  oauthTimeoutMs?: number;
}

export interface ProviderConfigBuildOptions {
  models?: Record<string, unknown>;
}

export function buildProviderConfigEntry(options: ProviderConfigBuildOptions = {}): ProviderConfigEntry {
  return {
    name: PROVIDER_NAME,
    npm: PROVIDER_NPM,
    api: PROVIDER_API,
    website: "https://github.com/yetone/magpie",
    models: { ...((options.models ?? {}) as Record<string, ModelEntry>) },
  };
}

const VALID_MODES = new Set(["queue", "balanced"]);
const VALID_TIERS = new Set(["ultra-20x", "ultra-5x", "pro", "free"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePositiveNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw failure("configuration_unavailable", 500, `配置不可用：${name} 无效 (configuration unavailable)`);
  }
  return value;
}

export function normalizePluginSettings(raw: unknown): PluginSettings {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw failure("configuration_unavailable", 500, "配置不可用：设置必须是对象 (configuration unavailable)");
  }
  const settings: PluginSettings = {};
  if (raw.routing !== undefined) {
    if (!isPlainObject(raw.routing)) {
      throw failure("configuration_unavailable", 500, "配置不可用：路由设置无效 (configuration unavailable)");
    }
    const routing = raw.routing as Record<string, unknown>;
    if (routing.mode !== undefined && (typeof routing.mode !== "string" || !VALID_MODES.has(routing.mode))) {
      throw failure("configuration_unavailable", 500, "配置不可用：无效调度模式 (configuration unavailable)");
    }
    if (routing.preferredTier !== undefined && (typeof routing.preferredTier !== "string" || !VALID_TIERS.has(routing.preferredTier))) {
      throw failure("configuration_unavailable", 500, "配置不可用：无效套餐偏好 (configuration unavailable)");
    }
    if (routing.fixedAccount !== undefined && (typeof routing.fixedAccount !== "string" || routing.fixedAccount.length === 0)) {
      throw failure("configuration_unavailable", 500, "配置不可用：固定账号无效 (configuration unavailable)");
    }
    if (routing.autoSwitch !== undefined && typeof routing.autoSwitch !== "boolean") {
      throw failure("configuration_unavailable", 500, "配置不可用：自动切换设置无效 (configuration unavailable)");
    }
    settings.routing = { ...(routing as Partial<RoutingConfig>) };
  }
  if (raw.allowQuotaAutoRead !== undefined) {
    if (typeof raw.allowQuotaAutoRead !== "boolean") {
      throw failure("configuration_unavailable", 500, "配置不可用：额度自动读取设置无效 (configuration unavailable)");
    }
    settings.allowQuotaAutoRead = raw.allowQuotaAutoRead;
  }
  const requestTimeoutMs = validatePositiveNumber(raw.requestTimeoutMs, "requestTimeoutMs");
  const catalogTimeoutMs = validatePositiveNumber(raw.catalogTimeoutMs, "catalogTimeoutMs");
  const quotaTimeoutMs = validatePositiveNumber(raw.quotaTimeoutMs, "quotaTimeoutMs");
  const oauthTimeoutMs = validatePositiveNumber(raw.oauthTimeoutMs, "oauthTimeoutMs");
  if (requestTimeoutMs !== undefined) settings.requestTimeoutMs = requestTimeoutMs;
  if (catalogTimeoutMs !== undefined) settings.catalogTimeoutMs = catalogTimeoutMs;
  if (quotaTimeoutMs !== undefined) settings.quotaTimeoutMs = quotaTimeoutMs;
  if (oauthTimeoutMs !== undefined) settings.oauthTimeoutMs = oauthTimeoutMs;
  return settings;
}
