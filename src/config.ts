import type { ProviderConfigEntry, RoutingConfig } from "./types";

export const PROVIDER_ID = "omnigravity";
export const PROVIDER_NAME = "OmniGravity";
export const PROVIDER_NPM = "@ai-sdk/openai-compatible";
export const PROVIDER_API = "https://omnigravity.invalid/v1";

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

export function buildProviderConfigEntry(_options: ProviderConfigBuildOptions = {}): ProviderConfigEntry {
  throw new Error("NOT_IMPLEMENTED: buildProviderConfigEntry");
}

export function normalizePluginSettings(_raw: unknown): PluginSettings {
  throw new Error("NOT_IMPLEMENTED: normalizePluginSettings");
}
