import type {
  AttemptContext,
  AttemptOutcome,
  CandidateAccount,
  ChatCompletionRequest,
  ResolvedModel,
  RoutingConfig,
  SchedulerResult,
} from "../types";
import type { CatalogStore } from "../models/catalog";
import type { QuotaStore } from "../quota/quota";
import type { CooldownStore } from "./cooldown";

export interface SchedulerDeps {
  now: () => number;
  catalogs: CatalogStore;
  quotas: QuotaStore;
  cooldowns: CooldownStore;
  generate: (ctx: AttemptContext) => Promise<AttemptOutcome>;
  refreshQuota?: (account: CandidateAccount, resolvedModel: ResolvedModel) => Promise<void>;
  maxAttempts?: number;
}

export interface SchedulerRunInput {
  request: ChatCompletionRequest;
  accounts: CandidateAccount[];
  config: RoutingConfig;
  signal?: AbortSignal;
  context?: Record<string, unknown>;
}

export function validateRoutingConfig(_raw: unknown): RoutingConfig {
  throw new Error("NOT_IMPLEMENTED: validateRoutingConfig");
}

export class SingleScheduler {
  constructor(_deps: SchedulerDeps) {}

  async run(_input: SchedulerRunInput): Promise<SchedulerResult> {
    throw new Error("NOT_IMPLEMENTED: SingleScheduler.run");
  }
}
