import { isolatedRun, isolationOK } from "./isolation";
import type { DockerAdapter, RebuildReport } from "./types";

export interface RebuildCheckOptions {
  image: string;
  volumeName: string;
  pluginDir: string;
  expectedSettings?: Record<string, unknown>;
  expectedIdentity?: string;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && deepEqual(leftRecord[key], rightRecord[key]));
}

export async function runContainerRebuildCheck(
  options: RebuildCheckOptions,
  adapter: DockerAdapter,
): Promise<RebuildReport> {
  const checks: RebuildReport["checks"] = [];
  let externalDependencies: string[] = [];
  const mounts = [
    { source: options.pluginDir, target: "/plugins/omnigravity", readOnly: true },
    { source: options.volumeName, target: "/config", readOnly: false },
  ];

  const failed = (): RebuildReport => ({ ok: false, settingsRestored: false, identityRestored: false,
    refreshWorked: false, inferenceWorked: false, externalDependencies, checks });
  if (!adapter.mockObservation || !adapter.containerEvidence) return failed();
  const start = async () => {
    const isolation = isolatedRun();
    const container = await adapter.runContainer({ ...isolation, image: options.image, mounts, privileged: false, user: "65532:65532" });
    const verify = async () => {
      const evidence = await adapter.containerEvidence!(container.id);
      const ok = isolationOK(container, evidence, isolation.network, options.volumeName);
      checks.push({ name: "isolation-evidence", ok });
      if (ok) externalDependencies = [...evidence!.externalDependencies];
      return ok;
    };
    return { container, verify };
  };
  const first = await start();
  let initial;
  try {
    if (!await first.verify()) return failed();
    initial = await adapter.mockObservation(first.container.id);
    if (initial.containerId !== first.container.id || !await first.verify()) return failed();
  } finally {
    await first.container.stop();
    await adapter.removeContainer(first.container.id);
  }
  const { container: second, verify } = await start();
  try {
    if (second.id === first.container.id || !await verify()) return failed();
    const baseUrl = second.baseUrl;
    const volumeResult = await second.exec(["ls", "-ld", "/config"]);
    const writableResult = await second.exec(["test", "-w", "/config/magpie"]);
    const volumeOk = volumeResult.code === 0 && writableResult.code === 0;
    checks.push({ name: "volume-persisted", ok: volumeOk });

    const before = await adapter.mockObservation(second.id);
    const settingsRestored = before.settings !== undefined && deepEqual(initial.settings, before.settings) &&
      (options.expectedSettings === undefined || deepEqual(before.settings, options.expectedSettings));
    const identityRestored = before.containerId === second.id && Boolean(before.subject) && initial.subject === before.subject &&
      (options.expectedIdentity === undefined || before.subject === options.expectedIdentity) && before.generation === initial.generation;
    checks.push({ name: "settings-restored", ok: settingsRestored }, { name: "identity-restored", ok: identityRestored });

    if (!volumeOk || !settingsRestored || !identityRestored) {
      return {
        ok: false,
        settingsRestored,
        identityRestored,
        refreshWorked: false,
        inferenceWorked: false,
        externalDependencies,
        checks,
      };
    }

    const inferenceProbe = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "omnigravity/gemini-helium-high",
        messages: [{ role: "user", content: "rebuild check" }],
        stream: false,
      }),
    });
    const inferenceBody = JSON.parse(inferenceProbe.body ?? "{}");
    const inferenceWorked = inferenceProbe.status === 200 && Array.isArray(inferenceBody?.choices) && inferenceBody.choices.length > 0;
    checks.push({ name: "inference-worked", ok: inferenceWorked });
    const after = await adapter.mockObservation(second.id);
    const refreshWorked = after.containerId === second.id && after.subject === before.subject &&
      Number.isSafeInteger(after.generation) && after.generation > before.generation &&
      after.refreshes === before.refreshes + 1 && after.usedGeneration === after.generation;
    await verify();
    checks.push({ name: "refresh-worked", ok: refreshWorked });

    const ok =
      volumeOk && settingsRestored && identityRestored && refreshWorked && inferenceWorked && checks.every((check) => check.ok);
    return {
      ok,
      settingsRestored,
      identityRestored,
      refreshWorked,
      inferenceWorked,
      externalDependencies,
      checks,
    };
  } catch {
    return failed();
  } finally {
    try {
      await second.stop();
      await adapter.removeContainer(second.id);
    } catch {
      // cleanup is best-effort
    }
  }
}
