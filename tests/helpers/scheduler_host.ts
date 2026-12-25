import { SingleScheduler } from "../../src/routing/scheduler";
import type { SchedulerDeps } from "../../src/routing/scheduler";
import { CatalogStore, parseAvailableModels } from "../../src/models/catalog";
import { QuotaStore } from "../../src/quota/quota";
import { CooldownStore } from "../../src/routing/cooldown";
import { failure } from "../../src/errors";
import type { AttemptContext, AttemptOutcome, CandidateAccount, ChatCompletionRequest } from "../../src/types";
import { availableModelsRaw } from "./fixtures";
import type { FakeMagpieHost } from "./fake_host";

export interface HostSchedulerOptions {
  accountIds: string[];
  now?: () => number;
  maxAttempts?: number;
  refreshQuota?: SchedulerDeps["refreshQuota"];
  generate?: (ctx: AttemptContext) => Promise<AttemptOutcome>;
  catalogs?: CatalogStore;
  quotas?: QuotaStore;
  cooldowns?: CooldownStore;
}

// Simulated single-scheduler contract harness: this constructs the plugin's
// SingleScheduler and rebuilds catalogs/quotas in memory for algorithm tests.
// It is NOT Magpie v0.1.7582's real host routing; host expressibility limits
// are checked separately in H04 (real host shape must block unsupported
// routing constraints rather than adding a second scheduler).
export interface WiredScheduler {
  simulated: true;
  scheduler: SingleScheduler;
  catalogs: CatalogStore;
  quotas: QuotaStore;
  cooldowns: CooldownStore;
  accounts: CandidateAccount[];
  generateCalls: AttemptContext[];
}

export async function outcomeFromPluginResponse(response: Response): Promise<AttemptOutcome> {
  if (response.status >= 200 && response.status < 300) {
    return { kind: "success", response };
  }
  const text = await response.clone().text();
  const retryAfter = response.headers.get("retry-after") ?? undefined;
  let code = "upstream_error";
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string } };
    if (typeof parsed?.error?.code === "string" && parsed.error.code.length > 0) code = parsed.error.code;
  } catch {
    // keep fallback
  }
  let bodyKind = "unknown";
  // Policy/safety refusal takes precedence over any rate-limit wording in
  // the same error body; it must never trigger account switching.
  if (code === "policy_rejected" || /policy|safety|prohibited|blocklist|recitation|spii/i.test(text)) {
    bodyKind = "policy_refusal";
  } else if (response.status === 429) {
    if (code === "account_rate_limited" || /exhausted your capacity|quota will reset after/i.test(text)) bodyKind = "subscription_rate_limit";
    else if (code === "project_rate_limited" || /shared project|project quota|project_rate/i.test(text)) bodyKind = "shared_project_rate_limit";
    else bodyKind = "unknown_429";
  }
  return {
    kind: "error",
    status: response.status,
    bodyKind,
    retryAfter,
    error: failure(code, response.status, "plugin response error"),
  };
}

export async function wireSimulatedScheduler(host: FakeMagpieHost, options: HostSchedulerOptions): Promise<WiredScheduler> {
  const accounts: CandidateAccount[] = [];
  const initialCatalogs: ReturnType<typeof parseAvailableModels>[] = [];
  for (const id of options.accountIds) {
    const auth = host.authRecord(id);
    const account: CandidateAccount = {
      id,
      authVersion: auth.authVersion,
      project: auth.project ?? `project-${id}`,
      plan: auth.plan ?? "Ultra 20x",
      enabled: host.accounts.get(id)?.enabled !== false,
      authorized: true,
      providerId: "omnigravity",
    };
    accounts.push(account);
    const models = await host.models(id, { refresh: true });
    const raw = availableModelsRaw(Object.keys(models));
    initialCatalogs.push(
      parseAvailableModels(raw, {
        accountId: id,
        authVersion: account.authVersion,
        project: account.project,
        now: host.clock.now(),
      }),
    );
  }
  const catalogs = options.catalogs ?? new CatalogStore(initialCatalogs);
  const quotas = options.quotas ?? new QuotaStore();
  const cooldowns = options.cooldowns ?? new CooldownStore();
  const generateCalls: AttemptContext[] = [];
  const generate =
    options.generate ??
    (async (ctx: AttemptContext): Promise<AttemptOutcome> => {
      const response = await host.chat(ctx.account.id, ctx.request as unknown as Record<string, unknown>);
      return outcomeFromPluginResponse(response);
    });
  const scheduler = new SingleScheduler({
    now: options.now ?? host.clock.now,
    catalogs,
    quotas,
    cooldowns,
    generate: async (ctx) => {
      generateCalls.push(ctx);
      return generate(ctx);
    },
    refreshQuota: options.refreshQuota,
    maxAttempts: options.maxAttempts,
  });
  return { simulated: true, scheduler, catalogs, quotas, cooldowns, accounts, generateCalls };
}

export function makeRequest(model = "gemini-helium-high"): ChatCompletionRequest {
  return { model, messages: [{ role: "user", content: "hi" }] };
}
