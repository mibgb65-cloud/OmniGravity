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
  const stopAndRemove = async (): Promise<void> => {
    if (!handle) return;
    try {
      await handle.stop();
      await adapter?.removeContainer(handle.id);
    } catch {
      // cleanup is best-effort
    }
  };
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
    if (typeof adapter.chownVolume !== "function") {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "缺少卷属主调整能力，无法确认 UID 65532 可写 rollback chown unavailable",
      };
    }
    await adapter.restoreVolume(targetVolume, input.volumeBackupId);
    restoredBackup = true;
    steps.push(`已将受保护卷备份恢复到全新隔离卷 ${targetVolume}`);
    await adapter.chownVolume(targetVolume, 65532);
    steps.push("已将隔离卷属主调整为 UID 65532");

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
    const fail = async (error: string): Promise<RollbackReport> => {
      await stopAndRemove();
      return {
        ok: false,
        restoredVersion: input.previousVersion,
        restoredBackup,
        healthCheckPassed: false,
        steps,
        error,
      };
    };
    const baseUrl = handle.baseUrl;
    if (!baseUrl) return await fail("回滚容器缺少专属端点 rollback endpoint unavailable");

    const writableResult = await handle.exec(["test", "-w", "/config/magpie"]);
    if (writableResult.code !== 0) return await fail("回滚卷不可写 rollback volume not writable");
    const logs = await handle.logs();
    if (!/OmniGravity loaded/i.test(logs)) return await fail("回滚容器插件加载失败 rollback load failed");

    let evidence;
    if (typeof adapter.containerEvidence === "function") {
      try {
        evidence = await adapter.containerEvidence(handle.id);
      } catch {
        evidence = undefined;
      }
    }
    const evidenceOk =
      Boolean(evidence) &&
      evidence?.isolated === true &&
      evidence?.simulatedUpstream === true &&
      (evidence?.externalTraffic?.length ?? 1) === 0;
    if (!evidenceOk) return await fail("回滚隔离证据不足 rollback isolation evidence missing");

    const healthProbe = await adapter.probeHttp(`${baseUrl}/`);
    const healthBody = parseJson(healthProbe.body);
    const magpieHealth = healthBody?.magpie as Record<string, unknown> | undefined;
    if (healthProbe.status !== 200 || magpieHealth?.ok !== true) {
      return await fail("回滚健康探测失败 rollback health probe failed");
    }
    const modelsProbe = await adapter.probeHttp(`${baseUrl}/v1/models`);
    const modelsBody = parseJson(modelsProbe.body);
    const modelData = Array.isArray(modelsBody?.data) ? modelsBody?.data : [];
    if (modelsProbe.status !== 200 || modelData.length === 0) {
      return await fail("回滚模型探测失败 rollback models probe failed");
    }
    const inferenceProbe = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "omnigravity/gemini-helium-high",
        messages: [{ role: "user", content: "rollback check" }],
        stream: false,
      }),
    });
    const inferenceBody = parseJson(inferenceProbe.body);
    const choices = Array.isArray(inferenceBody?.choices) ? inferenceBody.choices : [];
    if (inferenceProbe.status !== 200 || choices.length === 0) {
      return await fail("回滚推理探测失败 rollback inference probe failed");
    }

    const healthy = await input.healthCheck();
    steps.push(healthy ? "回滚后健康检查通过" : "回滚后健康检查失败");
    if (!healthy) return await fail("回滚后健康检查失败 rollback health check failed");
    return {
      ok: true,
      restoredVersion: input.previousVersion,
      restoredBackup,
      healthCheckPassed: true,
      steps,
    };
  } catch {
    await stopAndRemove();
    return {
      ok: false,
      restoredBackup,
      healthCheckPassed: false,
      steps,
      error: "回滚失败 rollback failed",
    };
  }
}
