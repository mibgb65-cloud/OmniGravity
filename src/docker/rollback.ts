import type { ContainerHandle, DockerAdapter, RollbackInput, RollbackReport } from "./types";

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
    const targetVolume = `${originalVolume}-rollback-${input.previousVersion}`;
    if (input.volumeBackupId) {
      if (typeof adapter.restoreVolume !== "function") {
        return {
          ok: false,
          healthCheckPassed: false,
          steps,
          error: "缺少卷恢复能力，无法回滚 rollback volume restore unavailable",
        };
      }
      if (targetVolume === originalVolume) {
        return {
          ok: false,
          healthCheckPassed: false,
          steps,
          error: "回滚目标卷必须与原始卷隔离 rollback target volume must be isolated",
        };
      }
      await adapter.restoreVolume(targetVolume, input.volumeBackupId);
      restoredBackup = true;
      steps.push(`已将受保护卷备份恢复到全新隔离卷 ${targetVolume}`);
    } else {
      return {
        ok: false,
        healthCheckPassed: false,
        steps,
        error: "缺少卷备份标识，无法安全回滚 rollback backup id missing",
      };
    }
    const image = `ghcr.io/yetone/magpie:${input.previousVersion}`;
    handle = await adapter.runContainer({
      image,
      mounts: [
        { source: targetVolume, target: "/config", readOnly: false },
        { source: pluginDir, target: "/plugins/omnigravity", readOnly: true },
      ],
      privileged: false,
    });
    steps.push(`已按固定版本 ${input.previousVersion} 启动回滚容器`);
    const healthy = await input.healthCheck();
    steps.push(healthy ? "回滚后健康检查通过" : "回滚后健康检查失败");
    if (!healthy) {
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
        healthCheckPassed: false,
        steps,
        error: "回滚后健康检查失败 rollback health check failed",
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
