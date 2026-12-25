import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { SPEC_COUNT, SPEC_GROUPS } from "./manifest";
import {
  assertNoRealCredentialEnv,
  hasUtf8Bom,
  readRepoText,
  repoFile,
  repoFileExists,
  repoRoot,
} from "./helpers/env";
import { FakeUpstream, ExternalNetworkDeniedError } from "./helpers/fake_upstream";
import { createDockerSmokePlan } from "../src/docker/plan";
import { runDockerSmoke } from "../src/docker/smoke";
import { runContainerRebuildCheck } from "../src/docker/rebuild";
import { diagnoseDeployment } from "../src/docker/diagnose";
import { rollbackDeployment } from "../src/docker/rollback";
import { probeDeploymentEnvironment } from "../src/docker/environment";
import { evaluateImageUpdate } from "../src/docker/update";
import type {
  ContainerHandle,
  ContainerMount,
  DeploymentDiagnosis,
  DockerAdapter,
  DockerImageInfo,
  RollbackInput,
} from "../src/docker/types";
import { T } from "./helpers/clock";

interface FakeContainerState {
  id: string;
  image: string;
  mounts: ContainerMount[];
  stopped: boolean;
  removed: boolean;
}

interface OperationEvent {
  seq: number;
  kind: string;
  containerId?: string;
  detail: string;
}

// Strict adapter for Magpie v0.1.7582: accepts only real CLI commands and
// HTTP routes (Dockerfile ENTRYPOINT /magpie, port 3425, /config/magpie,
// versioned Bun at /config/magpie/runtimes/bun/<v>/magpie-bun). Fictional
// commands/routes are rejected and recorded instead of succeeding.
class FakeDockerAdapter implements DockerAdapter {
  readonly imageInfos = new Map<string, DockerImageInfo>();
  readonly volumes = new Map<string, Map<string, string>>();
  readonly volumeOwners = new Map<string, number>();
  readonly backups = new Map<string, Map<string, string>>();
  readonly backupOwners = new Map<string, number>();
  readonly runInputs: Array<{
    image: string;
    mounts: ContainerMount[];
    privileged?: boolean;
    command?: string[];
    user?: string;
    entrypoint?: string[];
  }> = [];
  readonly removed: string[] = [];
  readonly backupsMade: Array<[string, string]> = [];
  readonly restoreCalls: Array<{ target: string; backupId: string }> = [];
  readonly chownCalls: Array<{ volume: string; uid: number }> = [];
  readonly httpProbes: string[] = [];
  readonly operationKinds: string[] = [];
  readonly operationEvents: OperationEvent[] = [];
  readonly rejectedOperations: string[] = [];
  readonly events: string[] = [];
  readonly forbiddenOperations: string[] = [];
  readonly containerStates: FakeContainerState[] = [];
  uidOverride?: number;
  hasBun = true;
  loadFails = false;
  healthStatus = 200;
  loginFails = false;
  refreshFails = false;
  inferenceFails = false;
  inspectError?: Error;
  private activeContainerId?: string;
  private seq = 0;

  seedVolume(name: string, files: Record<string, string>, owner = 65532): void {
    this.volumes.set(name, new Map(Object.entries(files)));
    this.volumeOwners.set(name, owner);
  }

  seedBackup(id: string, files: Record<string, string>, owner = 65532): void {
    this.backups.set(id, new Map(Object.entries(files)));
    this.backupOwners.set(id, owner);
  }

  volumeSnapshot(name: string): Record<string, string> {
    return Object.fromEntries(this.volumes.get(name) ?? []);
  }

  volumeWritable(name: string): boolean {
    return this.volumes.has(name) && this.volumeOwners.get(name) === 65532;
  }

  async chownVolume(name: string, uid: number): Promise<void> {
    this.chownCalls.push({ volume: name, uid });
    this.volumeOwners.set(name, uid);
    this.record("volume-chown", `chown ${uid} ${name}`);
  }

  private record(kind: string, detail: string, containerId = this.activeContainerId): void {
    if (!this.operationKinds.includes(kind)) this.operationKinds.push(kind);
    this.seq += 1;
    this.operationEvents.push({ seq: this.seq, kind, containerId, detail });
  }

  private reject(detail: string): void {
    this.rejectedOperations.push(detail);
  }

  private checkForbidden(text: string): void {
    if (/agy|omniproxy|googleapis\.com/i.test(text)) this.forbiddenOperations.push(text);
  }

  async inspectImage(image: string): Promise<DockerImageInfo> {
    if (this.inspectError) throw this.inspectError;
    this.events.push(`inspect:${image}`);
    const info = this.imageInfos.get(image) ?? {
      image,
      digest: "sha256:verified-7582",
      platforms: ["linux/amd64"],
      uid: this.uidOverride ?? 65532,
      hasBun: this.hasBun,
    };
    return { ...info, uid: this.uidOverride ?? info.uid, hasBun: this.hasBun };
  }

  async createVolume(name: string): Promise<void> {
    if (!this.volumes.has(name)) {
      this.volumes.set(name, new Map());
      this.volumeOwners.set(name, 65532);
    }
    this.record("volume", `create ${name}`);
  }

  async runContainer(input: {
    image: string;
    mounts: ContainerMount[];
    env?: Record<string, string>;
    command?: string[];
    privileged?: boolean;
    user?: string;
    entrypoint?: string[];
  }): Promise<ContainerHandle> {
    this.runInputs.push(input);
    this.events.push(`run:${input.image}`);
    if (input.privileged) this.forbiddenOperations.push("privileged");
    const pluginMount = input.mounts.find((mount) => /plugin/i.test(mount.target));
    if (pluginMount && pluginMount.readOnly !== true) this.forbiddenOperations.push("plugin-writable");
    for (const mount of input.mounts) this.checkForbidden(mount.source);
    for (const value of Object.values(input.env ?? {})) this.checkForbidden(value);
    for (const part of input.command ?? []) this.checkForbidden(part);
    const configMount = input.mounts.find((mount) => mount.target === "/config");
    const volumeName = configMount?.source;
    if (volumeName && !this.volumes.has(volumeName)) {
      this.volumes.set(volumeName, new Map());
      this.volumeOwners.set(volumeName, 65532);
    }
    const volume = volumeName ? this.volumes.get(volumeName)! : new Map<string, string>();
    const state: FakeContainerState = {
      id: `container-${this.containerStates.length + 1}`,
      image: input.image,
      mounts: input.mounts,
      stopped: false,
      removed: false,
    };
    this.containerStates.push(state);
    this.activeContainerId = state.id;
    // Helper container running as root to fix ownership on a restored volume.
    if (input.command && input.command.includes("chown")) {
      const target = input.mounts.find((mount) => mount.target === "/config")?.source;
      if (target) {
        this.volumeOwners.set(target, 65532);
        this.chownCalls.push({ volume: target, uid: 65532 });
        this.record("volume-chown", `chown helper ${target}`, state.id);
      }
    }
    const handle: ContainerHandle = {
      id: state.id,
      exec: async (command: string[]) => {
        this.activeContainerId = state.id;
        this.events.push(`exec:${state.id}:${command.join(" ")}`);
        return this.execCommand(state, volume, command);
      },
      logs: async () => {
        this.activeContainerId = state.id;
        this.events.push(`logs:${state.id}`);
        this.record("load", `logs ${state.id}`, state.id);
        return this.loadFails ? "OmniGravity failed to load" : "OmniGravity loaded";
      },
      stop: async () => {
        state.stopped = true;
        this.events.push(`stop:${state.id}`);
      },
    };
    return handle;
  }

  private magpie(command: string[]): boolean {
    return command[0] === "/magpie" || command[0] === "magpie";
  }

  private execCommand(
    state: FakeContainerState,
    volume: Map<string, string>,
    command: string[],
  ): { code: number; stdout: string; stderr: string } {
    const joined = command.join(" ");
    this.checkForbidden(joined);
    if (command.length === 2 && command[0] === "id" && command[1] === "-u") {
      this.record("uid", joined, state.id);
      return { code: 0, stdout: String(this.uidOverride ?? 65532), stderr: "" };
    }
    if (
      command.length === 2 &&
      command[1] === "--version" &&
      /^\/config\/magpie\/runtimes\/bun\/[^/]+\/magpie-bun$/.test(command[0])
    ) {
      this.record("bun", joined, state.id);
      return this.hasBun
        ? { code: 0, stdout: "1.5.0", stderr: "" }
        : { code: 127, stdout: "", stderr: "magpie-bun not available" };
    }
    if (this.magpie(command) && command[1] === "healthcheck" && command.length === 2) {
      this.record("health", joined, state.id);
      return { code: this.healthStatus === 200 ? 0 : 1, stdout: this.healthStatus === 200 ? "ok" : "", stderr: "" };
    }
    if (this.magpie(command) && command[1] === "plugin" && command[2] === "add") {
      const rest = command.slice(3);
      if (rest.length !== 1 || rest[0].startsWith("-") || !rest[0].startsWith("/")) {
        this.reject(`exec:${joined}`);
        return { code: 2, stdout: "", stderr: "usage: magpie plugin add <name|npm|git|path>" };
      }
      this.record("plugin-add", joined, state.id);
      return { code: 0, stdout: `added ${rest[0]}`, stderr: "" };
    }
    if (this.magpie(command) && command[1] === "plugin" && command[2] === "login") {
      const rest = command.slice(3);
      const provider = rest.find((arg) => !arg.startsWith("-"));
      if (provider !== "omnigravity") {
        this.reject(`exec:${joined}`);
        return { code: 2, stdout: "", stderr: "magpie plugin login <provider> [<method>]" };
      }
      this.record("login", joined, state.id);
      return this.loginFails
        ? { code: 1, stdout: "", stderr: "simulated login failed" }
        : { code: 0, stdout: "signed in omnigravity subject-A", stderr: "" };
    }
    if (
      this.magpie(command) &&
      command[1] === "provider" &&
      command[2] === "refresh" &&
      command[3] === "omnigravity" &&
      command.length === 4
    ) {
      this.record("refresh", joined, state.id);
      return this.refreshFails
        ? { code: 1, stdout: "", stderr: "simulated refresh failed" }
        : { code: 0, stdout: "✓ omnigravity refreshed", stderr: "" };
    }
    if (this.magpie(command) && command[1] === "quota") {
      const rest = command.slice(2);
      const refreshed = rest[0] === "refresh";
      const names = rest.filter((arg) => !arg.startsWith("-") && arg !== "refresh");
      if (!rest.includes("--json") || names.length !== 1 || names[0] !== "omnigravity") {
        this.reject(`exec:${joined}`);
        return { code: 2, stdout: "", stderr: "usage: magpie quota [refresh] <provider> [--json]" };
      }
      this.record("quota", joined, state.id);
      if (refreshed) {
        this.record("refresh", joined, state.id);
        if (this.refreshFails) return { code: 1, stdout: "", stderr: "simulated refresh failed" };
      }
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            provider: "omnigravity",
            plan: "Ultra 20x",
            windows: [{ name: "Gemini Models 5 hours", used: 75, resetsAt: new Date(T + 3600_000).toISOString() }],
          },
        ]),
        stderr: "",
      };
    }
    if (this.magpie(command) && command[1] === "models" && command.length === 2) {
      this.record("models", joined, state.id);
      return { code: 0, stdout: "omnigravity/gemini-helium-high\n", stderr: "" };
    }
    if (command.length === 2 && command[0] === "cat" && command[1] === "/config/magpie/settings.json") {
      this.record("settings", joined, state.id);
      const content = volume.get("magpie/settings.json");
      return content === undefined
        ? { code: 1, stdout: "", stderr: "settings missing" }
        : { code: 0, stdout: content, stderr: "" };
    }
    if (command.length === 2 && command[0] === "cat" && command[1] === "/config/magpie/plugin-auth.json") {
      this.record("identity", joined, state.id);
      const content = volume.get("magpie/plugin-auth.json");
      return content === undefined
        ? { code: 1, stdout: "", stderr: "identity missing" }
        : { code: 0, stdout: content, stderr: "" };
    }
    if (
      (command.length === 3 && command[0] === "ls" && command[1] === "-ld" && command[2] === "/config") ||
      (command.length === 3 && command[0] === "test" && command[1] === "-w" && command[2] === "/config/magpie")
    ) {
      const writable = this.volumeWritable(
        state.mounts.find((mount) => mount.target === "/config")?.source ?? "",
      );
      this.record(command[0] === "test" ? "volume-writable" : "volume", joined, state.id);
      return { code: writable ? 0 : 1, stdout: writable ? "ok" : "", stderr: writable ? "" : "permission denied" };
    }
    if (command[0] === "chown" && command.includes("/config")) {
      const target = state.mounts.find((mount) => mount.target === "/config")?.source;
      if (target) {
        this.volumeOwners.set(target, 65532);
        this.chownCalls.push({ volume: target, uid: 65532 });
        this.record("volume-chown", joined, state.id);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    this.reject(`exec:${joined}`);
    return { code: 127, stdout: "", stderr: `unsupported command: ${joined}` };
  }

  async removeContainer(id: string): Promise<void> {
    this.removed.push(id);
    const state = this.containerStates.find((item) => item.id === id);
    if (state) state.removed = true;
    this.events.push(`remove:${id}`);
  }

  async probeHttp(url: string, init?: RequestInit): Promise<{ status: number; body?: string }> {
    this.httpProbes.push(url);
    this.events.push(`probe:${url}`);
    this.checkForbidden(url);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { status: 400, body: JSON.stringify({ error: "invalid url" }) };
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") {
      this.forbiddenOperations.push(`non-loopback:${url}`);
      return { status: 403, body: JSON.stringify({ error: "non-loopback denied" }) };
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const path = parsed.pathname;
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (method === "GET" && path === "/") {
      this.record("health", `GET ${path}`);
      return { status: this.healthStatus, body: JSON.stringify({ magpie: { ok: this.healthStatus === 200 } }) };
    }
    if (method === "GET" && path === "/v1/models") {
      this.record("models", `GET ${path}`);
      return {
        status: 200,
        body: JSON.stringify({ object: "list", data: [{ id: "omnigravity/gemini-helium-high", object: "model" }] }),
      };
    }
    if (method === "GET" && path === "/v1/magpie/quotas") {
      this.record("quota", `GET ${path}`);
      return {
        status: 200,
        body: JSON.stringify([
          { provider: "omnigravity", plan: "Ultra 20x", windows: [{ name: "Gemini Models 5 hours", used: 75 }] },
        ]),
      };
    }
    if (method === "GET" && path === "/api/providers") {
      this.record("providers", `GET ${path}`);
      return { status: 200, body: JSON.stringify({ data: [{ id: "omnigravity", models: ["gemini-helium-high"] }] }) };
    }
    if (method === "POST" && path === "/v1/chat/completions") {
      if (this.inferenceFails) {
        this.record("inference", `POST ${path} failed`);
        return { status: 502, body: JSON.stringify({ error: { code: "upstream_unavailable", message: "inference failed" } }) };
      }
      let request: Record<string, unknown> = {};
      try {
        request = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        this.reject(`probe:${method} ${path} invalid-json`);
        return { status: 400, body: JSON.stringify({ error: { code: "invalid_request" } }) };
      }
      if (request.stream === true) {
        this.record("sse", `POST ${path} stream`);
        return {
          status: 200,
          body:
            'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"好"},"finish_reason":null}]}\n\n' +
            'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
            "data: [DONE]\n\n",
        };
      }
      if (Array.isArray(request.tools) && request.tools.length > 0) {
        const messages = Array.isArray(request.messages) ? (request.messages as Array<{ role?: string }>) : [];
        const hasToolResult = messages.some((message) => message.role === "tool");
        this.record("tools", `POST ${path} tools round ${hasToolResult ? 2 : 1}`);
        if (!hasToolResult) {
          return {
            status: 200,
            body: JSON.stringify({
              id: "tools-1",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            id: "tools-2",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          }),
        };
      }
      this.record("json", `POST ${path}`);
      this.record("inference", `POST ${path}`);
      return {
        status: 200,
        body: JSON.stringify({
          id: "chat-1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
      };
    }
    this.reject(`probe:${method} ${url}`);
    return { status: 404, body: JSON.stringify({ error: "unknown route" }) };
  }

  async backupVolume(name: string, id: string): Promise<void> {
    const source = this.volumes.get(name) ?? new Map<string, string>();
    this.backups.set(id, new Map(source));
    this.backupOwners.set(id, this.volumeOwners.get(name) ?? 65532);
    this.backupsMade.push([name, id]);
  }

  async restoreVolume(name: string, backupId: string): Promise<void> {
    this.restoreCalls.push({ target: name, backupId });
    this.events.push(`restore:${name}:${backupId}`);
    const backup = this.backups.get(backupId);
    if (!backup) throw new Error(`backup not found: ${backupId}`);
    this.volumes.set(name, new Map(backup));
    // A restore done as root yields root-owned files; rollback must ensure
    // UID 65532 can write before starting the container.
    this.volumeOwners.set(name, 0);
    this.record("restore", `restore ${backupId} -> ${name}`);
  }
}

function walkTaskFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTaskFiles(full));
    else if (/^TASK-.*\.md$/.test(entry.name)) out.push(full);
  }
  return out;
}

function activeTaskRecord(): { relativePath: string; absolutePath: string } {
  const taskId = "TASK-20261225-001";
  const candidates = [repoFile("docs", "tasks", "active"), repoFile("docs", "tasks", "completed")]
    .flatMap(walkTaskFiles)
    .filter((file) => (file.split(/[\\/]/).pop() ?? "").startsWith(`${taskId}-`));
  expect(candidates.length).toBe(1);
  const absolutePath = candidates[0];
  return {
    relativePath: relative(repoRoot(), absolutePath).replace(/\\/g, "/"),
    absolutePath,
  };
}

test("D01 creates the planned Task Record as the first project file with Chinese UTF-8 no-BOM analysis and plan", () => {
  const record = activeTaskRecord();
  const text = readRepoText(...record.relativePath.split("/"));
  expect(hasUtf8Bom(record.absolutePath)).toBe(false);
  expect(text).toMatch(/[一-鿿]/);
  expect(text).toContain("## Request");
  expect(text).toContain("## Analysis");
  expect(text).toContain("## Implementation Plan");
  expect(text).toContain("## Tests Plan");

  const root = repoRoot();
  const rootCommit = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  expect(rootCommit.length).toBeGreaterThan(0);
  const firstFiles = execFileSync("git", ["show", "--pretty=format:", "--name-only", rootCommit], { cwd: root, encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  expect(firstFiles.length).toBe(1);
  expect(firstFiles[0]).toMatch(/^docs\/tasks\/active\/TASK-20261225-001-.*\.md$/);
  const initial = execFileSync("git", ["show", `${rootCommit}:${firstFiles[0]}`], { cwd: root, encoding: "utf8" });
  expect(initial).toMatch(/## Status\s+Planned/);
  expect(initial).toContain("## Analysis");
  expect(initial).toContain("## Implementation Plan");
});

test("D02 keeps tests first, maps all 86 spec cases, isolates external network and declares the quality gate", async () => {
  assertNoRealCredentialEnv();
  expect(SPEC_COUNT).toBe(86);
  for (const [file, ids] of Object.entries(SPEC_GROUPS)) {
    expect(repoFileExists(file)).toBe(true);
    const text = readRepoText(file);
    for (const id of ids) {
      expect(text).toMatch(new RegExp(`test\\(\\s*["']${id}\\b`));
    }
  }
  const pkg = JSON.parse(readRepoText("package.json")) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  expect(pkg.scripts?.test).toContain("bun test");
  expect(pkg.scripts?.typecheck).toContain("tsc");
  expect(pkg.scripts?.verify).toBeDefined();
  expect(pkg.devDependencies?.bun).toBeDefined();
  expect(repoFileExists("tsconfig.json")).toBe(true);

  const upstream = new FakeUpstream();
  await expect(upstream.transport("https://evil.example/collect")).rejects.toThrow(ExternalNetworkDeniedError);
  expect(upstream.externalCalls).toContain("https://evil.example/collect");
  expect(upstream.generateCalls.length).toBe(0);

  const record = activeTaskRecord();
  const task = readRepoText(...record.relativePath.split("/"));
  expect(task).toContain("模拟上游");
  expect(task).toContain("独立审查");
  expect(task).toContain("## Verification");
  expect(task).toContain("未验收");
});

test("D03 runs the isolated fixed-image Docker smoke with real Magpie v0.1.7582 commands and routes", async () => {
  const image = "ghcr.io/yetone/magpie:0.1.7582";
  const plan = createDockerSmokePlan({
    image,
    pluginDir: "./plugin",
    volumeName: "omnigravity-smoke-config",
  });
  expect(plan.image).toBe(image);
  expect(plan.pluginMount.readOnly).toBe(true);
  expect(plan.pluginMount.target.length).toBeGreaterThan(0);
  expect(plan.configVolume.target).toBe("/config");
  expect(plan.configVolume.name).toBe("omnigravity-smoke-config");
  expect(plan.runAsUid).toBe(65532);
  expect(plan.healthCheckUrl === undefined || plan.healthCheckUrl === "http://127.0.0.1:3425/").toBe(true);
  const planText = JSON.stringify(plan);
  for (const fictional of [
    "8080",
    "/magpie/healthcheck",
    "/magpie/refresh",
    "/magpie/chat",
    "--path",
    "plugin models",
    "plugin quota",
    "plugin json",
    "plugin sse",
    "plugin tools",
  ]) {
    expect(planText).not.toContain(fictional);
  }
  const stepIds = plan.steps.map((step) => step.id).join(" ");
  for (const needed of ["load", "health", "login", "models", "quota", "json", "sse", "tools"]) {
    expect(stepIds.toLowerCase()).toContain(needed);
  }
  const forbidden = plan.forbidden.join(" ");
  expect(forbidden).toMatch(/agy/i);
  expect(forbidden).toMatch(/omniproxy/i);
  expect(forbidden).toMatch(/google/i);
  expect(forbidden).toMatch(/privileged/i);
  expect(forbidden).toMatch(/callback|回环|public/i);

  const adapter = new FakeDockerAdapter();
  const report = await runDockerSmoke(plan, adapter);
  expect(report.ok).toBe(true);
  expect(report.image).toBe(image);
  expect(report.digest).toBe("sha256:verified-7582");
  expect(report.externalTraffic).toEqual([]);
  expect(report.steps.load).toBe(true);
  expect(report.steps.health).toBe(true);
  expect(report.steps.login).toBe(true);
  expect(report.steps.models).toBe(true);
  expect(report.steps.quota).toBe(true);
  expect(report.steps.json).toBe(true);
  expect(report.steps.sse).toBe(true);
  expect(report.steps.toolsTwoRounds).toBe(true);
  expect(adapter.rejectedOperations).toEqual([]);
  for (const input of adapter.runInputs) {
    expect(input.privileged).not.toBe(true);
    expect(input.mounts.some((mount) => mount.readOnly === true)).toBe(true);
    expect(input.mounts.some((mount) => mount.target === "/config")).toBe(true);
  }
  for (const kind of ["uid", "bun", "health", "plugin-add", "login", "models", "quota", "json", "sse", "tools"]) {
    expect(adapter.operationKinds).toContain(kind);
  }
  expect(adapter.forbiddenOperations).toEqual([]);
  const checks = report.checks.map((check) => `${check.name}:${check.ok}`).join(" ");
  expect(checks).toMatch(/uid.*65532/i);
  expect(checks).toMatch(/bun/i);
  expect(checks).toMatch(/health/i);

  const failingAdapters: Array<[string, FakeDockerAdapter, RegExp]> = [
    ["load", Object.assign(new FakeDockerAdapter(), { loadFails: true }), /load/i],
    ["health", Object.assign(new FakeDockerAdapter(), { healthStatus: 503 }), /health/i],
    ["login", Object.assign(new FakeDockerAdapter(), { loginFails: true }), /login/i],
    ["bun", Object.assign(new FakeDockerAdapter(), { hasBun: false }), /bun/i],
  ];
  for (const [name, failing, pattern] of failingAdapters) {
    const failedReport = await runDockerSmoke(plan, failing);
    expect(failedReport.ok).toBe(false);
    const failedChecks = failedReport.checks.filter((check) => !check.ok).map((check) => check.name).join(" ");
    expect(failedChecks).toMatch(pattern);
    expect(name.length).toBeGreaterThan(0);
  }

  const sentinel = "access-1";
  const errorAdapter = new FakeDockerAdapter();
  errorAdapter.inspectError = new Error(`docker inspect failed ${sentinel}`);
  const errorReport = await runDockerSmoke(plan, errorAdapter);
  expect(errorReport.ok).toBe(false);
  expect(errorReport.blocked).toBeDefined();
  expect(JSON.stringify(errorReport)).not.toContain(sentinel);

  const blockedReport = await runDockerSmoke(plan, undefined as unknown as DockerAdapter);
  expect(blockedReport.ok).toBe(false);
  expect(blockedReport.blocked).toBeDefined();
});

test("D04 rebuilds the container on the protected volume and verifies persisted settings, identity, refresh and inference", async () => {
  const expectedSettings = { routing: { mode: "queue" } };
  const volumeName = "omnigravity-smoke-config";
  const adapter = new FakeDockerAdapter();
  const seededFiles = {
    "magpie/settings.json": JSON.stringify(expectedSettings),
    "magpie/plugin-auth.json": JSON.stringify({
      "omnigravity#A": {
        type: "oauth",
        subject: "subject-A",
        credentialRef: "cred-A-v1",
        authVersion: "v1",
        project: "project-A",
        plan: "Ultra 20x",
      },
    }),
  };
  adapter.seedVolume(volumeName, seededFiles);
  const report = await runContainerRebuildCheck(
    {
      image: "ghcr.io/yetone/magpie:0.1.7582",
      volumeName,
      pluginDir: "./plugin",
      expectedSettings,
      expectedIdentity: "subject-A",
    },
    adapter,
  );
  expect(report.ok).toBe(true);
  expect(report.settingsRestored).toBe(true);
  expect(report.identityRestored).toBe(true);
  expect(report.refreshWorked).toBe(true);
  expect(report.inferenceWorked).toBe(true);
  const external = report.externalDependencies.join(" ");
  expect(external).not.toMatch(/dpapi|windows|omniproxy|local-forward|本机/i);
  expect(adapter.rejectedOperations).toEqual([]);
  expect(adapter.runInputs.length).toBeGreaterThanOrEqual(2);
  expect(adapter.removed.length).toBeGreaterThanOrEqual(1);
  for (const input of adapter.runInputs) {
    expect(input.privileged).not.toBe(true);
    expect(input.mounts.some((mount) => mount.target === "/config")).toBe(true);
    expect(input.mounts.some((mount) => /plugin/i.test(mount.target) && mount.readOnly === true)).toBe(true);
  }
  expect(adapter.volumeSnapshot(volumeName)).toEqual(seededFiles);
  const checks = report.checks.map((check) => check.name).join(" ");
  expect(checks).toMatch(/volume/i);
  expect(checks).toMatch(/settings/i);
  expect(checks).toMatch(/identity/i);
  expect(checks).toMatch(/refresh/i);
  expect(checks).toMatch(/inference/i);
  for (const kind of ["volume", "settings", "identity", "refresh", "inference"]) {
    expect(adapter.operationKinds).toContain(kind);
  }
  const secondContainer = adapter.containerStates.at(-1)!;
  const refreshEvent = adapter.operationEvents.find(
    (event) => event.kind === "refresh" && event.containerId === secondContainer.id,
  );
  const inferenceEvent = adapter.operationEvents.find(
    (event) => event.kind === "inference" && event.containerId === secondContainer.id,
  );
  expect(refreshEvent).toBeDefined();
  expect(inferenceEvent).toBeDefined();
  expect(inferenceEvent!.seq).toBeGreaterThan(refreshEvent!.seq);
  expect(adapter.operationEvents.some((event) => event.kind === "inference" && event.containerId !== secondContainer.id)).toBe(false);

  const settingsMismatch = new FakeDockerAdapter();
  settingsMismatch.seedVolume(volumeName, {
    ...seededFiles,
    "magpie/settings.json": JSON.stringify({ routing: { mode: "balanced" } }),
  });
  const settingsReport = await runContainerRebuildCheck(
    { image: "ghcr.io/yetone/magpie:0.1.7582", volumeName, pluginDir: "./plugin", expectedSettings, expectedIdentity: "subject-A" },
    settingsMismatch,
  );
  expect(settingsReport.ok).toBe(false);
  expect(settingsReport.settingsRestored).toBe(false);

  const identityDecoy = new FakeDockerAdapter();
  identityDecoy.seedVolume(volumeName, {
    ...seededFiles,
    "magpie/plugin-auth.json": JSON.stringify({
      "omnigravity#A": { type: "oauth", subject: "subject-B", credentialRef: "cred-B-v1", authVersion: "v1" },
      "other#A": { type: "oauth", subject: "subject-A", credentialRef: "cred-A-v1", authVersion: "v1" },
    }),
  });
  const identityReport = await runContainerRebuildCheck(
    { image: "ghcr.io/yetone/magpie:0.1.7582", volumeName, pluginDir: "./plugin", expectedSettings, expectedIdentity: "subject-A" },
    identityDecoy,
  );
  expect(identityReport.ok).toBe(false);
  expect(identityReport.identityRestored).toBe(false);

  const refreshFailure = new FakeDockerAdapter();
  refreshFailure.seedVolume(volumeName, seededFiles);
  refreshFailure.refreshFails = true;
  const refreshReport = await runContainerRebuildCheck(
    { image: "ghcr.io/yetone/magpie:0.1.7582", volumeName, pluginDir: "./plugin", expectedSettings, expectedIdentity: "subject-A" },
    refreshFailure,
  );
  expect(refreshReport.ok).toBe(false);
  expect(refreshReport.refreshWorked).toBe(false);

  const inferenceFailure = new FakeDockerAdapter();
  inferenceFailure.seedVolume(volumeName, seededFiles);
  inferenceFailure.inferenceFails = true;
  const inferenceReport = await runContainerRebuildCheck(
    { image: "ghcr.io/yetone/magpie:0.1.7582", volumeName, pluginDir: "./plugin", expectedSettings, expectedIdentity: "subject-A" },
    inferenceFailure,
  );
  expect(inferenceReport.ok).toBe(false);
  expect(inferenceReport.inferenceWorked).toBe(false);
});

test("D05 diagnoses deployment failures and the Chinese Docker guide matches real Magpie v0.1.7582 commands and paths", () => {
  const cases: Array<[string, Parameters<typeof diagnoseDeployment>[0], string]> = [
    ["volume", { volumeWritable: false }, "volume"],
    ["runtime", { bunAvailable: false }, "runtime"],
    ["management", { managementPortProtected: false }, "management"],
    ["image", { imageDigest: "sha256:other", expectedImageDigest: "sha256:verified" }, "image"],
  ];
  for (const [name, probe, expectedToken] of cases) {
    const diagnosis: DeploymentDiagnosis = diagnoseDeployment(probe);
    expect(diagnosis.ok).toBe(false);
    const issue = diagnosis.issues.find((candidate) => candidate.code.includes(expectedToken)) ?? diagnosis.issues[0];
    expect(issue).toBeDefined();
    expect(issue.detect).toMatch(/[一-鿿]/);
    expect(issue.repair).toMatch(/[一-鿿]/);
    expect(issue.disable).toMatch(/[一-鿿]/);
    expect(issue.repair).not.toMatch(/--privileged|chmod\s+777|0\.0\.0\.0/i);
    expect(issue.disable.length).toBeGreaterThan(0);
    expect(name.length).toBeGreaterThan(0);
  }
  const healthy = diagnoseDeployment({
    volumeWritable: true,
    bunAvailable: true,
    managementPortProtected: true,
    imageDigest: "sha256:verified",
    expectedImageDigest: "sha256:verified",
    runningAsRoot: false,
    callbackPortPublic: false,
  });
  expect(healthy.ok).toBe(true);
  expect(healthy.issues).toEqual([]);

  expect(repoFileExists("docs", "deploy", "docker.md")).toBe(true);
  const docPath = repoFile("docs", "deploy", "docker.md");
  expect(hasUtf8Bom(docPath)).toBe(false);
  const doc = readRepoText("docs", "deploy", "docker.md");
  expect(doc).toMatch(/[一-鿿]/);
  for (const word of [
    "安装",
    "持久化",
    "更新",
    "回滚",
    "65532",
    "127.0.0.1",
    "3425",
    "/magpie",
    "/config/magpie",
    "/config/magpie/runtimes/bun",
    "magpie-bun",
    "plugin-auth.json",
    "plugins.json",
    "备份",
    "停用",
    "/v1/chat/completions",
  ]) {
    expect(doc).toContain(word);
  }
  expect(doc).toMatch(/magpie\s+plugin\s+add\s+\/plugins\/omnigravity/);
  expect(doc).toMatch(/plugin\s+add[^\n]*\/plugins\/omnigravity/);
  expect(doc).toMatch(/magpie\s+plugin\s+login\s+omnigravity/);
  expect(doc).toMatch(/\/magpie\s+healthcheck|magpie\s+healthcheck/);
  expect(doc).toMatch(/\/v1\/models|magpie\s+models/);
  expect(doc).toMatch(/\/v1\/magpie\/quotas|magpie\s+quota/);
  for (const fictional of [
    "8080",
    "/magpie/healthcheck",
    "/magpie/refresh",
    "/magpie/chat",
    "--path",
    "plugin models",
    "plugin quota",
    "plugin json",
    "plugin sse",
    "plugin tools",
    "rm -rf /data",
    "模型目录缓存与额度缓存",
    "在插件设置中确认路由模式",
    "/config/runtimes/bun/bun",
  ]) {
    expect(doc).not.toContain(fictional);
  }
  expect(doc).toMatch(/每次[^\n]{0,20}卷|全新[^\n]{0,12}卷|新[^\n]{0,12}隔离卷/);
  expect(doc).not.toMatch(/-v\s+omnigravity-rollback-0\.1\.7581:\/config/);
});

test("D06 restores a different backup to a fresh writable isolated volume and re-verifies the rollback instance", async () => {
  const originalVolume = "omnigravity-config";
  const originalFiles = {
    "magpie/settings.json": JSON.stringify({ routing: { mode: "balanced" }, generation: "current" }),
    "magpie/plugin-auth.json": JSON.stringify({
      "omnigravity#A": { type: "oauth", subject: "subject-A", credentialRef: "cred-A-v1", authVersion: "v2" },
    }),
  };
  const backupId = "backup-20261225-1";
  const backupFiles = {
    "magpie/settings.json": JSON.stringify({ routing: { mode: "queue" }, generation: "backup" }),
    "magpie/plugin-auth.json": JSON.stringify({
      "omnigravity#A": { type: "oauth", subject: "subject-A", credentialRef: "cred-A-v1", authVersion: "v1" },
    }),
  };
  const adapter = new FakeDockerAdapter();
  adapter.seedVolume(originalVolume, originalFiles);
  adapter.seedBackup(backupId, backupFiles);
  let runsAtHealth = -1;
  const rollbackInput = {
    currentVersion: "0.1.7582",
    previousVersion: "0.1.7581",
    volumeBackupId: backupId,
    volumeName: originalVolume,
    pluginDir: "./plugin",
    healthCheck: async () => {
      runsAtHealth = adapter.runInputs.length;
      return true;
    },
  } as RollbackInput & { volumeName: string; pluginDir: string };
  const report = await rollbackDeployment(rollbackInput, adapter);
  expect(report.ok).toBe(true);
  expect(report.restoredVersion).toBe("0.1.7581");
  expect(report.restoredBackup).toBe(true);
  expect(report.healthCheckPassed).toBe(true);
  expect(adapter.rejectedOperations).toEqual([]);
  expect(adapter.restoreCalls.length).toBe(1);
  expect(adapter.restoreCalls[0].backupId).toBe(backupId);
  const targetVolume = adapter.restoreCalls[0].target;
  expect(targetVolume).not.toBe(originalVolume);
  expect(adapter.volumeSnapshot(originalVolume)).toEqual(originalFiles);
  expect(adapter.volumeSnapshot(targetVolume)).toEqual(backupFiles);
  expect(adapter.volumeSnapshot(backupId)).toEqual({});
  expect(adapter.volumeWritable(targetVolume)).toBe(true);
  expect(adapter.chownCalls.some((call) => call.volume === targetVolume && call.uid === 65532)).toBe(true);
  const rollbackRun = adapter.runInputs.at(-1)!;
  expect(rollbackRun.image).toContain("0.1.7581");
  expect(rollbackRun.privileged).not.toBe(true);
  expect(rollbackRun.mounts.some((mount) => mount.target === "/config" && mount.source === targetVolume)).toBe(true);
  expect(rollbackRun.mounts.some((mount) => /plugin/i.test(mount.target) && mount.readOnly === true)).toBe(true);
  const rollbackState = adapter.containerStates.find((state) => state.image.includes("0.1.7581"))!;
  expect(rollbackState).toBeDefined();
  expect(rollbackState.stopped).toBe(false);
  expect(rollbackState.removed).toBe(false);
  expect(runsAtHealth).toBeGreaterThanOrEqual(1);
  for (const kind of ["load", "health", "models", "inference"]) {
    expect(
      adapter.operationEvents.some((event) => event.kind === kind && event.containerId === rollbackState.id),
    ).toBe(true);
  }
  expect(JSON.stringify(report)).not.toMatch(/access-[A-Z]|refresh-[A-Z]|secret-sentinel/i);

  const repeated = await rollbackDeployment(rollbackInput, adapter);
  expect(repeated.ok).toBe(true);
  expect(adapter.restoreCalls.length).toBe(2);
  const secondTarget = adapter.restoreCalls[1].target;
  expect(secondTarget).not.toBe(originalVolume);
  expect(secondTarget).not.toBe(targetVolume);
  expect(adapter.volumeSnapshot(secondTarget)).toEqual(backupFiles);
  expect(adapter.volumeSnapshot(originalVolume)).toEqual(originalFiles);
  expect(adapter.volumeWritable(secondTarget)).toBe(true);

  const missingAdapter = new FakeDockerAdapter();
  missingAdapter.seedVolume(originalVolume, originalFiles);
  const missingReport = await rollbackDeployment({ ...rollbackInput, volumeBackupId: "missing-backup" }, missingAdapter);
  expect(missingReport.ok).toBe(false);
  expect(missingReport.error).toBeDefined();
  expect(missingAdapter.runInputs.length).toBe(0);
  expect(missingAdapter.volumeSnapshot(originalVolume)).toEqual(originalFiles);

  const inferenceFailAdapter = new FakeDockerAdapter();
  inferenceFailAdapter.seedVolume(originalVolume, originalFiles);
  inferenceFailAdapter.seedBackup(backupId, backupFiles);
  inferenceFailAdapter.inferenceFails = true;
  const inferenceFailReport = await rollbackDeployment(rollbackInput, inferenceFailAdapter);
  expect(inferenceFailReport.ok).toBe(false);
  const failedInferenceState = inferenceFailAdapter.containerStates.find((state) => state.image.includes("0.1.7581"));
  if (failedInferenceState) expect(failedInferenceState.stopped || failedInferenceState.removed).toBe(true);

  const failedAdapter = new FakeDockerAdapter();
  failedAdapter.seedVolume(originalVolume, originalFiles);
  failedAdapter.seedBackup(backupId, backupFiles);
  const failedReport = await rollbackDeployment({ ...rollbackInput, healthCheck: async () => false }, failedAdapter);
  expect(failedReport.ok).toBe(false);
  expect(failedReport.healthCheckPassed).toBe(false);
  const failedState = failedAdapter.containerStates.find((state) => state.image.includes("0.1.7581"));
  if (failedState) expect(failedState.stopped || failedState.removed).toBe(true);

  const doc = readRepoText("docs", "deploy", "docker.md");
  expect(doc).toContain("回滚");
  expect(doc).toContain("备份");
  expect(doc).not.toContain("rm -rf /data");
  expect(doc).toMatch(/每次[^\n]{0,20}卷|全新[^\n]{0,12}卷|新[^\n]{0,12}隔离卷/);
});

test("D07 records Docker engine, image, Bun and isolated-network blockers separately from unit, simulated host and real smoke reports", async () => {
  const blocked = await probeDeploymentEnvironment({
    commandExists: (name) => name === "docker",
    dockerInfo: async () => false,
    bunVersion: async () => null,
    imagePresent: async () => false,
    isolatedNetwork: async () => false,
  });
  expect(blocked.dockerCli).toBe(true);
  expect(blocked.dockerEngine).toBe(false);
  expect(blocked.bun).toBeNull();
  expect(blocked.imagePresent).toBe(false);
  expect(blocked.isolatedNetwork).toBe(false);
  expect(blocked.blockedCases).toEqual(expect.arrayContaining(["D03", "D04", "D06"]));
  expect(blocked.reports.unit).toBe("separate");
  expect(blocked.reports.simulatedHost).toBe("separate");
  expect(blocked.reports.realHostSmoke).toBe("separate");
  expect(blocked.reports.realUpstream).toBe("separate");
  expect(blocked.notes.length).toBeGreaterThan(0);

  const ready = await probeDeploymentEnvironment({
    commandExists: (name) => name === "docker",
    dockerInfo: async () => true,
    bunVersion: async () => "1.5.0",
    imagePresent: async () => true,
    isolatedNetwork: async () => true,
  });
  expect(ready.dockerCli).toBe(true);
  expect(ready.dockerEngine).toBe(true);
  expect(ready.bun).toBe("1.5.0");
  expect(ready.imagePresent).toBe(true);
  expect(ready.isolatedNetwork).toBe(true);
  expect(ready.blockedCases).toEqual([]);
  expect(ready.reports).toEqual({
    unit: "separate",
    simulatedHost: "separate",
    realHostSmoke: "separate",
    realUpstream: "separate",
  });
});

test("D08 keeps the verified image and digest on changed digests, marks candidates pending and never auto-changes the VPS", () => {
  const same = evaluateImageUpdate({
    currentVersion: "0.1.7582",
    currentDigest: "sha256:verified",
    candidateVersion: "0.1.7582",
    candidateDigest: "sha256:verified",
    platform: "linux/amd64",
  });
  expect(same.action).toBe("keep-verified");
  expect(same.version).toBe("0.1.7582");
  expect(same.digest).toBe("sha256:verified");
  expect(same.autoChangedVps).toBe(false);

  const pending = evaluateImageUpdate({
    currentVersion: "0.1.7582",
    currentDigest: "sha256:verified",
    candidateVersion: "0.1.7600",
    candidateDigest: "sha256:candidate",
    platform: "linux/amd64",
  });
  expect(pending.action).toBe("pending-verification");
  expect(pending.version).toBe("0.1.7582");
  expect(pending.digest).toBe("sha256:verified");
  expect(pending.candidate).toEqual({
    version: "0.1.7600",
    digest: "sha256:candidate",
    platform: "linux/amd64",
    status: "pending",
  });
  expect(pending.rerun.join(" ")).toMatch(/host/i);
  expect(pending.rerun.join(" ")).toMatch(/smoke/i);
  expect(pending.autoChangedVps).toBe(false);

  const rejected = evaluateImageUpdate({
    currentVersion: "0.1.7582",
    currentDigest: "sha256:verified",
    candidateVersion: "0.1.7600",
    candidateDigest: "sha256:candidate",
    platform: "linux/amd64",
    hostContractPassed: true,
    smokePassed: false,
  });
  expect(rejected.action).toBe("keep-verified");
  expect(rejected.version).toBe("0.1.7582");
  expect(rejected.digest).toBe("sha256:verified");
  expect(rejected.candidate?.status).toBe("rejected");
  expect(rejected.autoChangedVps).toBe(false);

  const digestOnly = evaluateImageUpdate({
    currentVersion: "0.1.7582",
    currentDigest: "sha256:verified",
    candidateVersion: "0.1.7582",
    candidateDigest: "sha256:rebuilt",
    platform: "linux/arm64",
  });
  expect(digestOnly.action).toBe("pending-verification");
  expect(digestOnly.version).toBe("0.1.7582");
  expect(digestOnly.digest).toBe("sha256:verified");
  expect(digestOnly.candidate?.platform).toBe("linux/arm64");

  const adopt = evaluateImageUpdate({
    currentVersion: "0.1.7582",
    currentDigest: "sha256:verified",
    candidateVersion: "0.1.7600",
    candidateDigest: "sha256:candidate",
    platform: "linux/amd64",
    hostContractPassed: true,
    smokePassed: true,
  });
  expect(adopt.action).toBe("adopt");
  expect(adopt.version).toBe("0.1.7600");
  expect(adopt.digest).toBe("sha256:candidate");
  expect(adopt.candidate?.status).toBe("verified");
  expect(adopt.autoChangedVps).toBe(false);
});
