import type { ContainerHandle, DockerAdapter, DockerSmokeCheck, DockerSmokePlan, DockerSmokeReport } from "./types";

export async function runDockerSmoke(plan: DockerSmokePlan, adapter: DockerAdapter): Promise<DockerSmokeReport> {
  const checks: DockerSmokeCheck[] = [];
  const externalTraffic: string[] = [];
  let digest = "";
  let container: ContainerHandle | undefined;
  try {
    const info = await adapter.inspectImage(plan.image);
    digest = info.digest;
    checks.push({ name: "image-digest", ok: Boolean(info.digest), detail: info.digest });

    container = await adapter.runContainer({
      image: plan.image,
      mounts: [
        { source: plan.pluginMount.source, target: plan.pluginMount.target, readOnly: true },
        { source: plan.configVolume.name, target: plan.configVolume.target, readOnly: false },
      ],
      privileged: false,
    });

    const uidResult = await container.exec(["id", "-u"]);
    const uidOk =
      uidResult.code === 0 &&
      (uidResult.stdout.includes(String(plan.runAsUid)) || uidResult.stdout.trim() === String(plan.runAsUid));
    checks.push({ name: "uid-65532", ok: uidOk, detail: uidResult.stdout.trim() });

    const bunResult = await container.exec(["bun", "--version"]);
    const bunOk = bunResult.code === 0 && bunResult.stdout.trim().length > 0;
    checks.push({ name: "bun-available", ok: bunOk, detail: bunResult.stdout.trim() });

    const logs = await container.logs();
    const loadOk = /OmniGravity loaded/i.test(logs);
    checks.push({ name: "plugin-load", ok: loadOk });

    const healthUrl = plan.healthCheckUrl ?? "http://127.0.0.1:8080/health";
    const probe = await adapter.probeHttp(healthUrl);
    const healthOk = probe.status === 200;
    checks.push({ name: "health", ok: healthOk, detail: `HTTP ${probe.status}` });

    let body: Record<string, unknown> = {};
    if (probe.body) {
      try {
        const parsed = JSON.parse(probe.body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const models = Array.isArray(body.models) ? body.models : [];
    const quota =
      body.quota && typeof body.quota === "object" ? (body.quota as Record<string, unknown>) : undefined;
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const steps: DockerSmokeReport["steps"] = {
      load: loadOk || body.plugin === "omnigravity",
      health: healthOk && body.ok === true,
      login: Boolean(body.plugin === "omnigravity" && (quota || models.length > 0)),
      models: models.length > 0,
      quota: Boolean(quota && Array.isArray(quota.windows) && quota.windows.length > 0),
      json: choices.length > 0,
      sse: body.sse === true,
      toolsTwoRounds: body.tools === true,
    };
    for (const [key, value] of Object.entries(steps)) {
      checks.push({ name: `step-${key}`, ok: Boolean(value) });
    }
    const ok = checks.every((check) => check.ok);
    try {
      await container.stop();
      await adapter.removeContainer(container.id);
    } catch {
      // cleanup is best-effort
    }
    return { ok, image: plan.image, digest, checks, steps, externalTraffic };
  } catch (error) {
    if (container) {
      try {
        await container.stop();
        await adapter.removeContainer(container.id);
      } catch {
        // cleanup is best-effort
      }
    }
    return {
      ok: false,
      image: plan.image,
      digest,
      checks,
      steps: {},
      externalTraffic,
      blocked: error instanceof Error ? error.message : String(error),
    };
  }
}
