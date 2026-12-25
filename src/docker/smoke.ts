import type { ContainerHandle, DockerAdapter, DockerSmokeCheck, DockerSmokePlan, DockerSmokeReport } from "./types";
import { MAGPIE_BUN_PATH, MAGPIE_HEALTH_URL } from "./plan";

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonArray(text: string): unknown[] | undefined {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function chatBody(extra: Record<string, unknown>): string {
  return JSON.stringify({
    model: "omnigravity/gemini-helium-high",
    messages: [{ role: "user", content: "smoke" }],
    ...extra,
  });
}

export async function runDockerSmoke(plan: DockerSmokePlan, adapter: DockerAdapter): Promise<DockerSmokeReport> {
  const checks: DockerSmokeCheck[] = [];
  const externalTraffic: string[] = [];
  let digest = "";
  let container: ContainerHandle | undefined;
  if (!adapter || typeof adapter.inspectImage !== "function") {
    return {
      ok: false,
      image: plan.image,
      digest,
      checks,
      steps: {},
      externalTraffic,
      blocked: "隔离冒烟无法执行：缺少 Docker 适配器 (smoke blocked)",
    };
  }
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
      user: "65532:65532",
    });

    const uidResult = await container.exec(["id", "-u"]);
    const uidOk =
      uidResult.code === 0 &&
      (uidResult.stdout.includes(String(plan.runAsUid)) || uidResult.stdout.trim() === String(plan.runAsUid));
    checks.push({ name: "uid-65532", ok: uidOk, detail: uidResult.stdout.trim() });

    const bunResult = await container.exec([MAGPIE_BUN_PATH, "--version"]);
    const bunOk = bunResult.code === 0 && bunResult.stdout.trim().length > 0;
    checks.push({ name: "bun-available", ok: bunOk, detail: bunResult.stdout.trim() });

    const logs = await container.logs();
    const loadOk = /OmniGravity loaded/i.test(logs);
    checks.push({ name: "plugin-load", ok: loadOk });

    const addResult = await container.exec(["/magpie", "plugin", "add", "/plugins/omnigravity"]);
    checks.push({ name: "plugin-add", ok: addResult.code === 0 });

    const loginResult = await container.exec(["/magpie", "plugin", "login", "omnigravity"]);
    const loginOk = loginResult.code === 0;
    checks.push({ name: "login", ok: loginOk });

    const healthUrl = plan.healthCheckUrl ?? MAGPIE_HEALTH_URL;
    const healthProbe = await adapter.probeHttp(healthUrl);
    const healthBody = healthProbe.body ? parseJson(healthProbe.body) : undefined;
    const magpieHealth = healthBody?.magpie as Record<string, unknown> | undefined;
    const healthOk = healthProbe.status === 200 && magpieHealth?.ok === true;
    checks.push({ name: "health", ok: healthOk, detail: `HTTP ${healthProbe.status}` });

    const modelsResult = await container.exec(["/magpie", "models"]);
    const modelsOk = modelsResult.code === 0 && modelsResult.stdout.includes("omnigravity/");
    checks.push({ name: "models", ok: modelsOk });

    const quotaResult = await container.exec(["/magpie", "quota", "omnigravity", "--json"]);
    const quotaArray = parseJsonArray(quotaResult.stdout);
    const quotaWindows =
      quotaArray && quotaArray[0] && typeof quotaArray[0] === "object"
        ? ((quotaArray[0] as Record<string, unknown>).windows as unknown[] | undefined)
        : undefined;
    const quotaOk = quotaResult.code === 0 && Array.isArray(quotaWindows) && quotaWindows.length > 0;
    checks.push({ name: "quota", ok: quotaOk });

    const jsonProbe = await adapter.probeHttp("http://127.0.0.1:3425/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({ stream: false }),
    });
    const jsonBody = jsonProbe.body ? parseJson(jsonProbe.body) : undefined;
    const jsonChoices = Array.isArray(jsonBody?.choices) ? jsonBody?.choices : [];
    const jsonOk = jsonProbe.status === 200 && jsonChoices.length > 0;
    checks.push({ name: "json", ok: jsonOk });

    const sseProbe = await adapter.probeHttp("http://127.0.0.1:3425/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({ stream: true }),
    });
    const sseOk =
      sseProbe.status === 200 &&
      typeof sseProbe.body === "string" &&
      sseProbe.body.includes("finish_reason") &&
      sseProbe.body.includes("[DONE]");
    checks.push({ name: "sse", ok: sseOk });

    const tools = [
      {
        type: "function",
        function: {
          name: "weather",
          description: "Get weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ];
    const toolRound1 = await adapter.probeHttp("http://127.0.0.1:3425/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({ tools, messages: [{ role: "user", content: "weather?" }] }),
    });
    const toolBody1 = toolRound1.body ? parseJson(toolRound1.body) : undefined;
    const choices1 = Array.isArray(toolBody1?.choices) ? (toolBody1?.choices as Array<Record<string, unknown>>) : [];
    const message1 = choices1[0]?.message as Record<string, unknown> | undefined;
    const round1Ok =
      toolRound1.status === 200 &&
      choices1[0]?.finish_reason === "tool_calls" &&
      Array.isArray(message1?.tool_calls);
    const toolRound2 = await adapter.probeHttp("http://127.0.0.1:3425/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({
        tools,
        messages: [
          { role: "user", content: "weather?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call-1", type: "function", function: { name: "weather", arguments: '{"city":"Beijing"}' } }],
          },
          { role: "tool", tool_call_id: "call-1", content: '{"temp":20}' },
        ],
      }),
    });
    const toolBody2 = toolRound2.body ? parseJson(toolRound2.body) : undefined;
    const choices2 = Array.isArray(toolBody2?.choices) ? (toolBody2?.choices as Array<Record<string, unknown>>) : [];
    const round2Ok = toolRound2.status === 200 && choices2[0]?.finish_reason === "stop";
    const toolsOk = round1Ok && round2Ok;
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
