import type { ContainerHandle, DockerAdapter, RollbackInput, RollbackReport } from "./types";

let rollbackCounter = 0;

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function rollbackDeployment(
  input: RollbackInput,
  adapter?: DockerAdapter,
): Promise<RollbackReport> {
  const steps: string[] = [];
  let restoredBackup = false;
  let handle: ContainerHandle | undefined;
  try {
    if (!adapter) {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "缺少 Docker 适配器，无法回滚 rollback adapter missing",
      };
    }
    const extended = input as RollbackInput & { volumeName?: string; pluginDir?: string };
    const originalVolume = extended.volumeName ?? "omnigravity-config";
    const pluginDir = extended.pluginDir ?? "./plugin";
    rollbackCounter += 1;
    const targetVolume = `${originalVolume}-rollback-${input.previousVersion}-${Date.now()}-${rollbackCounter}`;
    if (targetVolume === originalVolume) {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "回滚目标卷必须与原始卷隔离 rollback target volume must be isolated",
      };
    }
    if (!input.volumeBackupId) {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "缺少卷备份标识，无法安全回滚 rollback backup id missing",
      };
    }
    if (typeof adapter.restoreVolume !== "function") {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "缺少卷恢复能力，无法回滚 rollback volume restore unavailable",
      };
    }
    await adapter.restoreVolume(targetVolume, input.volumeBackupId);
    restoredBackup = true;
    steps.push(`已将受保护卷备份恢复到全新隔离卷 ${targetVolume}`);
    if (typeof adapter.chownVolume === "function") {
      await adapter.chownVolume(targetVolume, 65532);
      steps.push("已将隔离卷属主调整为 UID 65532");
    }
    const image = `ghcr.io/yetone/magpie:${input.previousVersion}`;
    handle = await adapter.runContainer({
      image,
      mounts: [
        { source: targetVolume, target: "/config", readOnly: false },
        { source: pluginDir, target: "/plugins/omnigravity", readOnly: true },
      ],
      privileged: false,
      user: "65532:65532",
    });
    steps.push(`已按固定版本 ${input.previousVersion} 启动回滚容器`);

    let verified = true;
    const logs = await handle.logs();
    if (!/OmniGravity loaded/i.test(logs)) verified = false;
    const healthProbe = await adapter.probeHttp("http://127.0.0.1:3425/");
    const healthBody = parseJson(healthProbe.body);
    const magpieHealth = healthBody?.magpie as Record<string, unknown> | undefined;
    if (healthProbe.status !== 200 || magpieHealth?.ok !== true) verified = false;
    const modelsProbe = await adapter.probeHttp("http://127.0.0.1:3425/v1/models");
    const modelsBody = parseJson(modelsProbe.body);
    const modelData = Array.isArray(modelsBody?.data) ? modelsBody?.data : [];
    if (modelsProbe.status !== 200 || modelData.length === 0) verified = false;
    const inferenceProbe = await adapter.probeHttp("http://127.0.0.1:3425/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "omnigravity/gemini-helium-high",
        messages: [{ role: "user", content: "rollback check" }],
        stream: false,
      }),
    });
    const inferenceBody = parseJson(inferenceProbe.body);
    const choices = Array.isArray(inferenceBody?.choices) ? inferenceBody?.choices : [];
    if (inferenceProbe.status !== 200 || choices.length === 0) verified = false;
    const healthy = await input.healthCheck();
    steps.push(healthy ? "回滚后健康检查通过" : "回滚后健康检查失败");
    if (!verified || !healthy) {
      try {
        await handle.stop();
        await adapter.removeContainer(handle.id);
      } catch {
        // cleanup is best-effort
      }
      return {
        ok: false,
        restoredVersion: input.previousVersion,
        restoredBackup,
        healthCheckPassed: healthy,
        steps,
        error: !healthy
          ? "回滚后健康检查失败 rollback health check failed"
          : "回滚实例复测失败 rollback verification failed",
      };
    }
    return {
      ok: true,
      restoredVersion: input.previousVersion,
      restoredBackup,
      healthCheckPassed: true,
      steps,
    };
  } catch {
    if (handle) {
      try {
        await handle.stop();
        await adapter?.removeContainer(handle.id);
      } catch {
        // cleanup is best-effort
      }
    }
    return {
      ok: false,
      restoredBackup,
      healthCheckPassed: false,
      steps,
      error: "回滚失败 rollback failed",
    };
  }
}
