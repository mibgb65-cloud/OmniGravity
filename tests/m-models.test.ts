import { test, expect } from "bun:test";
import { CatalogStore, parseAvailableModels } from "../src/models/catalog";
import { resolveModelForAccount } from "../src/models/naming";
import { buildGenerateRequest } from "../src/inference/request";
import { isPluginError } from "../src/errors";
import type { PluginError } from "../src/errors";
import { createFakeHost } from "./helpers/fake_host";
import { accountCatalog, accountSeed, availableModelsRaw, errorJson, jsonResponse } from "./helpers/fixtures";
import { T } from "./helpers/clock";
import { withTimeout } from "./helpers/async";
import { makeRequest, wireSimulatedScheduler } from "./helpers/scheduler_host";

function expectPluginFailure(fn: () => unknown, code?: string): PluginError {
  try {
    fn();
  } catch (error) {
    if (isPluginError(error)) {
      if (code) expect(error.code).toBe(code);
      return error;
    }
    throw error;
  }
  throw new Error("expected plugin failure");
}

async function expectPluginFailureAsync(fn: () => Promise<unknown>, code?: string): Promise<PluginError> {
  try {
    await fn();
  } catch (error) {
    if (isPluginError(error)) {
      if (code) expect(error.code).toBe(code);
      return error;
    }
    throw error;
  }
  throw new Error("expected plugin failure");
}

test("M00 hides Gemini base IDs when Antigravity effort variants are available", async () => {
  const store = new CatalogStore();
  const ids = [
    "gemini-4-neon",
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-carbon",
    "gemini-4-carbon-low",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-high",
  ];
  await store.refresh({ id: "A", project: "project-A", authVersion: "v1" }, () =>
    Promise.resolve(availableModelsRaw(ids)),
  );

  const published = store.publishForAccount("A", "v1");
  expect(published).not.toHaveProperty("gemini-4-neon");
  expect(published).not.toHaveProperty("gemini-4-carbon");
  expect(published).toHaveProperty("gemini-4-neon-high");
  expect(published).toHaveProperty("gemini-4-carbon-medium");
  expect(published["gemini-4-neon-high"]?.contextWindow).toBe(512 * 1024);
  expect(published["gemini-4-neon-high"]?.limit?.context).toBe(512 * 1024);
  expect(published["gemini-4-neon-high"]?.reasoning).toBe(true);
  expect(published["gemini-4-neon-high"]?.reasoningLevels).toEqual(["low", "medium", "high", "xhigh"]);

  // 裸基础 ID 不从内部路由表删除，兼容直接请求和旧客户端。
  expect(store.get("A", "v1")?.routable["gemini-4-neon"]).toBeDefined();
  expect(store.get("A", "v1")?.routable["gemini-4-carbon"]).toBeDefined();
});

test("Helium 两种拼法按档位合并，原生 ID 优先，不公布历史档位", () => {
  const base = "gemini-4-helium";
  const selected = [`${base}-high`, "gemini-helium-high", "gemini-helium-low", "gemini-helium"];
  const catalog = parseAvailableModels(availableModelsRaw([...selected, "gemini-helium-medium"], {
    selectedIds: selected, displayNames: { [`${base}-high`]: "Native" },
  }));
  const models = new CatalogStore([catalog]).publishForAccount("", "");
  expect(Object.keys(models)).toEqual([`${base}-high`, `${base}-low`]);
  expect(models[`${base}-high`].name).toBe("Native");
  expect(models[`${base}-low`].reasoningLevels).toEqual(["low", "high"]);
  expect(models[`${base}-low`]).toMatchObject({ contextWindow: 524288, limit: { context: 524288 } });
  expect(resolveModelForAccount(catalog, { model: base }).upstreamModel).toBe("gemini-helium");
  expect(resolveModelForAccount(catalog, { model: `${base}-high` }).upstreamModel).toBe(`${base}-high`);
  expect(resolveModelForAccount(catalog, { model: `${base}-low` }).upstreamModel).toBe("gemini-helium-low");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: `${base}-medium` }), "model_unavailable");
});

test("Helium 禁用档位不参与分组，也不能从别名请求恢复", () => {
  const ids = ["gemini-helium", "gemini-helium-low", "gemini-helium-high"];
  const catalog = parseAvailableModels(availableModelsRaw(ids, { disabled: [ids[2]] }));
  const models = new CatalogStore([catalog]).publishForAccount("", "");
  expect(Object.keys(models)).toEqual(["gemini-4-helium", "gemini-4-helium-low"]);
  expect(models["gemini-4-helium-low"].reasoningLevels).toBeUndefined();
  for (const model of [ids[2], "gemini-4-helium-high"]) {
    expectPluginFailure(() => resolveModelForAccount(catalog, { model }), "model_unavailable");
  }
});

test("M01 refreshes catalogs per account/project and isolates callable models while deduplicating display", async () => {
  const store = new CatalogStore();
  const calls: string[] = [];
  const fetchA = async () => {
    calls.push("A");
    return availableModelsRaw(["gemini-helium-high", "gemini-helium-medium", "gemini-common-high"], {
      displayNames: {
        "gemini-helium-high": "Helium High",
        "gemini-helium-medium": "Helium Medium",
        "gemini-common-high": "Common High",
      },
    });
  };
  const fetchB = async () => {
    calls.push("B");
    return availableModelsRaw(["gemini-4-helium-high", "gemini-common-high"], {
      displayNames: { "gemini-4-helium-high": "Helium 4 High", "gemini-common-high": "Common High" },
    });
  };
  const catA = await store.refresh({ id: "A", project: "project-A", authVersion: "v1" }, fetchA);
  const catB = await store.refresh({ id: "B", project: "project-B", authVersion: "v1" }, fetchB);
  expect(catA.project).toBe("project-A");
  expect(catB.project).toBe("project-B");
  expect(catA.accountId).toBe("A");
  expect(catB.accountId).toBe("B");
  const catBRef = store.get("B", "v1");
  await store.refresh({ id: "A", project: "project-A", authVersion: "v1" }, fetchA, { force: true });
  expect(calls).toEqual(["A", "B", "A"]);
  expect(store.get("B", "v1")).toBe(catBRef);
  const pubA = store.publishForAccount("A", "v1");
  const pubB = store.publishForAccount("B", "v1");
  expect(Object.keys(pubA)).toContain("gemini-4-helium-high");
  expect(Object.keys(pubA)).toContain("gemini-4-helium-medium");
  expect(Object.keys(pubA)).toContain("gemini-common-high");
  expect(Object.keys(pubA)).not.toContain("gemini-helium-high");
  expect(Object.keys(pubB)).toContain("gemini-4-helium-high");
  expect(Object.keys(pubB)).toContain("gemini-common-high");
  expect(Object.keys(pubB)).not.toContain("gemini-4-helium-medium");
  expectPluginFailure(() => resolveModelForAccount(store.get("B", "v1")!, { model: "gemini-helium-medium" }), "model_unavailable");
  expect(resolveModelForAccount(store.get("B", "v1")!, { model: "gemini-helium-high" }).upstreamModel).toBe("gemini-4-helium-high");
  expect(resolveModelForAccount(store.get("A", "v1")!, { model: "gemini-common-high" }).upstreamModel).toBe("gemini-common-high");
  expect(resolveModelForAccount(store.get("B", "v1")!, { model: "gemini-common-high" }).upstreamModel).toBe("gemini-common-high");

  const host = await createFakeHost();
  host.upstream.setModelsResponse(
    "A",
    availableModelsRaw(["gemini-helium-high", "gemini-helium-medium", "gemini-common-high"], {
      displayNames: { "gemini-common-high": "Common High" },
    }),
  );
  host.upstream.setModelsResponse(
    "B",
    availableModelsRaw(["gemini-4-helium-high", "gemini-common-high"], {
      displayNames: { "gemini-common-high": "Common High" },
    }),
  );
  const modelsA = await host.models("A");
  const modelsB = await host.models("B");
  expect(Object.keys(modelsA)).toContain("gemini-4-helium-medium");
  expect(Object.keys(modelsA)).toContain("gemini-common-high");
  expect(Object.keys(modelsA)).not.toContain("gemini-helium-high");
  expect(Object.keys(modelsB)).toContain("gemini-4-helium-high");
  expect(Object.keys(modelsB)).toContain("gemini-common-high");
  expect(Object.keys(modelsB)).not.toContain("gemini-4-helium-medium");
  expect(modelsA["gemini-common-high"].name).toBe(modelsB["gemini-common-high"].name);
  const callsBeforeRefresh = host.upstream.modelsCalls.length;
  await host.models("A", { refresh: true });
  const refreshCalls = host.upstream.modelsCalls.slice(callsBeforeRefresh);
  expect(refreshCalls.length).toBe(1);
  expect(refreshCalls[0].accountId).toBe("A");
  expect(refreshCalls[0].project).toBe("project-A");
  const generateBefore = host.upstream.generateCalls.length;
  let failed = false;
  let status = 200;
  try {
    const response = await host.chat("B", { model: "gemini-helium-medium", messages: [{ role: "user", content: "hi" }] });
    status = response.status;
  } catch {
    failed = true;
  }
  expect(failed || status >= 400).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(generateBefore);
});

test("编排型号按账号补充，保持官方排序、名称与原始 ID，不发布普通历史型号或内部角色", () => {
  const neon = "gemini-pro-orchestrator-neon";
  const carbon = "gemini-pro-orchestrator-carbon";
  const argon = "gemini-pro-orchestrator-argon";
  const base = "gemini-pro-orchestrator";
  const a = parseAvailableModels(availableModelsRaw(
    [neon, carbon, base, "gemini-4-neon-high", "gemini-flash-worker-agy", "gemini-pro-orchestrator-test"],
    {
      selectedIds: ["gemini-4-neon-high", carbon, carbon],
      displayNames: { [carbon]: "Orchestrator (Carbon Preview)" },
      internal: [argon],
      disabled: ["gemini-pro-orchestrator-g1-pro"],
    },
  ), { accountId: "A", authVersion: "v1" });
  const b = parseAvailableModels(availableModelsRaw([argon, "gemini-4-carbon-high"], { sorts: [] }),
    { accountId: "B", authVersion: "v1" });
  const store = new CatalogStore([a, b]);
  const models = store.publishForAccount("A", "v1");
  expect(Object.keys(models)).toEqual(["gemini-4-neon-high", carbon, neon, base]);
  expect(models[carbon].name).toBe("Orchestrator (Carbon Preview)");
  expect(models[neon].name).toBe("Orchestrator (Neon)");
  expect(models[base].name).toBe("Orchestrator");
  expect(a.published.map(entry => entry.selected)).toEqual([true, true, false, false]);
  expect(Object.keys(store.publishForAccount("B", "v1"))).toEqual([argon]);
  expect(resolveModelForAccount(a, { model: neon }).upstreamModel).toBe(neon);
  expectPluginFailure(() => resolveModelForAccount(a, { model: argon }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(b, { model: carbon }), "model_unavailable");
});

test("Gemini 档位不再合成裸基础型号，交给 Antigravity ACP 分组", () => {
  const selected = [
    "gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-low",
    "gemini-4-carbon-preview", "gemini-other-none", "gemini-other-low-high",
    "gemini-pro-orchestrator-high", "claude-opus-5-5-high", "gpt-oss-120b-high",
  ];
  const catalog = parseAvailableModels(availableModelsRaw([...selected, "gemini-4-hydrogen-high"], {
    selectedIds: selected,
    disabled: ["gemini-4-carbon-high"],
    internal: ["gemini-helium-medium"],
  }), { accountId: "A", authVersion: "v1" });
  const models = new CatalogStore([catalog]).publishForAccount("A", "v1");
  expect(Object.keys(models)).toEqual([...new Set(selected)]);
  expect(catalog.routable["gemini-4-neon"]).toBeUndefined();
  expect(catalog.published.every(entry => entry.selected)).toBe(true);
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-4-hydrogen" }), "model_unavailable");
});

test("已有基础型号保留原名和精确路由，不重新展示禁用、内部或未选中的基础型号", () => {
  const base = "gemini-4-neon";
  const selected = [`${base}-high`, base, "gemini-4-carbon-low", "gemini-helium-medium", "gemini-4-hydrogen-high"];
  const catalog = parseAvailableModels(availableModelsRaw([...selected, "gemini-4-hydrogen"], {
    selectedIds: selected,
    displayNames: { [base]: "Neon Preview" },
    disabled: ["gemini-4-carbon"],
    internal: ["gemini-helium"],
  }));
  expect(catalog.published.map(entry => entry.id)).toEqual(selected);
  expect(catalog.published[1].name).toBe("Neon Preview");
  expect(resolveModelForAccount(catalog, { model: base, effort: "high" })).toMatchObject({
    exact: true, upstreamModel: base,
  });
});

test("基础型号按账号选择默认或显式档位，精确 ID 不被覆盖且不跨 tiered 层", async () => {
  const host = await createFakeHost();
  const base = "gemini-4-neon";
  host.upstream.setModelsResponse("A", availableModelsRaw([`${base}-low`, `${base}-high`]));
  host.upstream.setModelsResponse("B", availableModelsRaw([`${base}-tiered-high`, `${base}-medium`]));
  expect(Object.keys(await host.models("A"))).toEqual([`${base}-low`, `${base}-high`]);
  expect(Object.keys(await host.models("B"))).toEqual([`${base}-tiered-high`, `${base}-medium`]);
  expect(host.upstream.generateCalls).toHaveLength(0);
  for (const [account, model, effort, target] of [
    ["A", `${base}-high`, undefined, `${base}-high`],
    ["A", `${base}-low`, "low", `${base}-low`],
    ["A", `${base}-low`, "high", `${base}-low`],
    ["B", `${base}-medium`, undefined, `${base}-medium`],
    ["B", `${base}-tiered-high`, undefined, `${base}-tiered-high`],
  ] as const) {
    const response = await host.chat(account, {
      model, reasoning_effort: effort, messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    expect(host.upstream.generateCalls.at(-1)?.model).toBe(target);
    expect(await response.json()).toMatchObject({ model });
  }
  host.upstream.setModelsResponse("A", availableModelsRaw([], { disabled: [`${base}-high`] }));
  expect(Object.keys(await host.models("A", { refresh: true }))).toEqual([]);
  expect((await host.models("B"))[`${base}-medium`]).toBeDefined();
});

test("M02 publishes only supported selected chat models without synthetic bases", () => {
  const raw = {
    models: {
      "gemini-helium-high": { displayName: "Gemini Helium High" },
      "gemini-2.5-pro": { displayName: "" },
      "gemini-internal": { displayName: "Internal", isInternal: true },
      "gemini-disabled": { displayName: "Disabled", disabled: true },
      "gemini-2.5-flash-image": { displayName: "Image" },
      "gemini-embedding-001": { displayName: "Embedding" },
      "gemini-tts": { displayName: "TTS" },
      "chat_completion": { displayName: "Completion" },
      "tab_complete": { displayName: "Tab" },
      "unknown-family": { displayName: "Unknown" },
      "alien-chat": { displayName: "Alien Chat" },
      "claude-sonnet-4": { displayName: "Claude" },
    },
    agentModelSorts: [
      {
        groups: [
          {
            modelIds: [
              "gemini-helium-high",
              "gemini-helium-high",
              "gemini-2.5-pro",
              "gemini-internal",
              "gemini-disabled",
              "gemini-2.5-flash-image",
              "gemini-embedding-001",
              "gemini-tts",
              "chat_completion",
              "tab_complete",
              "unknown-family",
              "alien-chat",
            ],
          },
        ],
      },
    ],
  };
  const catalog = parseAvailableModels(raw, { accountId: "A", project: "project-A", authVersion: "v1", now: T });
  expect(catalog.published.map((model) => model.id).sort()).toEqual(["gemini-2.5-pro", "gemini-helium-high"]);
  expect(catalog.published.find((model) => model.id === "gemini-helium-high")?.name).toBe("Gemini Helium High");
  expect(catalog.published.find((model) => model.id === "gemini-2.5-pro")?.name).toBe("gemini-2.5-pro");
  expect(catalog.published.some((model) => model.id === "claude-sonnet-4")).toBe(false);
  expect(Object.keys(catalog.routable).sort()).toEqual(["gemini-2.5-pro", "gemini-helium-high"]);
  const entry = catalog.routable["gemini-helium-high"];
  expect(entry.limit?.context).toBe(512 * 1024);
  expect(entry.reasoning).toBeUndefined();
  expect(entry.tool_call).toBeUndefined();
});

test("M03 distinguishes selector publication from exact routable historical Gemini while requiring selector for Claude and GPT-OSS", () => {
  const raw = {
    models: {
      "gemini-helium-high": { displayName: "Helium High" },
      "gemini-2.5-pro": { displayName: "Old Gemini" },
      "gemini-history-high": { displayName: "History High" },
      "gemini-history-low": { displayName: "History Low" },
      "gemini-embedding-001": { displayName: "Embedding" },
      "gemini-disabled-old": { displayName: "Disabled", disabled: true },
      "claude-sonnet-old": { displayName: "Old Claude" },
      "gpt-oss-120b-old": { displayName: "Old GPT" },
      "claude-sonnet-selected": { displayName: "Selected Claude" },
      "gpt-oss-120b-selected": { displayName: "Selected GPT" },
    },
    agentModelSorts: [
      {
        groups: [{ modelIds: ["gemini-helium-high", "claude-sonnet-selected", "gpt-oss-120b-selected"] }],
      },
    ],
  };
  const catalog = parseAvailableModels(raw, { accountId: "A", project: "project-A", authVersion: "v1", now: T });
  const publishedIds = catalog.published.map((model) => model.id).sort();
  expect(publishedIds).toEqual(["claude-sonnet-selected", "gemini-helium-high", "gpt-oss-120b-selected"]);
  expect(Object.keys(catalog.routable).sort()).toEqual(
    [
      "claude-sonnet-selected",
      "gemini-2.5-pro",
      "gemini-helium-high",
      "gemini-history-high",
      "gemini-history-low",
      "gpt-oss-120b-selected",
    ].sort(),
  );
  expect(resolveModelForAccount(catalog, { model: "gemini-2.5-pro" }).upstreamModel).toBe("gemini-2.5-pro");
  expect(resolveModelForAccount(catalog, { model: "gemini-history-high" }).upstreamModel).toBe("gemini-history-high");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-2.5" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-2.5-pro-high" }), "model_unavailable");
  // Historical Gemini models outside the selector are exact-call only: no
  // family alias, default effort, or Helium-style spelling may select them.
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-history" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-4-history-high" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-history", effort: "high" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "claude-sonnet-old" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gpt-oss-120b-old" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "claude-new-model" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gpt-oss-new-model" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-disabled-old" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(catalog, { model: "gemini-embedding-001" }), "model_unavailable");
});

test("M04 rejects malformed or oversized catalogs without partial overwrite or borrowing another account's catalog", async () => {
  const hugeModels: Record<string, unknown> = {};
  for (let index = 0; index < 1001; index += 1) hugeModels[`gemini-model-${index}`] = { displayName: `M${index}` };
  const thousandModels: Record<string, unknown> = {};
  const thousandIds: string[] = [];
  for (let index = 0; index < 1000; index += 1) {
    const id = `gemini-model-${index}`;
    thousandModels[id] = { displayName: `M${index}` };
    thousandIds.push(id);
  }
  const invalidCases: Array<[string, unknown]> = [
    ["missing-models", { agentModelSorts: [] }],
    ["dangling-selector", { models: { "gemini-helium-high": { displayName: "H" } }, agentModelSorts: [{ groups: [{ modelIds: ["missing-model"] }] }] }],
    ["invalid-char-id", { models: { "bad id!": { displayName: "Bad" } }, agentModelSorts: [{ groups: [{ modelIds: ["bad id!"] }] }] }],
    ["too-long-id", { models: { ["g".repeat(129)]: { displayName: "Long" } }, agentModelSorts: [{ groups: [{ modelIds: ["g".repeat(129)] }] }] }],
    ["too-many-models", { models: hugeModels, agentModelSorts: [{ groups: [{ modelIds: Object.keys(hugeModels) }] }] }],
    [
      "too-many-sorts",
      {
        models: { "gemini-helium-high": { displayName: "H" } },
        agentModelSorts: Array.from({ length: 33 }, () => ({ groups: [{ modelIds: ["gemini-helium-high"] }] })),
      },
    ],
    [
      "too-many-groups",
      {
        models: { "gemini-helium-high": { displayName: "H" } },
        agentModelSorts: [{ groups: Array.from({ length: 65 }, () => ({ modelIds: ["gemini-helium-high"] })) }],
      },
    ],
    [
      "too-many-ids-in-group",
      {
        models: { "gemini-helium-high": { displayName: "H" } },
        agentModelSorts: [{ groups: [{ modelIds: Array.from({ length: 1001 }, () => "gemini-helium-high") }] }],
      },
    ],
  ];
  for (const [name, raw] of invalidCases) {
    try {
      parseAvailableModels(raw, { accountId: "A", project: "project-A", authVersion: "v1", now: T });
      throw new Error(`invalid catalog accepted: ${name}`);
    } catch (error) {
      if (!isPluginError(error)) throw error;
      expect(error.code).toBe("invalid_response");
    }
  }
  const boundaryId = "g".repeat(128);
  const boundary = parseAvailableModels(
    { models: { [boundaryId]: { displayName: "Boundary" } }, agentModelSorts: [{ groups: [{ modelIds: [boundaryId] }] }] },
    { accountId: "A", project: "project-A", authVersion: "v1", now: T },
  );
  expect(boundary.published.map((model) => model.id)).toEqual([boundaryId]);
  const thousand = parseAvailableModels(
    { models: thousandModels, agentModelSorts: [{ groups: [{ modelIds: thousandIds }] }] },
    { accountId: "A", project: "project-A", authVersion: "v1", now: T },
  );
  expect(thousand.published.length).toBe(1000);

  const store = new CatalogStore([accountCatalog("A", "project-A", ["gemini-helium-high"])]);
  await expectPluginFailureAsync(
    () =>
      store.refresh(
        { id: "A", project: "project-A", authVersion: "v1" },
        async () => ({ models: { "gemini-helium-high": { displayName: "H" } }, agentModelSorts: [{ groups: [{ modelIds: ["missing"] }] }] }),
        { force: true },
      ),
    "invalid_response",
  );
  expect(store.get("A", "v1")?.routable["gemini-helium-high"]).toBeDefined();
  expect(store.get("C", "v1")).toBeUndefined();
  expectPluginFailure(() => store.publishForAccount("C", "v1"), "catalog_unavailable");
});

test("M05 keeps the same-identity catalog stale on timeout and clears it on a valid empty table", async () => {
  const store = new CatalogStore([accountCatalog("A", "project-A", ["gemini-helium-high"])]);
  await expectPluginFailureAsync(
    () =>
      store.refresh(
        { id: "A", project: "project-A", authVersion: "v1" },
        async () => {
          throw new DOMException("The operation timed out", "TimeoutError");
        },
        { force: true },
      ),
    "catalog_timeout",
  );
  const stale = store.get("A", "v1");
  expect(stale).toBeDefined();
  expect(stale?.stale).toBe(true);
  expect(Object.keys(store.publishForAccount("A", "v1"))).toContain("gemini-4-helium-high");
  expect(store.get("A", "v2")).toBeUndefined();
  const empty = await store.refresh(
    { id: "A", project: "project-A", authVersion: "v1" },
    async () => ({ models: {}, agentModelSorts: [] }),
    { force: true },
  );
  expect(empty.stale).toBe(false);
  expect(empty.published).toEqual([]);
  expect(empty.routable).toEqual({});
  expect(Object.keys(store.publishForAccount("A", "v1"))).toEqual([]);

  const timeoutHost = await createFakeHost({ settings: { catalogTimeoutMs: 40 } });
  timeoutHost.upstream.setModelsHandler("A", () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // headers arrive, body never completes
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  });
  let timedOut = false;
  const timeoutStarted = Date.now();
  try {
    await withTimeout(timeoutHost.models("A"), 800, "catalog body timeout");
  } catch {
    timedOut = true;
  }
  expect(timedOut).toBe(true);
  expect(Date.now() - timeoutStarted).toBeLessThan(500);
  expect(timeoutHost.upstream.modelsCalls.length).toBe(1);
  expect(timeoutHost.upstream.modelsCalls[0].signal?.aborted).toBe(true);
  timeoutHost.upstream.setModelsHandler("A", undefined);
  timeoutHost.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  const recovered = await withTimeout(timeoutHost.models("A"), 1000, "catalog recovery");
  expect(Object.keys(recovered)).toContain("gemini-4-helium-high");

  const redirectHost = await createFakeHost();
  redirectHost.upstream.setModelsError("A", { status: 307, headers: { location: "https://evil.example/models" } });
  let redirectFailed = false;
  try {
    const result = await redirectHost.models("A");
    if (Object.keys(result).length === 0) redirectFailed = true;
  } catch {
    redirectFailed = true;
  }
  expect(redirectFailed).toBe(true);
  expect(redirectHost.upstream.externalCalls).toEqual([]);
  expect(redirectHost.upstream.modelsCalls.length).toBe(1);
  expect((redirectHost.upstream.modelsCalls[0].redirect) === "manual" || (redirectHost.upstream.modelsCalls[0].redirect) === "error").toBe(true);
});

test("M06 exact Helium spelling wins when both spellings exist on one account", () => {
  const catalog = accountCatalog("A", "project-A", ["gemini-helium-high", "gemini-4-helium-high"]);
  const first = resolveModelForAccount(catalog, { model: "gemini-4-helium-high" });
  expect(first.upstreamModel).toBe("gemini-4-helium-high");
  expect(first.exact).toBe(true);
  const second = resolveModelForAccount(catalog, { model: "gemini-helium-high" });
  expect(second.upstreamModel).toBe("gemini-helium-high");
  expect(second.exact).toBe(true);
});

test("M07 resolves confirmed Helium spellings per account while preserving requested correlation in the response", async () => {
  const catA = accountCatalog("A", "project-A", ["gemini-helium-high"]);
  const catB = accountCatalog("B", "project-B", ["gemini-4-helium-high"]);
  const fromA = resolveModelForAccount(catA, { model: "gemini-4-helium-high" });
  expect(fromA.upstreamModel).toBe("gemini-helium-high");
  expect(fromA.requestedModel).toBe("gemini-4-helium-high");
  expect(fromA.exact).toBe(false);
  const fromB = resolveModelForAccount(catB, { model: "gemini-helium-high" });
  expect(fromB.upstreamModel).toBe("gemini-4-helium-high");
  expect(fromB.requestedModel).toBe("gemini-helium-high");

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  host.upstream.setModelsResponse("B", availableModelsRaw(["gemini-4-helium-high"]));
  host.upstream.setGenerateHandler("A", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }));
  host.upstream.setGenerateHandler("B", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }));
  const resA = await host.chat("A", { model: "gemini-4-helium-high", messages: [{ role: "user", content: "hi" }] });
  expect(resA.status).toBe(200);
  expect(host.upstream.generateCalls.at(-1)?.model).toBe("gemini-helium-high");
  const bodyA = (await resA.json()) as Record<string, unknown>;
  expect(bodyA.model).toBe("gemini-4-helium-high");
  const resB = await host.chat("B", { model: "gemini-helium-high", messages: [{ role: "user", content: "hi" }] });
  expect(resB.status).toBe(200);
  expect(host.upstream.generateCalls.at(-1)?.model).toBe("gemini-4-helium-high");
  const bodyB = (await resB.json()) as Record<string, unknown>;
  expect(bodyB.model).toBe("gemini-helium-high");
});

test("M08 never strips digits globally or fuzzy matches aliases or display names", async () => {
  const carbon = accountCatalog("A", "project-A", ["gemini-carbon-high"]);
  expectPluginFailure(() => resolveModelForAccount(carbon, { model: "gemini-4-carbon-high" }), "model_unavailable");
  const helium = accountCatalog("A", "project-A", ["gemini-helium-high"]);
  expectPluginFailure(() => resolveModelForAccount(helium, { model: "gemini-44-helium-high" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(helium, { model: "Gemini 4 Helium (High)" }), "model_unavailable");
  for (const prototypeKey of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    expectPluginFailure(() => resolveModelForAccount(helium, { model: prototypeKey }), "model_unavailable");
  }

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-carbon-high"], { displayNames: { "gemini-carbon-high": "Gemini 4 Carbon High" } }));
  for (const model of ["gemini-4-carbon-high", "gemini-44-helium-high", "Gemini 4 Carbon High"]) {
    let failed = false;
    let status = 200;
    try {
      const response = await host.chat("A", { model, messages: [{ role: "user", content: "hi" }] });
      status = response.status;
    } catch {
      failed = true;
    }
    expect(failed || status >= 400).toBe(true);
  }
  expect(host.upstream.generateCalls.length).toBe(0);
});

test("M09 prefers the direct xhigh variant over the tiered variant regardless of catalog order", () => {
  const catalog = accountCatalog("A", "project-A", ["gemini-helium-tiered-xhigh", "gemini-helium-xhigh"]);
  const resolved = resolveModelForAccount(catalog, { model: "gemini-helium", effort: "xhigh" });
  expect(resolved.upstreamModel).toBe("gemini-helium-xhigh");
  expect(resolved.tiered).toBe(false);
});

test("M10 applies Helium spelling compatibility across tiered IDs while preserving the tiered layer", () => {
  const catalog = accountCatalog("A", "project-A", ["gemini-helium-tiered-xhigh"]);
  const resolved = resolveModelForAccount(catalog, { model: "gemini-4-helium-tiered-xhigh" });
  expect(resolved.upstreamModel).toBe("gemini-helium-tiered-xhigh");
  expect(resolved.tiered).toBe(true);
  const reverseCatalog = accountCatalog("B", "project-B", ["gemini-4-helium-tiered-xhigh"]);
  const reverse = resolveModelForAccount(reverseCatalog, { model: "gemini-helium-tiered-xhigh" });
  expect(reverse.upstreamModel).toBe("gemini-4-helium-tiered-xhigh");
  expect(reverse.tiered).toBe(true);
});

test("M11 never crosses between tiered and ordinary layers even with a single approximate candidate", () => {
  const onlyTiered = accountCatalog("A", "project-A", ["gemini-helium-tiered-high"]);
  expectPluginFailure(() => resolveModelForAccount(onlyTiered, { model: "gemini-helium-high" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(onlyTiered, { model: "gemini-helium", effort: "high" }), "model_unavailable");
  const onlyNormal = accountCatalog("A", "project-A", ["gemini-helium-high"]);
  expectPluginFailure(() => resolveModelForAccount(onlyNormal, { model: "gemini-helium-tiered-high" }), "model_unavailable");
  expectPluginFailure(() => resolveModelForAccount(onlyNormal, { model: "gemini-4-helium-tiered-high" }), "model_unavailable");
});

test("M12 picks the first existing direct effort in high, medium, low, minimal, xhigh, ultra order when no effort is given", () => {
  const order = ["high", "medium", "low", "minimal", "xhigh", "ultra"];
  for (let index = 0; index < order.length; index += 1) {
    const remaining = order.slice(index);
    const models = remaining.map((effort) => `gemini-helium-${effort}`);
    models.push("gemini-helium-tiered-high");
    const catalog = accountCatalog("A", "project-A", models);
    const resolved = resolveModelForAccount(catalog, { model: "gemini-helium" });
    expect(resolved.upstreamModel).toBe(`gemini-helium-${remaining[0]}`);
    expect(resolved.tiered).toBe(false);
  }
});

test("M13 rejects explicit unsupported, unknown and cross-spelling unavailable efforts without downgrading", async () => {
  const onlyHigh = accountCatalog("A", "project-A", ["gemini-helium-high"]);
  expectPluginFailure(() => resolveModelForAccount(onlyHigh, { model: "gemini-helium", effort: "xhigh" }), "unsupported_effort");
  expectPluginFailure(() => resolveModelForAccount(onlyHigh, { model: "gemini-helium", effort: "turbo" }), "unsupported_effort");
  expectPluginFailure(() => resolveModelForAccount(onlyHigh, { model: "gemini-4-helium", effort: "xhigh" }), "unsupported_effort");

  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  let failed = false;
  let status = 200;
  try {
    const response = await host.chat("A", {
      model: "gemini-helium",
      reasoning_effort: "xhigh",
      messages: [{ role: "user", content: "hi" }],
    });
    status = response.status;
  } catch {
    failed = true;
  }
  expect(failed || status >= 400).toBe(true);
  expect(host.upstream.generateCalls.length).toBe(0);
});

test("M14 keeps an exact model ID over effort hints and does not forward consumed effort parameters raw", () => {
  const catalog = accountCatalog("A", "project-A", ["gemini-helium-high", "gemini-helium-xhigh"]);
  const resolved = resolveModelForAccount(catalog, { model: "gemini-helium-high", effort: "xhigh", bodyEffort: "xhigh" });
  expect(resolved.upstreamModel).toBe("gemini-helium-high");
  expect(resolved.exact).toBe(true);
  const built = buildGenerateRequest({
    request: {
      model: "gemini-helium-high",
      reasoning_effort: "xhigh",
      messages: [{ role: "user", content: "hi" }],
    },
    upstreamModel: "gemini-helium-high",
    project: "project-A",
    stream: false,
    effort: "xhigh",
  });
  expect(built.envelope.model).toBe("gemini-helium-high");
  const native = built.envelope.request as Record<string, unknown>;
  expect(native.reasoning_effort).toBeUndefined();
  expect(JSON.stringify(built.envelope)).not.toContain("reasoning_effort");
  expect(JSON.stringify(built.envelope)).not.toContain("gemini-helium-high-high");
});

test("M15 (simulated scheduler contract) re-resolves project, model ID, credentials and body per account after switching from limited A to B", async () => {
  const host = await createFakeHost();
  host.upstream.setModelsResponse("A", availableModelsRaw(["gemini-helium-high"]));
  host.upstream.setModelsResponse("B", availableModelsRaw(["gemini-4-helium-high"]));
  host.upstream.setGenerateHandler("A", () =>
    errorJson(429, { error: { message: "You have exhausted your capacity on this model. Your quota will reset after 2m." } }, { "retry-after": "120" }),
  );
  host.upstream.setGenerateHandler("B", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "from B" }] }, finishReason: "STOP" }] } }));
  const wired = await wireSimulatedScheduler(host, { accountIds: ["A", "B"] });
  const result = await wired.scheduler.run({
    request: makeRequest("gemini-4-helium-high"),
    accounts: wired.accounts,
    config: { mode: "queue" },
  });
  expect(result.ok).toBe(true);
  expect(result.attempts.map((attempt) => attempt.accountId)).toEqual(["A", "B"]);
  expect(host.upstream.generateCalls.length).toBe(2);
  const [callA, callB] = host.upstream.generateCalls;
  expect(callA.accountId).toBe("A");
  expect(callA.model).toBe("gemini-helium-high");
  expect(callA.project).toBe("project-A");
  expect(callB.accountId).toBe("B");
  expect(callB.model).toBe("gemini-4-helium-high");
  expect(callB.project).toBe("project-B");
  expect(callB.accessToken).toBe(accountSeedToken("B"));
  expect(callB.bodyText).not.toBe(callA.bodyText);
  expect(JSON.stringify(callB.envelope)).not.toContain("project-A");
  expect(JSON.stringify(callB.envelope)).not.toContain('"gemini-helium-high"');
  expect(JSON.stringify(callB.envelope)).not.toContain("sentinel-signature-A");
  expect(wired.cooldowns.get("A", "gemini-helium-high")?.until).toBe(T + 120_000);

  const aliasHost = await createFakeHost({ accounts: [accountSeed("B")] });
  aliasHost.upstream.setModelsResponse("B", availableModelsRaw(["gemini-4-helium-high"]));
  aliasHost.upstream.setGenerateHandler("B", () => jsonResponse({ response: { candidates: [{ content: { parts: [{ text: "alias ok" }] }, finishReason: "STOP" }] } }));
  const aliasWired = await wireSimulatedScheduler(aliasHost, { accountIds: ["B"] });
  const aliasResult = await aliasWired.scheduler.run({
    request: makeRequest("gemini-helium-high"),
    accounts: aliasWired.accounts,
    config: { mode: "queue" },
  });
  expect(aliasResult.ok).toBe(true);
  expect(aliasHost.upstream.generateCalls.at(-1)?.model).toBe("gemini-4-helium-high");
});

function accountSeedToken(id: string): string {
  return `access-${id}-v1`;
}
