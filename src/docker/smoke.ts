import type {
  ContainerEvidence,
  ContainerHandle,
  DockerAdapter,
  DockerSmokeCheck,
  DockerSmokePlan,
  DockerSmokeReport,
} from "./types";
import { MAGPIE_BUN_PATH } from "./plan";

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

async function collectEvidence(
  adapter: DockerAdapter,
  containerId: string,
): Promise<{ evidence?: ContainerEvidence; checks: DockerSmokeCheck[] }> {
  const checks: DockerSmokeCheck[] = [];
  if (typeof adapter.containerEvidence !== "function") {
    checks.push({ name: "isolation-evidence", ok: false, detail: "adapter cannot report isolation evidence" });
    checks.push({ name: "isolation-simulated-upstream", ok: false });
    checks.push({ name: "isolation-external-traffic", ok: false });
    return { checks };
  }
  let evidence: ContainerEvidence | undefined;
  try {
    evidence = await adapter.containerEvidence(containerId);
  } catch {
    evidence = undefined;
  }
  const present = Boolean(evidence);
  checks.push({ name: "isolation-evidence", ok: present, detail: present ? "reported" : "missing" });
  checks.push({ name: "isolation-simulated-upstream", ok: evidence?.simulatedUpstream === true });
  checks.push({
    name: "isolation-external-traffic",
    ok: present && evidence?.isolated === true && (evidence?.externalTraffic?.length ?? 1) === 0,
  });
  return { evidence, checks };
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
  const finish = async (ok: boolean, steps: DockerSmokeReport["steps"], blocked?: string): Promise<DockerSmokeReport> => {
    if (container) {
      try {
        await container.stop();
        await adapter.removeContainer(container.id);
      } catch {
        // cleanup is best-effort
      }
    }
    return { ok, image: plan.image, digest, checks, steps, externalTraffic, ...(blocked ? { blocked } : {}) };
  };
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
    const baseUrl = container.baseUrl;
    if (!baseUrl) {
      checks.push({ name: "container-endpoint", ok: false });
      return await finish(false, {}, "隔离冒烟无法确认容器专属端点 (smoke blocked)");
    }

    const logs = await container.logs();
    const loadOk = /OmniGravity loaded/i.test(logs);
    checks.push({ name: "plugin-load", ok: loadOk });
    if (!loadOk) return await finish(false, {}, "插件加载失败 smoke blocked");

    const uidResult = await container.exec(["id", "-u"]);
    const uidOk = uidResult.code === 0 && uidResult.stdout.trim() === String(plan.runAsUid);
    checks.push({ name: "uid-65532", ok: uidOk, detail: uidResult.stdout.trim() });
    if (!uidOk) return await finish(false, {}, "运行 UID 不符合要求 smoke blocked");

    const bunResult = await container.exec([MAGPIE_BUN_PATH, "--version"]);
    const bunOk = bunResult.code === 0 && bunResult.stdout.trim().length > 0;
    checks.push({ name: "bun-available", ok: bunOk, detail: bunResult.stdout.trim() });
    if (!bunOk) return await finish(false, {}, "Bun 运行时不可用 smoke blocked");

    const writableResult = await container.exec(["test", "-w", "/config/magpie"]);
    const writableOk = writableResult.code === 0;
    checks.push({ name: "volume-writable", ok: writableOk });
    if (!writableOk) return await finish(false, {}, "持久卷不可写 smoke blocked");

    const evidenceResult = await collectEvidence(adapter, container.id);
    checks.push(...evidenceResult.checks);
    if (evidenceResult.evidence?.externalTraffic) externalTraffic.push(...evidenceResult.evidence.externalTraffic);
    const evidenceOk = evidenceResult.checks.every((check) => check.ok);
    if (!evidenceOk) return await finish(false, {}, "隔离或模拟上游证据不足 smoke blocked");

    const addResult = await container.exec(["/magpie", "plugin", "add", "/plugins/omnigravity"]);
    const addOk = addResult.code === 0;
    checks.push({ name: "plugin-add", ok: addOk });
    if (!addOk) return await finish(false, {}, "插件注册失败 smoke blocked");

    const loginResult = await container.exec(["/magpie", "plugin", "login", "omnigravity"]);
    const loginOk = loginResult.code === 0;
    checks.push({ name: "login", ok: loginOk });
    if (!loginOk) return await finish(false, {}, "登录失败 smoke blocked");

    const healthProbe = await adapter.probeHttp(`${baseUrl}/`);
    const healthBody = healthProbe.body ? parseJson(healthProbe.body) : undefined;
    const magpieHealth = healthBody?.magpie as Record<string, unknown> | undefined;
    const healthOk = healthProbe.status === 200 && magpieHealth?.ok === true;
    checks.push({ name: "health", ok: healthOk, detail: `HTTP ${healthProbe.status}` });
    if (!healthOk) return await finish(false, {}, "健康检查失败 smoke blocked");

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

    const jsonProbe = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({ stream: false }),
    });
    const jsonBody = jsonProbe.body ? parseJson(jsonProbe.body) : undefined;
    const jsonChoices = Array.isArray(jsonBody?.choices) ? jsonBody?.choices : [];
    const jsonOk = jsonProbe.status === 200 && jsonChoices.length > 0;
    checks.push({ name: "json", ok: jsonOk });

    const sseProbe = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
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
    const toolRound1 = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatBody({ tools, messages: [{ role: "user", content: "weather?" }] }),
    });
    const toolBody1 = toolRound1.body ? parseJson(toolRound1.body) : undefined;
    const choices1 = Array.isArray(toolBody1?.choices) ? (toolBody1?.choices as Array<Record<string, unknown>>) : [];
    const message1 = choices1[0]?.message as Record<string, unknown> | undefined;
    const calls1 = Array.isArray(message1?.tool_calls) ? (message1?.tool_calls as Array<Record<string, unknown>>) : [];
    const firstCall = calls1[0];
    const firstFn = firstCall && typeof firstCall.function === "object" ? (firstCall.function as Record<string, unknown>) : undefined;
    const round1Ok =
      toolRound1.status === 200 &&
      choices1[0]?.finish_reason === "tool_calls" &&
      Boolean(firstCall) &&
      typeof firstCall?.id === "string" &&
      typeof firstFn?.name === "string" &&
      typeof firstFn?.arguments === "string";
    let round2Ok = false;
    if (round1Ok && firstCall && firstFn) {
      const callId = firstCall.id as string;
      const callName = firstFn.name as string;
      const callArgs = firstFn.arguments as string;
      const toolRound2 = await adapter.probeHttp(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: chatBody({
          tools,
          messages: [
            { role: "user", content: "weather?" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: callId, type: "function", function: { name: callName, arguments: callArgs } }],
            },
            { role: "tool", tool_call_id: callId, content: '{"temp":20}' },
          ],
        }),
      });
      const toolBody2 = toolRound2.body ? parseJson(toolRound2.body) : undefined;
      const choices2 = Array.isArray(toolBody2?.choices) ? (toolBody2?.choices as Array<Record<string, unknown>>) : [];
      round2Ok = toolRound2.status === 200 && choices2[0]?.finish_reason === "stop";
    }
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
    return await finish(ok, steps);
  } catch {
    return await finish(false, {}, "隔离冒烟无法执行：镜像检查或容器操作失败 (smoke blocked)");
  }
}
