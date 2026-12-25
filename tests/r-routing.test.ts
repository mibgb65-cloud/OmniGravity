import { test, expect } from "bun:test";
import { SingleScheduler, validateRoutingConfig } from "../src/routing/scheduler";
import type { SchedulerDeps } from "../src/routing/scheduler";
import { CooldownStore } from "../src/routing/cooldown";
import {
  MAX_QUOTA_WINDOW_MS,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  resolveRateLimitCooldown,
} from "../src/routing/retry_after";
import { CatalogStore } from "../src/models/catalog";
import { QuotaStore } from "../src/quota/quota";
import { failure, isPluginError } from "../src/errors";
import type {
  AttemptContext,
  AttemptOutcome,
  CandidateAccount,
  QuotaGroup,
  QuotaSnapshot,
  RoutingConfig,
} from "../src/types";
import { createFakeHost } from "./helpers/fake_host";
import { accountCatalog, jsonResponse, quotaSnapshot } from "./helpers/fixtures";
import { deferred, waitUntil } from "./helpers/async";
import { T } from "./helpers/clock";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const REQUEST = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };

function candidate(id: string, overrides: Partial<CandidateAccount> = {}): CandidateAccount {
  return {
    id,
    authVersion: "v1",
    project: `project-${id}`,
    plan: "Ultra 20x",
    enabled: true,
    authorized: true,
    providerId: "omnigravity",
    ...overrides,
  };
}

function success(text = "ok"): AttemptOutcome {
  return {
    kind: "success",
    response: jsonResponse({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: Math.floor(T / 1000),
      model: "gemini-helium-high",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    }),
  };
}

function subscriptionRateLimit(retryAfter?: string | number, error?: PluginErrorLike): AttemptOutcome {
  return {
    kind: "error",
    status: 429,
    bodyKind: "subscription_rate_limit",
    retryAfter,
    error: error as AttemptOutcome["error"],
  };
}

type PluginErrorLike = ReturnType<typeof failure>;

function makeScheduler(options: {
  accounts: string[];
  models?: string[];
  quotas?: QuotaStore;
  cooldowns?: CooldownStore;
  now?: () => number;
  generate: SchedulerDeps["generate"];
  refreshQuota?: SchedulerDeps["refreshQuota"];
  maxAttempts?: number;
}): SingleScheduler {
  const catalogs = new CatalogStore(
    options.accounts.map((id) => accountCatalog(id, `project-${id}`, options.models ?? ["gemini-helium-high"])),
  );
  return new SingleScheduler({
    now: options.now ?? (() => T),
    catalogs,
    quotas: options.quotas ?? new QuotaStore(),
    cooldowns: options.cooldowns ?? new CooldownStore(),
    generate: options.generate,
    refreshQuota: options.refreshQuota,
    maxAttempts: options.maxAttempts,
  });
}

function errorOf(result: { error?: unknown }): PluginErrorLike {
  if (!result.error) throw new Error("expected scheduler error");
  if (!isPluginError(result.error)) throw result.error as Error;
  return result.error;
}

function group(name: string, remainingFraction: number, resetAt: number): QuotaGroup {
  return {
    name,
    buckets: [
      {
        id: `${name}-bucket`,
        name: "5 hours",
        window: "5h",
        remainingFraction,
        remainingPercent: remainingFraction * 100,
        resetsAt: new Date(resetAt).toISOString(),
      },
    ],
  };
}

function quotaWith(accountId: string, remainingFraction: number, resetAt: number): QuotaSnapshot {
  return quotaSnapshot(accountId, "v1", [group("Gemini Models", remainingFraction, resetAt)]);
}

test("R01 queue mode keeps selecting A while healthy and moves to B only when A is unavailable", async () => {
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return success();
    },
  });
  for (let index = 0; index < 3; index += 1) {
    const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
    expect(result.ok).toBe(true);
  }
  expect(attempts).toEqual(["A", "A", "A"]);

  const attempts2: string[] = [];
  const cooldowns = new CooldownStore([
    { accountId: "A", authVersion: "v1", model: "gemini-helium-high", until: T + MINUTE, code: "rate_limited" },
  ]);
  const scheduler2 = makeScheduler({
    accounts: ["A", "B"],
    cooldowns,
    generate: async (ctx) => {
      attempts2.push(ctx.account.id);
      return success();
    },
  });
  const result2 = await scheduler2.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(result2.ok).toBe(true);
  expect(attempts2).toEqual(["B"]);
});

test("R02 balanced mode alternates A,B,A,B from initial cursor A and sends only B while A cools down", async () => {
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return success();
    },
  });
  for (let index = 0; index < 4; index += 1) {
    const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "balanced" } });
    expect(result.ok).toBe(true);
  }
  expect(attempts).toEqual(["A", "B", "A", "B"]);

  const attempts2: string[] = [];
  const cooldowns = new CooldownStore([
    { accountId: "A", authVersion: "v1", model: "gemini-helium-high", until: T + MINUTE, code: "rate_limited" },
  ]);
  const scheduler2 = makeScheduler({
    accounts: ["A", "B"],
    cooldowns,
    generate: async (ctx) => {
      attempts2.push(ctx.account.id);
      return success();
    },
  });
  for (let index = 0; index < 3; index += 1) {
    const result = await scheduler2.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "balanced" } });
    expect(result.ok).toBe(true);
  }
  expect(attempts2).toEqual(["B", "B", "B"]);
});

test("R03 applies explicit plan tier preference in queue order, balances only preferred healthy accounts and never guesses from bare Ultra", async () => {
  const accounts = [
    candidate("A", { plan: "Ultra 5x" }),
    candidate("B", { plan: "Ultra 20x" }),
    candidate("C", { plan: "g1-ultra-tier" }),
  ];
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A", "B", "C"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  const queue = await scheduler.run({
    request: REQUEST,
    accounts,
    config: { mode: "queue", preferredTier: "ultra-20x" },
  });
  expect(queue.ok).toBe(false);
  expect(attempts).toEqual(["B", "C", "A"]);

  const balancedAttempts: string[] = [];
  const balanced = makeScheduler({
    accounts: ["A", "B", "C"],
    generate: async (ctx) => {
      balancedAttempts.push(ctx.account.id);
      return success();
    },
  });
  for (let index = 0; index < 4; index += 1) {
    await balanced.run({ request: REQUEST, accounts, config: { mode: "balanced", preferredTier: "ultra-20x" } });
  }
  expect(balancedAttempts.every((id) => id === "B" || id === "C")).toBe(true);
  expect(new Set(balancedAttempts)).toEqual(new Set(["B", "C"]));

  const cooldowns = new CooldownStore([
    { accountId: "B", authVersion: "v1", model: "gemini-helium-high", until: T + MINUTE, code: "rate_limited" },
    { accountId: "C", authVersion: "v1", model: "gemini-helium-high", until: T + MINUTE, code: "rate_limited" },
  ]);
  const fallbackAttempts: string[] = [];
  const fallback = makeScheduler({
    accounts: ["A", "B", "C"],
    cooldowns,
    generate: async (ctx) => {
      fallbackAttempts.push(ctx.account.id);
      return success();
    },
  });
  const fallbackResult = await fallback.run({ request: REQUEST, accounts, config: { mode: "balanced", preferredTier: "ultra-20x" } });
  expect(fallbackResult.ok).toBe(true);
  expect(fallbackAttempts).toEqual(["A"]);

  const bareAttempts: string[] = [];
  const bare = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      bareAttempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  await bare.run({
    request: REQUEST,
    accounts: [candidate("A", { plan: "Ultra" }), candidate("B", { plan: "Ultra 20x" })],
    config: { mode: "queue", preferredTier: "ultra-20x" },
  });
  expect(bareAttempts).toEqual(["B", "A"]);

  const proAttempts: string[] = [];
  const pro = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      proAttempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  await pro.run({
    request: REQUEST,
    accounts: [candidate("A", { plan: "Pro" }), candidate("B", { plan: "Free" })],
    config: { mode: "queue", preferredTier: "pro" },
  });
  expect(proAttempts).toEqual(["A", "B"]);
});

test("R04 fixed account skips reordering and predictive prescreening, tries legal A once and never falls over to B", async () => {
  const attempts: string[] = [];
  const quotas = new QuotaStore([quotaWith("A", 0, T + 20 * MINUTE)]);
  const scheduler = makeScheduler({
    accounts: ["A", "B"],
    quotas,
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return success();
    },
  });
  const result = await scheduler.run({
    request: REQUEST,
    accounts: [candidate("A", { plan: "Ultra 5x" }), candidate("B", { plan: "Ultra 20x" })],
    config: { mode: "balanced", preferredTier: "ultra-20x", fixedAccount: "A" },
  });
  expect(result.ok).toBe(true);
  expect(attempts).toEqual(["A"]);

  const attempts2: string[] = [];
  const scheduler2 = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      attempts2.push(ctx.account.id);
      return subscriptionRateLimit("90");
    },
  });
  const rejected = await scheduler2.run({
    request: REQUEST,
    accounts: [candidate("A", { plan: "Ultra 5x" }), candidate("B", { plan: "Ultra 20x" })],
    config: { mode: "queue", preferredTier: "ultra-20x", fixedAccount: "A" },
  });
  expect(rejected.ok).toBe(false);
  expect(attempts2).toEqual(["A"]);
  const error = errorOf(rejected);
  expect(error.status).toBe(429);
  expect(error.category).toBe("rate_limit");

  for (const blocked of [candidate("A", { enabled: false }), candidate("A", { authorized: false })]) {
    const blockedAttempts: string[] = [];
    const blockedScheduler = makeScheduler({
      accounts: ["A", "B"],
      generate: async (ctx) => {
        blockedAttempts.push(ctx.account.id);
        return success();
      },
    });
    const blockedResult = await blockedScheduler.run({
      request: REQUEST,
      accounts: [blocked, candidate("B")],
      config: { mode: "queue", fixedAccount: "A" },
    });
    expect(blockedResult.ok).toBe(false);
    expect(errorOf(blockedResult).code).toBe("fixed_account_unavailable");
    expect(blockedAttempts).toEqual([]);
  }
});

test("R05 fixed account reports missing, disabled, unauthorized or missing-model reasons with zero generation calls", async () => {
  const cases: Array<{
    name: string;
    accounts: CandidateAccount[];
    fixed: string;
    modelsA?: string[];
    modelsB?: string[];
    expectedCode: string;
  }> = [
    { name: "missing", accounts: [candidate("A"), candidate("B")], fixed: "Z", expectedCode: "fixed_account_unavailable" },
    { name: "disabled", accounts: [candidate("A", { enabled: false }), candidate("B")], fixed: "A", expectedCode: "fixed_account_unavailable" },
    { name: "unauthorized", accounts: [candidate("A", { authorized: false }), candidate("B")], fixed: "A", expectedCode: "fixed_account_unavailable" },
    { name: "model-missing", accounts: [candidate("A"), candidate("B")], fixed: "A", modelsA: ["gemini-helium-medium"], modelsB: ["gemini-helium-high"], expectedCode: "model_unavailable" },
  ];
  for (const item of cases) {
    const attempts: string[] = [];
    const catalogs = new CatalogStore([
      accountCatalog("A", "project-A", item.modelsA ?? ["gemini-helium-high"]),
      accountCatalog("B", "project-B", item.modelsB ?? ["gemini-helium-high"]),
    ]);
    const scheduler = new SingleScheduler({
      now: () => T,
      catalogs,
      quotas: new QuotaStore(),
      cooldowns: new CooldownStore(),
      generate: async (ctx) => {
        attempts.push(ctx.account.id);
        return success();
      },
    });
    const result = await scheduler.run({ request: REQUEST, accounts: item.accounts, config: { mode: "queue", fixedAccount: item.fixed } });
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe(item.expectedCode);
    expect(attempts).toEqual([]);
  }
});

test("R06 deduplicates identity, excludes other pools and stops on configuration or auth-version mutation", async () => {
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  const accounts = [
    candidate("A"),
    candidate("A"),
    candidate("B", { apiKey: true }),
    candidate("C", { providerId: "other-provider" }),
    candidate("D", { source: "other-source" }),
    candidate("E", { billingMode: "other-billing" }),
    candidate("F", { region: "other-region" }),
  ];
  const result = await scheduler.run({ request: REQUEST, accounts, config: { mode: "queue" } });
  expect(result.ok).toBe(false);
  expect(attempts).toEqual(["A"]);

  const mutatedAccounts = [candidate("A"), candidate("B")];
  const mutatedAttempts: string[] = [];
  const scheduler2 = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      mutatedAttempts.push(ctx.account.id);
      mutatedAccounts[0].authVersion = "v2";
      return subscriptionRateLimit("60");
    },
  });
  const changed = await scheduler2.run({ request: REQUEST, accounts: mutatedAccounts, config: { mode: "queue" } });
  expect(changed.ok).toBe(false);
  expect(errorOf(changed).code).toBe("route_configuration_changed");
  expect(mutatedAttempts).toEqual(["A"]);
});

test("R07 returns 429 account_pool_cooling with the minimum Retry-After and does not disguise missing account or model", async () => {
  let generateCalls = 0;
  const cooldowns = new CooldownStore([
    { accountId: "A", authVersion: "v1", model: "gemini-helium-high", until: T + 120_000, code: "rate_limited" },
    { accountId: "B", authVersion: "v1", model: "gemini-helium-high", until: T + 30_000, code: "rate_limited" },
  ]);
  const scheduler = makeScheduler({
    accounts: ["A", "B"],
    cooldowns,
    generate: async () => {
      generateCalls += 1;
      return success();
    },
  });
  const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(result.ok).toBe(false);
  const error = errorOf(result);
  expect(error.code).toBe("account_pool_cooling");
  expect(error.status).toBe(429);
  expect(error.retryAfter).toBe(30);
  expect(generateCalls).toBe(0);

  const noAccounts = await scheduler.run({ request: REQUEST, accounts: [], config: { mode: "queue" } });
  expect(noAccounts.ok).toBe(false);
  expect(errorOf(noAccounts).code).not.toBe("account_pool_cooling");
  expect(generateCalls).toBe(0);

  const missingModel = await scheduler.run({
    request: { model: "gemini-4-helium-high", messages: [{ role: "user", content: "hi" }] },
    accounts: [candidate("A")],
    config: { mode: "queue" },
  });
  expect(missingModel.ok).toBe(false);
  expect(errorOf(missingModel).code).not.toBe("account_pool_cooling");
  expect(generateCalls).toBe(0);
});

test("R08 tries A then B once on explicit subscription rate limit, cools A for 120s and triggers one merged quota refresh", async () => {
  const attempts: string[] = [];
  let refreshCalls = 0;
  const refreshed: string[] = [];
  const cooldowns = new CooldownStore();
  const scheduler = makeScheduler({
    accounts: ["A", "B"],
    cooldowns,
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      if (ctx.account.id === "A") return subscriptionRateLimit("120", failure("rate_limited", 429, "upstream rate limited"));
      return success();
    },
    refreshQuota: async (account) => {
      refreshCalls += 1;
      refreshed.push(account.id);
    },
  });
  const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(result.ok).toBe(true);
  expect(attempts).toEqual(["A", "B"]);
  expect(refreshCalls).toBe(1);
  expect(refreshed).toEqual(["A"]);
  const cooldown = cooldowns.get("A", "gemini-helium-high");
  expect(cooldown?.until).toBe(T + 120_000);
  expect(cooldown?.authVersion).toBe("v1");
  expect(cooldowns.get("A", "gemini-other-model")).toBeUndefined();
  expect(cooldowns.get("B", "gemini-helium-high")).toBeUndefined();
});

test("R09 resolves Retry-After seconds/date, reliable reset and 60s fallback with 24h/8d caps", async () => {
  expect(parseRetryAfter("90", T)).toBe(90_000);
  expect(parseRetryAfter(new Date(T + 90_000).toUTCString(), T)).toBe(90_000);
  expect(parseRetryAfter(String(MAX_RETRY_AFTER_MS / 1000), T)).toBe(MAX_RETRY_AFTER_MS);
  expect(parseRetryAfter(String(MAX_RETRY_AFTER_MS / 1000 + 1), T)).toBeNull();
  expect(parseRetryAfter(new Date(T + 25 * HOUR).toUTCString(), T)).toBeNull();
  expect(parseRetryAfter(new Date(T - 1000).toUTCString(), T)).toBeNull();
  expect(parseRetryAfter("-5", T)).toBeNull();
  expect(parseRetryAfter("abc", T)).toBeNull();
  expect(parseRetryAfter("999999999999999999999", T)).toBeNull();
  expect(resolveRateLimitCooldown({ retryAfter: new Date(T + 90_000).toUTCString(), now: T })).toBe(90_000);
  expect(resolveRateLimitCooldown({ quotaResetAt: T + 20 * MINUTE, now: T })).toBe(20 * MINUTE);
  expect(resolveRateLimitCooldown({ now: T })).toBe(60_000);
  expect(resolveRateLimitCooldown({ retryAfter: "invalid", quotaResetAt: T + 9 * DAY, now: T })).toBe(60_000);
  expect(resolveRateLimitCooldown({ quotaResetAt: T + MAX_QUOTA_WINDOW_MS, now: T })).toBe(MAX_QUOTA_WINDOW_MS);
  expect(resolveRateLimitCooldown({ retryAfter: "90", quotaResetAt: T + 20 * MINUTE, now: T })).toBe(90_000);

  const cooldowns2 = new CooldownStore();
  const scheduler2 = makeScheduler({
    accounts: ["A"],
    cooldowns: cooldowns2,
    generate: async () => subscriptionRateLimit(undefined),
  });
  await scheduler2.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  expect(cooldowns2.get("A", "gemini-helium-high")?.until).toBe(T + 60_000);
});

test("R10 returns the last real sanitized 429 instead of pool cooling when every attempted account is rejected", async () => {
  const scheduler = makeScheduler({
    accounts: ["A"],
    generate: async () => subscriptionRateLimit("77", failure("rate_limited", 429, "upstream rate limited")),
  });
  const single = await scheduler.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  expect(single.ok).toBe(false);
  const singleError = errorOf(single);
  expect(singleError.status).toBe(429);
  expect(singleError.code).not.toBe("account_pool_cooling");
  expect(singleError.retryAfter).toBe(77);

  const attempts: string[] = [];
  const scheduler2 = makeScheduler({
    accounts: ["A", "B"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return subscriptionRateLimit(ctx.account.id === "A" ? "50" : "33", failure("rate_limited", 429, "upstream rate limited"));
    },
  });
  const multi = await scheduler2.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(multi.ok).toBe(false);
  const multiError = errorOf(multi);
  expect(attempts).toEqual(["A", "B"]);
  expect(multiError.status).toBe(429);
  expect(multiError.code).not.toBe("account_pool_cooling");
  expect(multiError.retryAfter).toBe(33);
  expect(multiError.message).not.toContain("private-upstream-body");
});

test("R11 caps sequential rate-limit failover at three generations, honors disabled switching and avoids host/plugin multiplication", async () => {
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A", "B", "C", "D"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  const result = await scheduler.run({
    request: REQUEST,
    accounts: [candidate("A"), candidate("B"), candidate("C"), candidate("D")],
    config: { mode: "queue" },
  });
  expect(result.ok).toBe(false);
  expect(attempts).toEqual(["A", "B", "C"]);
  expect(attempts).not.toContain("D");

  const disabledAttempts: string[] = [];
  const disabled = makeScheduler({
    accounts: ["A", "B", "C", "D"],
    generate: async (ctx) => {
      disabledAttempts.push(ctx.account.id);
      return subscriptionRateLimit("60");
    },
  });
  const disabledResult = await disabled.run({
    request: REQUEST,
    accounts: [candidate("A"), candidate("B"), candidate("C"), candidate("D")],
    config: { mode: "queue", autoSwitch: false },
  });
  expect(disabledResult.ok).toBe(false);
  expect(disabledAttempts).toEqual(["A"]);

  const host = await createFakeHost();
  host.upstream.setGenerateHandler("A", () =>
    jsonResponse({ error: { message: "quota will reset after 2m" } }, 429, { "retry-after": "120" }),
  );
  const response = await host.chat("A", REQUEST);
  expect(response.status).toBe(429);
  expect(host.upstream.generateCalls.length).toBe(1);
});

test("R12 classifies 400/401/403/404/policy/unknown 429/shared limit/5xx/transport failures without switching or faking exhaustion", async () => {
  const cases: Array<{
    name: string;
    outcome: AttemptOutcome;
    category: string;
    code: string;
  }> = [
    { name: "400", outcome: { kind: "error", status: 400, bodyKind: "invalid_request" }, category: "input", code: "invalid_request" },
    { name: "401", outcome: { kind: "error", status: 401 }, category: "auth", code: "authentication_failed" },
    { name: "403", outcome: { kind: "error", status: 403 }, category: "permission", code: "permission_denied" },
    { name: "404", outcome: { kind: "error", status: 404 }, category: "model", code: "model_unavailable" },
    { name: "policy", outcome: { kind: "error", status: 400, bodyKind: "policy_refusal" }, category: "policy", code: "policy_rejected" },
    { name: "unknown-429", outcome: { kind: "error", status: 429, bodyKind: "unknown_429", retryAfter: "30" }, category: "rate_limit", code: "rate_limited" },
    { name: "shared-project", outcome: { kind: "error", status: 429, bodyKind: "shared_project_rate_limit" }, category: "rate_limit", code: "project_rate_limited" },
    { name: "503", outcome: { kind: "error", status: 503 }, category: "upstream", code: "upstream_unavailable" },
    { name: "transport-unknown", outcome: { kind: "error", status: 0, bodyKind: "transport_unknown" }, category: "transport_unknown", code: "upstream_result_unknown" },
  ];
  for (const item of cases) {
    const attempts: string[] = [];
    const cooldowns = new CooldownStore();
    const scheduler = makeScheduler({
      accounts: ["A", "B"],
      cooldowns,
      generate: async (ctx) => {
        attempts.push(ctx.account.id);
        if (ctx.account.id === "A") return item.outcome;
        return success();
      },
    });
    const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
    expect(result.ok).toBe(false);
    expect(attempts).toEqual(["A"]);
    const error = errorOf(result);
    expect(error.category).toBe(item.category);
    expect(error.code).toBe(item.code);
    expect(cooldowns.get("A", "gemini-helium-high")).toBeUndefined();
  }
});

test("R13 never replays an accepted 200 response or retries after cancellation", async () => {
  for (const chunked of [false, true]) {
    const attempts: string[] = [];
    const scheduler = makeScheduler({
      accounts: ["A", "B"],
      generate: async (ctx) => {
        attempts.push(ctx.account.id);
        if (ctx.account.id === "A") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              if (chunked) controller.enqueue(new TextEncoder().encode("partial"));
              controller.error(new Error("connection reset"));
            },
          });
          return {
            kind: "success",
            acceptedBeforeFailure: true,
            response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
          };
        }
        return success();
      },
    });
    const result = await scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
    expect(attempts).toEqual(["A"]);
    if (result.response) {
      await result.response.text().catch(() => undefined);
    }
  }

  {
    const attempts: string[] = [];
    const controller = new AbortController();
    const scheduler = makeScheduler({
      accounts: ["A", "B"],
      generate: async (ctx) => {
        attempts.push(ctx.account.id);
        if (ctx.account.id === "A") {
          return new Promise<AttemptOutcome>((_, reject) => {
            if (ctx.account && controller.signal.aborted) reject(new DOMException("Aborted", "AbortError"));
            controller.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        return success();
      },
    });
    const pending = scheduler.run({ request: REQUEST, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" }, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(attempts).toEqual(["A"]);
    expect(errorOf(result).category).toBe("cancelled");
  }

  {
    const attempts: string[] = [];
    const controller = new AbortController();
    const scheduler = makeScheduler({
      accounts: ["A", "B"],
      generate: async (ctx) => {
        attempts.push(ctx.account.id);
        if (ctx.account.id === "A") {
          controller.abort();
          return subscriptionRateLimit("60");
        }
        return success();
      },
    });
    const result = await scheduler.run({
      request: REQUEST,
      accounts: [candidate("A"), candidate("B")],
      config: { mode: "queue" },
      signal: controller.signal,
    });
    expect(attempts).toEqual(["A"]);
    expect(result.ok).toBe(false);
  }
});

test("R14 old success does not clear a newer cooldown, expiry restores eligibility and new auth version does not inherit it", async () => {
  let now = T;
  let call = 0;
  const first = deferred<AttemptOutcome>();
  const cooldowns = new CooldownStore();
  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A"],
    cooldowns,
    now: () => now,
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      call += 1;
      if (call === 1) return first.promise;
      if (call === 2) return subscriptionRateLimit("120");
      return success();
    },
  });
  const oldRequest = scheduler.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  await waitUntil(() => attempts.length === 1, 1500, "first request attempt");
  const newRequest = await scheduler.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  expect(newRequest.ok).toBe(false);
  expect(cooldowns.get("A", "gemini-helium-high")?.until).toBe(T + 120_000);
  first.resolve(success());
  const oldResult = await oldRequest;
  expect(oldResult.ok).toBe(true);
  expect(cooldowns.get("A", "gemini-helium-high")?.until).toBe(T + 120_000);

  now = T + 60_000;
  const beforeExpiry = await scheduler.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  expect(beforeExpiry.ok).toBe(false);
  expect(errorOf(beforeExpiry).code).toBe("account_pool_cooling");
  expect(errorOf(beforeExpiry).retryAfter).toBe(60);

  now = T + 121_000;
  const afterExpiry = await scheduler.run({ request: REQUEST, accounts: [candidate("A")], config: { mode: "queue" } });
  expect(afterExpiry.ok).toBe(true);

  now = T + 60_000;
  const reauthorized = await scheduler.run({
    request: REQUEST,
    accounts: [candidate("A", { authVersion: "v2" })],
    config: { mode: "queue" },
  });
  expect(reauthorized.ok).toBe(true);
  expect(cooldowns.wait("A", "v2", "gemini-helium-high", now)).toBe(0);
});

test("R15 rejects invalid scheduling mode, invalid tier configuration and unreadable config with zero calls", async () => {
  const queueConfig = validateRoutingConfig({ mode: "queue" });
  expect(queueConfig.mode).toBe("queue");
  const balancedConfig = validateRoutingConfig({ mode: "balanced", preferredTier: "ultra-20x" });
  expect(balancedConfig.mode).toBe("balanced");
  expect(balancedConfig.preferredTier).toBe("ultra-20x");
  const invalid: unknown[] = [
    undefined,
    null,
    {},
    { mode: "random" },
    { mode: "queue", preferredTier: "ultra" },
    { mode: "queue", preferredTier: "unknown-tier" },
    { mode: "queue", fixedAccount: "" },
  ];
  for (const raw of invalid) {
    let error: unknown;
    try {
      validateRoutingConfig(raw);
    } catch (caught) {
      error = caught;
    }
    expect(isPluginError(error)).toBe(true);
    if (isPluginError(error)) expect(error.code).toBe("configuration_unavailable");
  }

  const attempts: string[] = [];
  const scheduler = makeScheduler({
    accounts: ["A"],
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return success();
    },
  });
  const result = await scheduler.run({
    request: REQUEST,
    accounts: [candidate("A")],
    config: { mode: "random" } as unknown as RoutingConfig,
  });
  expect(result.ok).toBe(false);
  expect(errorOf(result).code).toBe("configuration_unavailable");
  expect(attempts).toEqual([]);
});
