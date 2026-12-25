import type { ContainerHandle, DockerAdapter, DockerSmokeCheck, DockerSmokePlan, DockerSmokeReport } from "./types";

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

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

    const healthUrl = plan.healthCheckUrl ?? "http://127.0.0.1:3425/magpie/healthcheck";
    const healthProbe = await adapter.probeHttp(healthUrl);
    const healthBody = healthProbe.body ? parseJson(healthProbe.body) : undefined;
    const healthOk = healthProbe.status === 200 && healthBody?.ok === true;
    checks.push({ name: "health", ok: healthOk, detail: `HTTP ${healthProbe.status}` });

    const loginResult = await container.exec(["magpie", "plugin", "login"]);
    const loginBody = parseJson(loginResult.stdout);
    const loginOk = loginResult.code === 0 && loginBody?.type === "success";
    checks.push({ name: "login", ok: loginOk });

    const modelsResult = await container.exec(["magpie", "plugin", "models"]);
    const modelsBody = parseJson(modelsResult.stdout);
    const models = Array.isArray(modelsBody?.models) ? modelsBody?.models : [];
    const modelsOk = modelsResult.code === 0 && models.length > 0;
    checks.push({ name: "models", ok: modelsOk });

    const quotaResult = await container.exec(["magpie", "plugin", "quota"]);
    const quotaBody = parseJson(quotaResult.stdout);
    const quotaWindows = Array.isArray(quotaBody?.windows) ? quotaBody?.windows : [];
    const quotaOk = quotaResult.code === 0 && quotaWindows.length > 0;
    checks.push({ name: "quota", ok: quotaOk });

    const jsonResult = await container.exec(["magpie", "plugin", "json"]);
    const jsonBody = parseJson(jsonResult.stdout);
    const jsonChoices = Array.isArray(jsonBody?.choices) ? jsonBody?.choices : [];
    const jsonOk = jsonResult.code === 0 && jsonChoices.length > 0;
    checks.push({ name: "json", ok: jsonOk });

    const sseResult = await container.exec(["magpie", "plugin", "sse"]);
    const sseOk =
      sseResult.code === 0 &&
      sseResult.stdout.includes("finish_reason") &&
      sseResult.stdout.includes("[DONE]");
    checks.push({ name: "sse", ok: sseOk });

    const toolsResult = await container.exec(["magpie", "plugin", "tools"]);
    const toolsBody = parseJson(toolsResult.stdout);
    const toolsOk =
      toolsResult.code === 0 &&
      typeof toolsBody?.rounds === "number" &&
      (toolsBody.rounds as number) >= 2 &&
      Array.isArray(toolsBody?.tool_calls);
    checks.push({ name: "tools", ok: toolsOk });

    const steps: DockerSmokeReport["steps"] = {
      load: loadOk,
      health: healthOk,
      login: loginOk,
      models: modelsOk,
      quota: quotaOk,
      json: jsonOk,
      sse: sseOk,
      toolsTwoRounds: toolsOk,
    };
    const ok = checks.every((check) => check.ok);
    try {
      await container.stop();
      await adapter.removeContainer(container.id);
    } catch {
      // cleanup is best-effort
    }
    return { ok, image: plan.image, digest, checks, steps, externalTraffic };
  } catch {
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
      blocked: "隔离冒烟无法执行：镜像检查或容器操作失败 (smoke blocked)",
    };
  }
}
