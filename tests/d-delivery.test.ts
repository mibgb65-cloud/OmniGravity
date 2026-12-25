import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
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
} from "../src/docker/types";

class FakeDockerAdapter implements DockerAdapter {
  readonly runInputs: Array<{ image: string; mounts: ContainerMount[]; privileged?: boolean; command?: string[] }> = [];
  readonly removed: string[] = [];
  readonly backups: Array<[string, string]> = [];
  readonly restored: Array<[string, string]> = [];
  readonly httpProbes: string[] = [];

  async inspectImage(image: string): Promise<DockerImageInfo> {
    return { image, digest: "sha256:verified-7582", platforms: ["linux/amd64"], uid: 65532, hasBun: true };
  }

  async runContainer(input: { image: string; mounts: ContainerMount[]; privileged?: boolean; command?: string[] }): Promise<ContainerHandle> {
    this.runInputs.push(input);
    return {
      id: `container-${this.runInputs.length}`,
      exec: async (command: string[]) => ({
        code: 0,
        stdout: command.includes("id") ? "uid=65532 gid=65532" : "ok",
        stderr: "",
      }),
      logs: async () => "OmniGravity loaded; health ok",
      stop: async () => undefined,
    };
  }

  async removeContainer(id: string): Promise<void> {
    this.removed.push(id);
  }

  async probeHttp(url: string): Promise<{ status: number; body?: string }> {
    this.httpProbes.push(url);
    return {
      status: 200,
      body: JSON.stringify({
        ok: true,
        plugin: "omnigravity",
        models: ["gemini-helium-high"],
        quota: { plan: "Ultra 20x", windows: [{ name: "Gemini Models 5 hours", used: 75 }] },
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        sse: true,
        tools: true,
      }),
    };
  }

  async backupVolume(name: string, id: string): Promise<void> {
    this.backups.push([name, id]);
  }

  async restoreVolume(name: string, backupId: string): Promise<void> {
    this.restored.push([name, backupId]);
  }
}

function activeTaskRecord(): { relativePath: string; absolutePath: string } {
  const dir = repoFile("docs", "tasks", "active");
  const files = readdirSync(dir).filter((name) => /^TASK-.*\.md$/.test(name));
  expect(files.length).toBeGreaterThanOrEqual(1);
  return {
    relativePath: `docs/tasks/active/${files[0]}`,
    absolutePath: repoFile("docs", "tasks", "active", files[0]),
  };
}

test("D01 creates the planned Task Record as the first project file with Chinese UTF-8 no-BOM analysis and plan", () => {
  const record = activeTaskRecord();
  const text = readRepoText("docs", "tasks", "active", record.relativePath.split("/").pop()!);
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
  expect(firstFiles).toEqual([record.relativePath]);
  const initial = execFileSync("git", ["show", `${rootCommit}:${record.relativePath}`], { cwd: root, encoding: "utf8" });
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
  const task = readRepoText("docs", "tasks", "active", record.relativePath.split("/").pop()!);
  expect(task).toContain("模拟上游");
  expect(task).toContain("独立审查");
  expect(task).toContain("## Verification");
});

test("D03 runs the isolated fixed-image Docker smoke with read-only plugin mount, config volume, UID 65532 and no external traffic", async () => {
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
  expect(adapter.runInputs.length).toBeGreaterThan(0);
  for (const input of adapter.runInputs) {
    expect(input.privileged).not.toBe(true);
    expect(input.mounts.some((mount) => mount.readOnly === true)).toBe(true);
    expect(input.mounts.some((mount) => mount.target === "/config")).toBe(true);
  }
  const checks = report.checks.map((check) => `${check.name}:${check.ok}`).join(" ");
  expect(checks).toMatch(/uid.*65532/i);
  expect(checks).toMatch(/bun/i);
  expect(checks).toMatch(/health/i);
});

test("D04 rebuilds the container on the protected volume and recovers settings, identity, refresh and inference without local dependencies", async () => {
  const adapter = new FakeDockerAdapter();
  const report = await runContainerRebuildCheck(
    {
      image: "ghcr.io/yetone/magpie:0.1.7582",
      volumeName: "omnigravity-smoke-config",
      pluginDir: "./plugin",
      expectedSettings: { routing: { mode: "queue" } },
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
  expect(adapter.runInputs.length).toBeGreaterThanOrEqual(2);
  expect(adapter.removed.length).toBeGreaterThanOrEqual(1);
  expect(adapter.runInputs.some((input) => input.mounts.some((mount) => mount.target === "/config"))).toBe(true);
  const checks = report.checks.map((check) => check.name).join(" ");
  expect(checks).toMatch(/volume/i);
  expect(checks).toMatch(/settings/i);
  expect(checks).toMatch(/identity/i);
  expect(checks).toMatch(/refresh/i);
  expect(checks).toMatch(/inference/i);
});

test("D05 diagnoses unwritable volume, missing runtime, unprotected management port and image mismatch with Chinese detection, repair and disable guidance", () => {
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
  for (const word of ["安装", "持久化", "更新", "回滚", "65532", "127.0.0.1", "备份", "停用"]) {
    expect(doc).toContain(word);
  }
});

test("D06 restores the previous pinned version and compatible protected volume backup after failed health check", async () => {
  const adapter = new FakeDockerAdapter();
  const report = await rollbackDeployment(
    {
      currentVersion: "0.1.7582",
      previousVersion: "0.1.7581",
      volumeBackupId: "backup-20261225-1",
      healthCheck: async () => true,
    },
    adapter,
  );
  expect(report.ok).toBe(true);
  expect(report.restoredVersion).toBe("0.1.7581");
  expect(report.restoredBackup).toBe(true);
  expect(report.healthCheckPassed).toBe(true);
  expect(adapter.restored.length).toBeGreaterThanOrEqual(1);
  expect(adapter.restored[0][1]).toBe("backup-20261225-1");
  expect(adapter.runInputs.some((input) => input.image.includes("0.1.7581"))).toBe(true);
  expect(adapter.backups.length).toBe(0);
  expect(JSON.stringify(report)).not.toMatch(/access-[A-Z]|refresh-[A-Z]|secret-sentinel/i);

  const failed = await rollbackDeployment(
    {
      currentVersion: "0.1.7582",
      previousVersion: "0.1.7581",
      volumeBackupId: "backup-20261225-1",
      healthCheck: async () => false,
    },
    new FakeDockerAdapter(),
  );
  expect(failed.ok).toBe(false);
  expect(failed.healthCheckPassed).toBe(false);
  expect(failed.error).toBeDefined();
  const doc = readRepoText("docs", "deploy", "docker.md");
  expect(doc).toContain("回滚");
  expect(doc).toContain("备份");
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
