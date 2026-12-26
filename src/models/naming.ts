import { failure } from "../errors";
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

export function modelFamily(model: string): string {
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gpt-oss-")) return "gpt-oss";
  if (model.startsWith("gemini-")) return "gemini";
  return "other";
}

interface ParsedModelId {
  base: string;
  tiered: boolean;
  effort?: string;
}

function parseModelId(model: string): ParsedModelId {
  const tieredIndex = model.indexOf("-tiered");
  if (tieredIndex > 0) {
    const after = model.slice(tieredIndex + "-tiered".length);
    if (after === "") {
      return { base: model.slice(0, tieredIndex), tiered: true };
    }
    if (after.startsWith("-")) {
      const effort = after.slice(1);
      if (effort.length > 0) {
        return { base: model.slice(0, tieredIndex), tiered: true, effort };
      }
    }
  }
  const lastDash = model.lastIndexOf("-");
  if (lastDash > 0) {
    const suffix = model.slice(lastDash + 1);
    if (KNOWN_EFFORTS.has(suffix)) {
      return { base: model.slice(0, lastDash), tiered: false, effort: suffix };
    }
  }
  return { base: model, tiered: false };
}

function spellingsFor(base: string): string[] {
  const alternate = HELIUM_SPELLINGS[base];
  return alternate ? [base, alternate] : [base];
}

function layerSuffix(tiered: boolean): string {
  return tiered ? "-tiered" : "";
}

export function geminiBaseForTier(id: string): string | undefined {
  const { base, tiered, effort } = parseModelId(id);
  // 只展示无 effort 时也能解析的基础 ID，不能把 tiered 档位当成普通档位。
  if (!DEFAULT_EFFORT_ORDER.some(level => level === effort)) return undefined;
  if (!base.startsWith("gemini-") || base.endsWith("-") || base.startsWith("gemini-pro-orchestrator")) return undefined;
  if (parseModelId(base).effort) return undefined;
  return base + layerSuffix(tiered);
}

function unavailable(model: string): never {
  throw failure("model_unavailable", 404, `模型不可用 model unavailable: ${model}`);
}

function routableEntry(catalog: AccountCatalog, id: string) {
  if (!catalog || !catalog.routable) return undefined;
  if (!Object.prototype.hasOwnProperty.call(catalog.routable, id)) return undefined;
  return catalog.routable[id];
}

function selectableIds(catalog: AccountCatalog): Set<string> {
  const set = new Set<string>();
  if (Array.isArray(catalog.published)) {
    for (const entry of catalog.published) {
      // 补充展示的角色和基础 ID 都不是上游可选项，不参与档位推断。
      if (entry?.selected && typeof entry.id === "string") set.add(entry.id);
    }
  }
  return set;
}

function selectableEntry(catalog: AccountCatalog, id: string, selectable: Set<string>) {
  if (!selectable.has(id)) return undefined;
  return routableEntry(catalog, id);
}

function unsupportedEffort(model: string, effort: string): never {
  throw failure("unsupported_effort", 400, `不支持的档位 unsupported effort: ${effort} (model ${model})`);
}

function familyExistsInLayer(
  catalog: AccountCatalog,
  variants: string[],
  tiered: boolean,
  selectable: Set<string>,
): boolean {
  for (const id of Object.keys(catalog.routable)) {
    if (!selectable.has(id)) continue;
    const parsed = parseModelId(id);
    if (parsed.tiered !== tiered) continue;
    if (variants.includes(parsed.base)) return true;
  }
  return false;
}

export function resolveModelForAccount(catalog: AccountCatalog, request: ModelResolutionRequest): ResolvedModel {
  if (!catalog) unavailable(request?.model ?? "");
  const model = request?.model;
  if (typeof model !== "string" || model.length === 0) unavailable(String(model ?? ""));

  const exactEntry = routableEntry(catalog, model);
  if (exactEntry) {
    return {
      requestedModel: model,
      upstreamModel: model,
      exact: true,
      family: exactEntry.family ?? modelFamily(model),
      tiered: /-tiered(?:-|$)/.test(model),
    };
  }

  const parsed = parseModelId(model);
  const variants = spellingsFor(parsed.base);
  const tiered = parsed.tiered;
  const suffix = layerSuffix(tiered);
  const selectable = selectableIds(catalog);
  const explicitEffort = request.effort ?? request.bodyEffort;
  if (explicitEffort !== undefined && !KNOWN_EFFORTS.has(explicitEffort)) {
    unsupportedEffort(model, explicitEffort);
  }
  const effectiveEffort = parsed.effort ?? explicitEffort;

  if (effectiveEffort !== undefined) {
    if (!KNOWN_EFFORTS.has(effectiveEffort)) {
      unsupportedEffort(model, effectiveEffort);
    }
    for (const variant of variants) {
      const candidate = `${variant}${suffix}-${effectiveEffort}`;
      const entry = selectableEntry(catalog, candidate, selectable);
      if (entry) {
        return {
          requestedModel: model,
          upstreamModel: candidate,
          exact: false,
          family: entry.family ?? modelFamily(candidate),
          effort: effectiveEffort,
          tiered,
        };
      }
    }
    if (explicitEffort !== undefined && familyExistsInLayer(catalog, variants, tiered, selectable)) {
      unsupportedEffort(model, effectiveEffort);
    }
    unavailable(model);
  }

  for (const variant of variants) {
    const bareCandidate = `${variant}${suffix}`;
    const bareEntry = selectableEntry(catalog, bareCandidate, selectable);
    if (bareEntry) {
      return {
        requestedModel: model,
        upstreamModel: bareCandidate,
        exact: false,
        family: bareEntry.family ?? modelFamily(bareCandidate),
        tiered,
      };
    }
  }

  for (const effort of DEFAULT_EFFORT_ORDER) {
    for (const variant of variants) {
      const candidate = `${variant}${suffix}-${effort}`;
      const entry = selectableEntry(catalog, candidate, selectable);
      if (entry) {
        return {
          requestedModel: model,
          upstreamModel: candidate,
          exact: false,
          family: entry.family ?? modelFamily(candidate),
          effort,
          tiered,
        };
      }
    }
  }

  unavailable(model);
}
