import type { ContainerEvidence, DockerAdapter, RebuildReport } from "./types";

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

function omnigravityEntries(authJson: unknown): Array<{ key: string; value: Record<string, unknown> }> {
  if (!authJson || typeof authJson !== "object" || Array.isArray(authJson)) return [];
  const record = authJson as Record<string, unknown>;
  const out: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === "omnigravity" || key.startsWith("omnigravity#")) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        out.push({ key, value: value as Record<string, unknown> });
      }
    }
  }
  if (record.omnigravity && typeof record.omnigravity === "object" && !Array.isArray(record.omnigravity)) {
    for (const [key, value] of Object.entries(record.omnigravity as Record<string, unknown>)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        out.push({ key, value: value as Record<string, unknown> });
      }
    }
  }
  return out;
}

function identityMatches(authJson: unknown, expected: string): boolean {
  return omnigravityEntries(authJson).some((entry) => entry.value.subject === expected);
}

function credentialRefFor(authJson: unknown, expected: string): string | undefined {
  for (const entry of omnigravityEntries(authJson)) {
    if (entry.value.subject === expected && typeof entry.value.credentialRef === "string") {
      return entry.value.credentialRef;
    }
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface VaultToken {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

function vaultTokenFor(vaultJson: unknown, ref: string | undefined): VaultToken | undefined {
  if (!ref || !vaultJson || typeof vaultJson !== "object" || Array.isArray(vaultJson)) return undefined;
  const value = (vaultJson as Record<string, unknown>)[ref];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as VaultToken;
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

  const first = await adapter.runContainer({ image: options.image, mounts, privileged: false, user: "65532:65532" });
  await first.stop();
  await adapter.removeContainer(first.id);

  const second = await adapter.runContainer({ image: options.image, mounts, privileged: false, user: "65532:65532" });
  try {
    const baseUrl = second.baseUrl;
    let evidence: ContainerEvidence | undefined;
    if (typeof adapter.containerEvidence === "function") {
      try {
        evidence = await adapter.containerEvidence(second.id);
      } catch {
        evidence = undefined;
      }
    }
    if (evidence) externalDependencies = [...evidence.externalDependencies];
    const evidenceOk =
      Boolean(evidence) &&
      evidence?.isolated === true &&
      evidence?.simulatedUpstream === true &&
      (evidence?.externalTraffic?.length ?? 1) === 0;
    checks.push({ name: "isolation-evidence", ok: evidenceOk });
    if (!evidenceOk || !baseUrl) {
      return {
        ok: false,
        settingsRestored: false,
        identityRestored: false,
        refreshWorked: false,
        inferenceWorked: false,
        externalDependencies,
        checks,
      };
    }

    const volumeResult = await second.exec(["ls", "-ld", "/config"]);
    const writableResult = await second.exec(["test", "-w", "/config/magpie"]);
    const volumeOk = volumeResult.code === 0 && writableResult.code === 0;
    checks.push({ name: "volume-persisted", ok: volumeOk });

    const settingsResult = await second.exec(["cat", "/config/magpie/settings.json"]);
    const settingsJson = settingsResult.code === 0 ? parseJson(settingsResult.stdout) : undefined;
    const settingsRestored =
      settingsResult.code === 0 &&
      settingsJson !== undefined &&
      (options.expectedSettings === undefined || deepEqual(settingsJson, options.expectedSettings));
    checks.push({ name: "settings-restored", ok: settingsRestored });

    const identityResult = await second.exec(["cat", "/config/magpie/plugin-auth.json"]);
    const identityJson = identityResult.code === 0 ? parseJson(identityResult.stdout) : undefined;
    const identityRestored =
      identityResult.code === 0 &&
      identityJson !== undefined &&
      (options.expectedIdentity === undefined || identityMatches(identityJson, options.expectedIdentity));
    checks.push({ name: "identity-restored", ok: identityRestored });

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

    const ref = options.expectedIdentity
      ? credentialRefFor(identityJson, options.expectedIdentity)
      : omnigravityEntries(identityJson)[0]?.value.credentialRef;
    const credentialRef = typeof ref === "string" ? ref : undefined;
    const vaultBeforeResult = await second.exec(["cat", "/config/magpie/oauth-vault.json"]);
    const vaultBefore = vaultBeforeResult.code === 0 ? parseJson(vaultBeforeResult.stdout) : undefined;
    const oldToken = vaultTokenFor(vaultBefore, credentialRef);

    const inferenceProbe = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "omnigravity/gemini-helium-high",
        messages: [{ role: "user", content: "rebuild check" }],
        stream: false,
      }),
    });
    let inferenceBody: Record<string, unknown> | undefined;
    if (inferenceProbe.body) {
      const parsed = parseJson(inferenceProbe.body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        inferenceBody = parsed as Record<string, unknown>;
      }
    }
    const choices = Array.isArray(inferenceBody?.choices) ? inferenceBody?.choices : [];
    const inferenceWorked = inferenceProbe.status === 200 && choices.length > 0;
    checks.push({ name: "inference-worked", ok: inferenceWorked });

    const vaultAfterResult = await second.exec(["cat", "/config/magpie/oauth-vault.json"]);
    const vaultAfter = vaultAfterResult.code === 0 ? parseJson(vaultAfterResult.stdout) : undefined;
    const newToken = vaultTokenFor(vaultAfter, credentialRef);
    const refreshWorked = Boolean(
      oldToken &&
        newToken &&
        typeof oldToken.accessToken === "string" &&
        typeof newToken.accessToken === "string" &&
        newToken.accessToken !== oldToken.accessToken &&
        typeof oldToken.refreshToken === "string" &&
        typeof newToken.refreshToken === "string" &&
        newToken.refreshToken !== oldToken.refreshToken,
    );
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
  } finally {
    try {
      await second.stop();
      await adapter.removeContainer(second.id);
    } catch {
      // cleanup is best-effort
    }
  }
}
