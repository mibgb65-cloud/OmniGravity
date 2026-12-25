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
    const volumeName = "omnigravity-config";
    if (input.volumeBackupId) {
      if (typeof adapter.restoreVolume !== "function") {
        return {
          ok: false,
          healthCheckPassed: false,
          steps,
          error: "缺少卷恢复能力，无法回滚 rollback volume restore unavailable",
        };
      }
      await adapter.restoreVolume(volumeName, input.volumeBackupId);
      restoredBackup = true;
      steps.push(`已恢复受保护卷备份 ${input.volumeBackupId}`);
    }
    const image = `ghcr.io/yetone/magpie:${input.previousVersion}`;
    handle = await adapter.runContainer({
      image,
      mounts: [{ source: volumeName, target: "/config", readOnly: false }],
      privileged: false,
    });
    steps.push(`已按固定版本 ${input.previousVersion} 启动回滚容器`);
    const healthy = await input.healthCheck();
    steps.push(healthy ? "回滚后健康检查通过" : "回滚后健康检查失败");
    if (!healthy) {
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
    return {
      ok: false,
      restoredBackup,
      healthCheckPassed: false,
      steps,
      error: "回滚失败 rollback failed",
    };
  } finally {
    if (handle) {
      try {
        await handle.stop();
      } catch {
        // stop is best-effort
      }
    }
  }
}
