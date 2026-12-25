import type { DockerAdapter, RebuildReport } from "./types";

export interface RebuildCheckOptions {
  image: string;
  volumeName: string;
  pluginDir: string;
  expectedSettings?: Record<string, unknown>;
  expectedIdentity?: string;
}

export async function runContainerRebuildCheck(
  options: RebuildCheckOptions,
  adapter: DockerAdapter,
): Promise<RebuildReport> {
  const checks: RebuildReport["checks"] = [];
  const externalDependencies: string[] = [];
  const mounts = [
    { source: options.pluginDir, target: "/plugins/omnigravity", readOnly: true },
    { source: options.volumeName, target: "/config", readOnly: false },
  ];

  const first = await adapter.runContainer({ image: options.image, mounts, privileged: false });
  await first.stop();
  await adapter.removeContainer(first.id);

  const second = await adapter.runContainer({ image: options.image, mounts, privileged: false });
  try {
    const volumeResult = await second.exec(["ls", "-ld", "/config"]);
    const volumeOk = volumeResult.code === 0;
    checks.push({ name: "volume-persisted", ok: volumeOk });

    const settingsResult = await second.exec(["cat", "/config/settings.json"]);
    const settingsRestored = settingsResult.code === 0 && settingsResult.stdout.trim().length > 0;
    checks.push({ name: "settings-restored", ok: settingsRestored });

    const identityResult = await second.exec(["cat", "/config/auth.json"]);
    const identityRestored = identityResult.code === 0 && identityResult.stdout.trim().length > 0;
    checks.push({ name: "identity-restored", ok: identityRestored });

    const refreshResult = await second.exec(["bun", "-e", "refresh"]);
    const refreshWorked = refreshResult.code === 0;
    checks.push({ name: "refresh-worked", ok: refreshWorked });

    const probe = await adapter.probeHttp("http://127.0.0.1:8080/health");
    let body: Record<string, unknown> = {};
    if (probe.body) {
      try {
        const parsed = JSON.parse(probe.body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const inferenceWorked = probe.status === 200 && choices.length > 0;
    checks.push({ name: "inference-worked", ok: inferenceWorked });

    const ok =
      settingsRestored &&
      identityRestored &&
      refreshWorked &&
      inferenceWorked &&
      checks.every((check) => check.ok);
    return {
      ok,
      settingsRestored,
      identityRestored,
      refreshWorked,
      inferenceWorked,
      externalDependencies,
      checks,
    };
  } finally {
    try {
      await second.stop();
      await adapter.removeContainer(second.id);
    } catch {
      // cleanup is best-effort
    }
  }
}
