import type { EnvironmentProbeInput, EnvironmentReport } from "./types";

const FIXED_IMAGE = "ghcr.io/yetone/magpie:0.1.7582";

export async function probeDeploymentEnvironment(input: EnvironmentProbeInput = {}): Promise<EnvironmentReport> {
  const commandExists = input.commandExists ?? (() => false);
  const dockerCli = Boolean(commandExists("docker"));
  let dockerEngine = false;
  let bun: string | null = null;
  let imagePresent = false;
  let isolatedNetwork = false;
  try {
    dockerEngine = input.dockerInfo ? await input.dockerInfo() : false;
  } catch {
    dockerEngine = false;
  }
  try {
    bun = input.bunVersion ? await input.bunVersion() : null;
  } catch {
    bun = null;
  }
  try {
    imagePresent = input.imagePresent ? await input.imagePresent(FIXED_IMAGE) : false;
  } catch {
    imagePresent = false;
  }
  try {
    isolatedNetwork = input.isolatedNetwork ? await input.isolatedNetwork() : false;
  } catch {
    isolatedNetwork = false;
  }

  const blockedCases: string[] = [];
  const notes: string[] = [];
  if (!dockerCli) notes.push("未检测到 Docker CLI，无法调用容器引擎。");
  if (!dockerEngine) notes.push("Docker 引擎不可用，D03/D04/D06 隔离容器冒烟阻塞，未执行真实宿主冒烟。");
  if (!bun) notes.push("未检测到 Bun 运行时，容器内插件运行检查阻塞。");
  if (!imagePresent) notes.push("固定版本镜像不在本地，无法启动隔离容器。");
  if (!isolatedNetwork) notes.push("隔离网络不可用，禁止改用真实网络或真实账号。");
  if (!dockerCli || !dockerEngine || !bun || !imagePresent || !isolatedNetwork) {
    blockedCases.push("D03", "D04", "D06");
  }
  if (notes.length === 0) {
    notes.push("环境前提满足；单元测试、模拟宿主、真实宿主隔离冒烟与真实上游联调仍分开报告。");
  }
  return {
    dockerCli,
    dockerEngine,
    bun,
    imagePresent,
    isolatedNetwork,
    blockedCases,
    reports: {
      unit: "separate",
      simulatedHost: "separate",
      realHostSmoke: "separate",
      realUpstream: "separate",
    },
    notes,
  };
}
