import { test, expect } from "bun:test";
import {
  exhaustedUntil,
  groupForModel,
  parseQuotaSummary,
  QuotaStore,
  toUsageResult,
} from "../src/quota/quota";
import type { QuotaGroup, QuotaSnapshot, QuotaBucket } from "../src/types";
import { CatalogStore } from "../src/models/catalog";
import { CooldownStore } from "../src/routing/cooldown";
import { SingleScheduler } from "../src/routing/scheduler";
import type { CandidateAccount } from "../src/types";
import { isPluginError } from "../src/errors";
import { createFakeHost } from "./helpers/fake_host";
import {
  accountCatalog,
  availableModelsRaw,
  jsonResponse,
  quotaSnapshot,
  quotaSummaryRaw,
} from "./helpers/fixtures";
import { T } from "./helpers/clock";
import { withTimeout } from "./helpers/async";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function group(name: string, buckets: QuotaBucket[], description?: string): QuotaGroup {
  return { name, ...(description ? { description } : {}), buckets };
}

function bucket(
  id: string,
  fraction: number | null | undefined,
  resetMs?: number | null,
  extra: Partial<QuotaBucket> = {},
): QuotaBucket {
  return {
    id,
    name: id,
    window: "5h",
    remainingFraction: fraction,
    remainingPercent: fraction == null ? null : fraction * 100,
    resetsAt: resetMs == null ? undefined : new Date(resetMs).toISOString(),
    ...extra,
  };
}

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

function rawBucket(
  id: string,
  fraction: number | null | undefined,
  resetMs?: number | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bucketId: id,
    displayName: id,
    window: "5h",
    ...(fraction !== undefined ? { remainingFraction: fraction } : {}),
    ...(resetMs != null ? { resetTime: new Date(resetMs).toISOString() } : {}),
    ...extra,
  };
}

function rawGroup(
  displayName: string,
  buckets: Record<string, unknown>[],
  description?: string,
): Record<string, unknown> {
  return {
    displayName,
    ...(description ? { description } : {}),
    buckets,
  };
}

function parseSnapshot(groups: unknown[], accountId = "A", authVersion = "v1"): QuotaSnapshot {
  return parseQuotaSummary(quotaSummaryRaw(groups), { accountId, authVersion, now: T });
}

test("Q01 exposes plan, groups, windows, used=75, RFC3339 reset and applicable models without catalog quotaInfo impersonation", async () => {
  const groups = [
    rawGroup("Gemini Models", [
      rawBucket("g5h", 0.25, T + 2 * HOUR, { displayName: "5 hours", window: "5h" }),
      rawBucket("gw", 0.5, T + 5 * DAY, { displayName: "Week", window: "7d" }),
    ]),
  ];
  const snapshot = parseSnapshot(groups);
  const usage = toUsageResult(snapshot, {
    plan: "Ultra 20x",
    user: "a@example.test",
    now: T,
    modelsByGroup: { "Gemini Models": ["gemini-helium-high"] },
  });
  expect(usage.plan).toBe("Ultra 20x");
  expect(usage.user).toBe("a@example.test");
  expect(usage.windows?.length).toBe(2);
  const fiveHour = usage.windows!.find((window) => window.name === "Gemini · 5h")!;
  expect(fiveHour).toBeDefined();
  expect(fiveHour.used).toBe(75);
  expect(fiveHour.used).not.toBe(25);
  expect(fiveHour.resetsAt).toBe(new Date(T + 2 * HOUR).toISOString());
  expect(fiveHour.resetsAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  expect(fiveHour.models).toEqual(["gemini-helium-high"]);
  const week = usage.windows!.find((window) => window.name === "Gemini · 7d")!;
  expect(week.resetsAt).toBe(new Date(T + 5 * DAY).toISOString());

  const host = await createFakeHost();
  host.upstream.setModelsResponse(
    "A",
    availableModelsRaw(["gemini-helium-high"], {
      extraModels: {
        "gemini-helium-high": {
          displayName: "Gemini Helium High",
          quotaInfo: { remainingFraction: 0.99, resetTime: new Date(T + 9 * DAY).toISOString() },
        },
      },
    }),
  );
  host.upstream.setQuotaResponse("A", quotaSummaryRaw(groups));
  const live = await host.usage("A");
  expect(live.plan?.length ?? 0).toBeGreaterThan(0);
  const liveWeek = live.windows?.find((window) => window.name === "Gemini · 7d")!;
  expect(liveWeek.resetsAt).toBe(new Date(T + 5 * DAY).toISOString());
  expect(liveWeek.resetsAt).not.toBe(new Date(T + 9 * DAY).toISOString());
  expect(host.upstream.quotaCalls.length).toBe(1);
});

test("额度行按模型组短周期优先，保留重置时间、用量和路由范围，不重复展示模型清单", () => {
  const groups = ["Gemini Models", "Claude and GPT Models"].map((name, i) => rawGroup(name, [
    rawBucket(`week-${i}`, 0.968, T + 4 * DAY, { displayName: "Weekly Limit Remaining", window: "weekly" }),
    rawBucket(`five-${i}`, 1, T + HOUR, { displayName: "Five Hour Limit Remaining", window: "5h" }),
  ], "Models within this group: A, B, C"));
  const snapshot = parseSnapshot(groups);
  const modelsByGroup = { "Gemini Models": ["gemini-helium-high"], "Claude and GPT Models": ["claude-opus-4"] };
  const { windows } = toUsageResult(snapshot, { now: T, modelsByGroup });
  expect(windows!.map(w => w.name)).toEqual(["Gemini · 5h", "Gemini · 7d", "Claude/GPT · 5h", "Claude/GPT · 7d"]);
  expect(windows!.every(w => !w.display && !w.pool && !w.aside)).toBe(true);
  expect(windows![0].used).toBe(0);
  expect(windows![1].used).toBeCloseTo(3.2);
  expect(windows![1].resetsAt).toBe(new Date(T + 4 * DAY).toISOString());
  expect(windows![1].models).toEqual(modelsByGroup["Gemini Models"]);
  expect(windows![2].models).toEqual(modelsByGroup["Claude and GPT Models"]);
  expect(snapshot.groups[0].buckets[0].name).toBe("Weekly Limit Remaining");
});

test("自定义窗口及非模型清单说明不丢失", () => {
  const snapshot = parseSnapshot([rawGroup("Gemini 4 Argon", [
    rawBucket("special", 0.5, T + HOUR, { displayName: "Bonus", window: "5h" }),
  ], "Workspace only")]);
  expect(toUsageResult(snapshot, { now: T }).windows![0]).toMatchObject({
    name: "Gemini 4 Argon · Bonus", display: "Workspace only", used: 50, aside: true,
  });
});

test("同周期或模型组缩写重名时仍可区分窗口", () => {
  const snapshot = parseSnapshot([
    rawGroup("Gemini Models", [
      rawBucket("a", 0.5, T + HOUR, { displayName: "5 hours" }),
      rawBucket("b", 0.2, T + HOUR, { displayName: "Five Hour Limit Remaining" }),
    ]),
    rawGroup("Gemini", [rawBucket("c", 0.75, T + HOUR, { displayName: "5 hours" })]),
  ]);
  const usage = toUsageResult(snapshot, { now: T });
  expect(usage.windows!.map(w => w.name)).toEqual([
    "Gemini Models · 5 hours", "Gemini Models · Five Hour Limit Remaining", "Gemini · 5h",
  ]);
});

test("Q02 maps Argon to its independent group before Gemini and keeps Helium unaffected when the reverse group is exhausted", () => {
  const groups = [
    group("Gemini Models", [bucket("main", 0, T + HOUR)]),
    group("Gemini 4 Argon", [bucket("argon", 0.5, T + 2 * HOUR)]),
  ];
  expect(groupForModel("gemini-4-argon-high", groups)).toBe("Gemini 4 Argon");
  const snapshot = quotaSnapshot("A", "v1", groups);
  expect(exhaustedUntil(snapshot, "gemini-4-argon-high", T)).toEqual({ blocked: false, until: null });

  const reverseGroups = [
    group("Gemini Models", [bucket("main", 0.5, T + HOUR)]),
    group("Gemini 4 Argon", [bucket("argon", 0, T + 2 * HOUR)]),
  ];
  const reverse = quotaSnapshot("A", "v1", reverseGroups);
  expect(exhaustedUntil(reverse, "gemini-helium-high", T)).toEqual({ blocked: false, until: null });
  expect(exhaustedUntil(reverse, "gemini-4-argon-high", T)).toEqual({ blocked: true, until: T + 2 * HOUR });

  const onlyGemini = [group("Gemini Models", [bucket("main", 0, T + HOUR)])];
  expect(groupForModel("gemini-4-argon-high", onlyGemini)).toBe("");
  const argonMissing = quotaSnapshot("A", "v1", onlyGemini);
  expect(exhaustedUntil(argonMissing, "gemini-4-argon-high", T)).toEqual({ blocked: false, until: null });
});

test("Q03 shares Claude and GPT-OSS in one group, leaves Gemini unaffected and does not spread across accounts", () => {
  const groups = [
    group("Gemini Models", [bucket("main", 0.5, T + 2 * HOUR)]),
    group("Claude and GPT models", [bucket("third", 0, T + HOUR)]),
  ];
  expect(groupForModel("claude-sonnet-4-high", groups)).toBe("Claude and GPT models");
  expect(groupForModel("gpt-oss-120b-high", groups)).toBe("Claude and GPT models");
  expect(groupForModel("gemini-helium-high", groups)).toBe("Gemini Models");
  const snapshotA = quotaSnapshot("A", "v1", groups);
  expect(exhaustedUntil(snapshotA, "claude-sonnet-4-high", T).blocked).toBe(true);
  expect(exhaustedUntil(snapshotA, "gpt-oss-120b-high", T).blocked).toBe(true);
  expect(exhaustedUntil(snapshotA, "gemini-helium-high", T).blocked).toBe(false);
  const snapshotB = quotaSnapshot("B", "v1", [group("Gemini Models", [bucket("main", 0.5, T + 2 * HOUR)]), group("Claude and GPT models", [bucket("third", 0.8, T + 2 * HOUR)])]);
  expect(exhaustedUntil(snapshotB, "claude-sonnet-4-high", T).blocked).toBe(false);
  const store = new QuotaStore([snapshotA, snapshotB]);
  expect(store.blockedUntil("A", "v1", "claude-sonnet-4-high", T).blocked).toBe(true);
  expect(store.blockedUntil("B", "v1", "claude-sonnet-4-high", T).blocked).toBe(false);
});

test("Q04 treats unknown groups, description-only, empty groups and missing fractions as unknown rather than 0 or 100 and never blocks all models", () => {
  const groups = [
    group("Gemini Models", [bucket("missing", null, T + HOUR)]),
    group("Workspace", [], "Managed by workspace quota"),
    group("Empty", []),
  ];
  expect(groupForModel("mystery-model", groups)).toBe("");
  expect(groupForModel("claude-sonnet-4", groups)).toBe("");
  const snapshot = quotaSnapshot("A", "v1", groups);
  expect(exhaustedUntil(snapshot, "mystery-model", T)).toEqual({ blocked: false, until: null });
  expect(exhaustedUntil(snapshot, "claude-sonnet-4", T)).toEqual({ blocked: false, until: null });
  expect(exhaustedUntil(snapshot, "gemini-helium-high", T)).toEqual({ blocked: false, until: null });
  const usage = toUsageResult(snapshot, { plan: "Ultra 20x", now: T });
  const text = JSON.stringify(usage);
  expect(text).toContain("Managed by workspace quota");
  for (const window of usage.windows ?? []) {
    expect(window.used === 0 || window.used === 100).toBe(false);
  }
  const geminiWindow = usage.windows!.find(window => window.name === "Gemini · 5h");
  expect(geminiWindow?.used).toBeNull();

  const zeroSnapshot = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("zero", 0, T + 20 * MINUTE)])]);
  for (const modelsByGroup of [undefined, { "Gemini Models": [] as string[] }]) {
    const noCatalogUsage = toUsageResult(zeroSnapshot, { plan: "Ultra 20x", now: T, modelsByGroup });
    for (const window of noCatalogUsage.windows ?? []) {
      if (window.used === 100) {
        expect(Boolean(window.aside === true || (Array.isArray(window.models) && window.models.length > 0))).toBe(true);
      }
    }
  }
});

test("Q05 preserves tiny positive remaining precision so routing never treats it as exhausted", () => {
  const fraction = 0.000001; // 0.0001%
  const snapshot = parseSnapshot([rawGroup("Gemini Models", [rawBucket("tiny", fraction, T + HOUR)])]);
  const stored = snapshot.groups[0].buckets[0];
  expect(stored.remainingFraction).toBeCloseTo(fraction, 12);
  expect(stored.remainingPercent).toBeCloseTo(0.0001, 10);
  expect(stored.remainingPercent).toBeGreaterThan(0);
  expect(exhaustedUntil(snapshot, "gemini-helium-high", T)).toEqual({ blocked: false, until: null });
  const usage = toUsageResult(snapshot, { plan: "Ultra 20x", now: T });
  const window = usage.windows!.find((item) => item.name === "Gemini · 5h")!;
  expect(window.used).toBeCloseTo(99.9999, 8);
  expect(window.used).toBeLessThan(100);
  const store = new QuotaStore([snapshot]);
  expect(store.blockedUntil("A", "v1", "gemini-helium-high", T).blocked).toBe(false);
});

test("Q06 prescreens a true 0% group with future reset, skips it without probing and lifts the block at reset", async () => {
  const resetAt = T + 20 * MINUTE;
  const snapshot = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("zero", 0, resetAt)])]);
  expect(exhaustedUntil(snapshot, "gemini-helium-high", T)).toEqual({ blocked: true, until: resetAt });
  expect(exhaustedUntil(snapshot, "gemini-helium-high", resetAt)).toEqual({ blocked: false, until: null });
  const quotas = new QuotaStore([snapshot]);
  expect(quotas.blockedUntil("A", "v1", "gemini-helium-high", T)).toEqual({ blocked: true, until: resetAt });
  expect(quotas.blockedUntil("A", "v1", "gemini-4-helium-high", T)).toEqual({ blocked: true, until: resetAt });
  expect(quotas.blockedUntil("A", "v1", "gemini-helium-high", resetAt).blocked).toBe(false);

  let now = T;
  const attempts: string[] = [];
  let quotaRefreshes = 0;
  const scheduler = new SingleScheduler({
    now: () => now,
    catalogs: new CatalogStore([
      accountCatalog("A", "project-A", ["gemini-helium-high"]),
      accountCatalog("B", "project-B", ["gemini-helium-high"]),
    ]),
    quotas,
    cooldowns: new CooldownStore(),
    generate: async (ctx) => {
      attempts.push(ctx.account.id);
      return { kind: "success", response: jsonResponse({ ok: true }) };
    },
    refreshQuota: async () => {
      quotaRefreshes += 1;
    },
  });
  const request = { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] };
  const first = await scheduler.run({ request, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(first.ok).toBe(true);
  expect(attempts).toEqual(["B"]);
  expect(quotaRefreshes).toBe(0);
  now = resetAt;
  const second = await scheduler.run({ request, accounts: [candidate("A"), candidate("B")], config: { mode: "queue" } });
  expect(second.ok).toBe(true);
  expect(attempts).toEqual(["B", "A"]);
});

test("Q07 does not prescreen or emit an all-account block when 0% windows lack a trustworthy future reset", () => {
  const resets: Array<[string, number | undefined]> = [
    ["missing", undefined],
    ["equal-now", T],
    ["past", T - 1000],
    ["beyond-8d", T + 8 * DAY + 1],
  ];
  for (const [, resetAt] of resets) {
    const snapshot = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("zero", 0, resetAt)])]);
    expect(exhaustedUntil(snapshot, "gemini-helium-high", T)).toEqual({ blocked: false, until: null });
    const store = new QuotaStore([snapshot]);
    expect(store.blockedUntil("A", "v1", "gemini-helium-high", T).blocked).toBe(false);
    const usage = toUsageResult(snapshot, { plan: "Ultra 20x", now: T });
    for (const window of usage.windows ?? []) {
      expect(window.used === 100 && !window.aside).toBe(false);
    }
  }
  const boundary = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("zero", 0, T + 8 * DAY)])]);
  expect(exhaustedUntil(boundary, "gemini-helium-high", T)).toEqual({ blocked: true, until: T + 8 * DAY });
});

test("Q08 blocks until the latest exhausted window reset and ignores a later positive-balance reset", () => {
  const first = T + 20 * MINUTE;
  const fifthDay = T + 5 * DAY;
  const sixthDay = T + 6 * DAY;
  const snapshot = quotaSnapshot("A", "v1", [
    group("Gemini Models", [
      bucket("short-zero", 0, first),
      bucket("long-zero", 0, fifthDay),
      bucket("positive", 0.5, sixthDay),
    ]),
  ]);
  expect(exhaustedUntil(snapshot, "gemini-helium-high", T)).toEqual({ blocked: true, until: fifthDay });
  expect(exhaustedUntil(snapshot, "gemini-helium-high", T + 21 * MINUTE)).toEqual({ blocked: true, until: fifthDay });
  expect(exhaustedUntil(snapshot, "gemini-helium-high", fifthDay)).toEqual({ blocked: false, until: null });
});

test("Q09 rejects out-of-range fractions, bad times, control characters, duplicate names/ids and size limits while accepting legal boundaries", () => {
  const goodBucket = (id: string, fraction = 0.5): QuotaBucket => ({
    id,
    name: id,
    window: "5h",
    remainingFraction: fraction,
    resetsAt: new Date(T + HOUR).toISOString(),
  });
  const invalidCases: Array<[string, unknown]> = [
    ["missing-groups", {}],
    ["fraction-low", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: -0.1, resetTime: new Date(T + HOUR).toISOString() }] }] }],
    ["fraction-high", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 1.1, resetTime: new Date(T + HOUR).toISOString() }] }] }],
    ["bad-time", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "not-a-time" }] }] }],
    ["date-only-time", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-25" }] }] }],
    ["space-time", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-25 00:00:00" }] }] }],
    ["no-zone-time", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00" }] }] }],
    ["bad-offset-time", { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00+99:00" }] }] }],
    ["control-group-name", { groups: [{ displayName: "Bad\u0000Group", buckets: [] }] }],
    ["control-description", { groups: [{ displayName: "G", description: "Bad\u0007Desc", buckets: [] }] }],
    ["control-bucket-id", { groups: [{ displayName: "G", buckets: [{ bucketId: "bad\u0001id", displayName: "B", window: "5h", remainingFraction: 0.5 }] }] }],
    ["duplicate-group", { groups: [{ displayName: "G", buckets: [] }, { displayName: "G", buckets: [] }] }],
    ["duplicate-bucket-id", { groups: [{ displayName: "G1", buckets: [goodBucket("dup"), goodBucket("dup")] }] }],
    ["too-many-groups", { groups: Array.from({ length: 17 }, (_, index) => ({ displayName: `G${index}`, buckets: [] })) }],
    ["too-many-buckets-in-group", { groups: [{ displayName: "G", buckets: Array.from({ length: 33 }, (_, index) => goodBucket(`b${index}`)) }] }],
    [
      "too-many-total-buckets",
      {
        groups: Array.from({ length: 9 }, (_, groupIndex) => ({
          displayName: `G${groupIndex}`,
          buckets: Array.from({ length: 29 }, (_, bucketIndex) => goodBucket(`g${groupIndex}-b${bucketIndex}`)),
        })),
      },
    ],
  ];
  for (const [name, raw] of invalidCases) {
    try {
      parseQuotaSummary(raw, { accountId: "A", authVersion: "v1", now: T });
      throw new Error(`invalid quota accepted: ${name}`);
    } catch (error) {
      if (!isPluginError(error)) throw error;
      expect(error.code).toBe("invalid_response");
    }
  }
  const maxBoundary = {
    groups: Array.from({ length: 16 }, (_, groupIndex) => ({
      displayName: `G${groupIndex}`,
      buckets: Array.from({ length: 16 }, (_, bucketIndex) => ({
        bucketId: `g${groupIndex}-b${bucketIndex}`,
        displayName: `Bucket ${bucketIndex}`,
        window: "5h",
        remainingFraction: bucketIndex % 2 === 0 ? 0 : 1,
        resetTime: new Date(T + HOUR).toISOString(),
      })),
    })),
  };
  const parsed = parseQuotaSummary(maxBoundary, { accountId: "A", authVersion: "v1", now: T });
  expect(parsed.groups.length).toBe(16);
  expect(parsed.groups.reduce((total, item) => total + item.buckets.length, 0)).toBe(256);
  const thirtyTwo = parseQuotaSummary(
    { groups: [{ displayName: "G", buckets: Array.from({ length: 32 }, (_, index) => ({ bucketId: `b${index}`, displayName: `B${index}`, window: "5h", remainingFraction: 0.5, resetTime: new Date(T + HOUR).toISOString() })) }] },
    { accountId: "A", authVersion: "v1", now: T },
  );
  expect(thirtyTwo.groups[0].buckets.length).toBe(32);
  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY]) {
    try {
      parseQuotaSummary({ groups: [] }, { accountId: "A", authVersion: "v1", now: badNow });
      throw new Error("invalid now accepted");
    } catch (error) {
      if (!isPluginError(error)) throw error;
      expect(error.code).toBe("invalid_response");
    }
  }
  const offset = parseQuotaSummary(
    { groups: [{ displayName: "G", buckets: [{ bucketId: "b", displayName: "B", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-25T08:00:00+08:00" }] }] },
    { accountId: "A", authVersion: "v1", now: T },
  );
  expect(offset.groups[0].buckets[0].resetsAt).toBe("2026-12-25T00:00:00.000Z");
});

test("Q10 keeps stale snapshots with timestamp and only unexpired exhaustion evidence, isolates reauthorization and keeps catalogs", async () => {
  const snapshot = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("zero", 0, T + 20 * MINUTE)])]);
  const store = new QuotaStore([snapshot]);
  const catalogs = new CatalogStore([accountCatalog("A", "project-A", ["gemini-helium-high"])]);
  let failed = false;
  try {
    await store.refresh(
      { id: "A", authVersion: "v1" },
      async () => {
        throw new Error("quota endpoint 503");
      },
      { now: T + MINUTE, allowAuto: true },
    );
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  const stale = store.get("A", "v1");
  expect(stale?.stale).toBe(true);
  expect(stale?.fetchedAt).toBe(T);
  expect(store.blockedUntil("A", "v1", "gemini-helium-high", T + MINUTE).blocked).toBe(true);
  expect(store.blockedUntil("A", "v1", "gemini-helium-high", T + 21 * MINUTE).blocked).toBe(false);
  expect(store.get("A", "v2")).toBeUndefined();
  expect(store.blockedUntil("A", "v2", "gemini-helium-high", T + MINUTE).blocked).toBe(false);
  expect(catalogs.get("A", "v1")?.routable["gemini-helium-high"]).toBeDefined();
  expect(Object.keys(catalogs.publishForAccount("A", "v1"))).toContain("gemini-4-helium-high");

  const invalidStore = new QuotaStore([{ ...snapshot, fetchedAt: Number.NaN }]);
  expect(invalidStore.get("A", "v1")).toBeUndefined();
  expect(invalidStore.blockedUntil("A", "v1", "gemini-helium-high", T).blocked).toBe(false);

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  host.upstream.setQuotaResponse("A", quotaSummaryRaw([rawGroup("Gemini Models", [rawBucket("zero", 0, T + 20 * MINUTE)])]));
  const freshUsage = await host.usage("A", { asked: true });
  expect(freshUsage.windows?.length ?? 0).toBeGreaterThan(0);
  expect(host.upstream.quotaCalls.length).toBe(1);
  expect((host.upstream.quotaCalls[0].redirect) === "manual" || (host.upstream.quotaCalls[0].redirect) === "error").toBe(true);
  host.upstream.setQuotaError("A", { status: 503, body: { error: { message: "quota down" } } });
  let staleUsage: Awaited<ReturnType<typeof host.usage>> | undefined;
  let staleFailed = false;
  try {
    staleUsage = await host.usage("A", { asked: true });
  } catch {
    staleFailed = true;
  }
  expect(staleFailed).toBe(false);
  expect(host.upstream.quotaCalls.length).toBe(2);
  expect(staleUsage?.windows?.length ?? 0).toBeGreaterThan(0);
  expect((staleUsage as { stale?: boolean } | undefined)?.stale).toBe(true);
  expect((staleUsage as { fetchedAt?: unknown } | undefined)?.fetchedAt).toBeDefined();
  host.upstream.setQuotaError("A", null);
  host.upstream.setQuotaResponse("A", quotaSummaryRaw());
  const refreshedUsage = await host.usage("A", { asked: false });
  expect(host.upstream.quotaCalls.length).toBe(3);
  expect((refreshedUsage as { stale?: boolean }).stale).not.toBe(true);

  const redirectHost = await createFakeHost();
  redirectHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  redirectHost.upstream.setQuotaError("A", { status: 307, headers: { location: "https://evil.example/quota" } });
  let redirectFailed = false;
  try {
    const result = await redirectHost.usage("A", { asked: true });
    if ((result.windows?.length ?? 0) === 0) redirectFailed = true;
  } catch {
    redirectFailed = true;
  }
  expect(redirectFailed).toBe(true);
  expect(redirectHost.upstream.externalCalls).toEqual([]);
  expect(redirectHost.upstream.quotaCalls.length).toBe(1);
  expect((redirectHost.upstream.quotaCalls[0].redirect) === "manual" || (redirectHost.upstream.quotaCalls[0].redirect) === "error").toBe(true);

  const timeoutHost = await createFakeHost({ settings: { quotaTimeoutMs: 40 } });
  timeoutHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  timeoutHost.upstream.setQuotaHandler("A", () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // headers arrive, body never completes
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  });
  let timedOut = false;
  const quotaTimeoutStarted = Date.now();
  try {
    await withTimeout(timeoutHost.usage("A", { asked: true }), 800, "quota body timeout");
  } catch {
    timedOut = true;
  }
  expect(timedOut).toBe(true);
  expect(Date.now() - quotaTimeoutStarted).toBeLessThan(500);
  expect(timeoutHost.upstream.quotaCalls.length).toBe(1);
  expect(timeoutHost.upstream.quotaCalls[0].signal?.aborted).toBe(true);
});

test("Q11 does not perform background quota reads without permission and queries only the current account once when the user asks", async () => {
  const snapshot = quotaSnapshot("A", "v1", [group("Gemini Models", [bucket("main", 0.5, T + HOUR)])]);
  const store = new QuotaStore([snapshot]);
  let autoFetches = 0;
  const cached = await store.refresh(
    { id: "A", authVersion: "v1" },
    async () => {
      autoFetches += 1;
      return quotaSummaryRaw();
    },
    { now: T, allowAuto: false },
  );
  expect(autoFetches).toBe(0);
  expect(cached.accountId).toBe("A");
  expect(cached.groups.length).toBe(1);
  const emptyStore = new QuotaStore();
  let emptyFetches = 0;
  let blocked = false;
  try {
    const result = await emptyStore.refresh(
      { id: "A", authVersion: "v1" },
      async () => {
        emptyFetches += 1;
        return quotaSummaryRaw();
      },
      { now: T, allowAuto: false },
    );
    expect(result.groups).toEqual([]);
  } catch (error) {
    blocked = true;
    if (isPluginError(error)) expect(error.code).toMatch(/quota|forbid|not_allowed|permission|auto/i);
    else throw error;
  }
  expect(blocked || emptyFetches === 0).toBe(true);
  expect(emptyFetches).toBe(0);

  let userFetches = 0;
  const userStore = new QuotaStore();
  const user = await userStore.refresh(
    { id: "A", authVersion: "v1" },
    async () => {
      userFetches += 1;
      return quotaSummaryRaw();
    },
    { now: T, allowAuto: true },
  );
  expect(userFetches).toBe(1);
  expect(user.accountId).toBe("A");
  expect(userStore.get("B", "v1")).toBeUndefined();

  const host = await createFakeHost({ pluginOptions: { allowQuotaAutoRead: false } });
  const auto = await host.usage("A", { asked: false });
  expect(host.upstream.quotaCalls.length).toBe(0);
  expect(auto.error !== undefined || auto.notRead === true || (auto.windows?.length ?? 0) === 0).toBe(true);
  // host.js:4715-4723: usageCmdOnly is magpie's automatic read, not the user
  // asking; it must not bypass allowQuotaAutoRead:false.
  const autoCmd = await host.usage("A", { asked: false, usageCmdOnly: true });
  expect(host.upstream.quotaCalls.length).toBe(0);
  expect(autoCmd.error !== undefined || autoCmd.notRead === true || (autoCmd.windows?.length ?? 0) === 0).toBe(true);
  const asked = await host.usage("A", { asked: true });
  expect(host.upstream.quotaCalls.length).toBe(1);
  expect(host.upstream.quotaCalls[0].accountId).toBe("A");
  expect(asked.windows?.length ?? 0).toBeGreaterThan(0);
});
