import type { AccountCatalog, ResolvedModel } from "../types";

export const HELIUM_SPELLINGS: Record<string, string> = {
  "gemini-helium": "gemini-4-helium",
  "gemini-4-helium": "gemini-helium",
};

export const DEFAULT_EFFORT_ORDER = ["high", "medium", "low", "minimal", "xhigh", "ultra"] as const;

export const KNOWN_EFFORTS = new Set<string>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
]);

export interface ModelResolutionRequest {
  model: string;
  effort?: string;
  bodyEffort?: string;
}

export function modelFamily(_model: string): string {
  throw new Error("NOT_IMPLEMENTED: modelFamily");
}

export function resolveModelForAccount(_catalog: AccountCatalog, _request: ModelResolutionRequest): ResolvedModel {
  throw new Error("NOT_IMPLEMENTED: resolveModelForAccount");
}
