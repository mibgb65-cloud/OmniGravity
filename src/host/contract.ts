import { failure } from "../errors";
import type { HostCapabilities, HostCompatibility, HostCompatibilityBlocker } from "../types";

function blocker(code: string, capability: string, detail: string): HostCompatibilityBlocker {
  return { code, capability, detail, blocking: true };
}

export function inspectHostCompatibility(capabilities: HostCapabilities): HostCompatibility {
  const blockers: HostCompatibilityBlocker[] = [];
  const checked: string[] = ["providerEnabled", "hooks", "quotaQuery", "routing"];

  if (!capabilities || capabilities.providerEnabled !== true) {
    blockers.push(blocker("provider_disabled", "provider", "宿主已禁用该 Provider，无法注册或调用 OmniGravity"));
  }
  const hooks = capabilities?.hooks ?? {};
  if (hooks.config !== true) {
    blockers.push(blocker("config_hook_missing", "config", "目标宿主缺少 config 钩子，无法注册 Provider 配置"));
  }
  if (hooks.authMethods !== true) {
    blockers.push(blocker("auth_methods_missing", "auth.methods", "目标宿主缺少 OAuth auth.methods 钩子，无法发起登录"));
  }
  if (hooks.authRefresh !== true) {
    blockers.push(blocker("auth_refresh_missing", "auth.refresh", "目标宿主缺少 authRefresh 钩子，无法刷新 OAuth 凭据"));
  }
  if (hooks.authUsage !== true) {
    blockers.push(blocker("auth_usage_missing", "auth.usage", "目标宿主缺少 authUsage 钩子，无法展示分组额度"));
  }
  if (hooks.authLoader !== true) {
    blockers.push(blocker("auth_loader_missing", "auth.loader", "目标宿主缺少 authLoader 钩子，无法提供推理 fetch"));
  }
  if (hooks.providerModels !== true) {
    blockers.push(blocker("provider_models_missing", "provider.models", "目标宿主缺少 providerModels 钩子，无法发布账号级模型目录"));
  }
  if (hooks.loopbackPaste !== true) {
    blockers.push(blocker("loopback_paste_missing", "loopbackPaste", "目标宿主缺少 loopbackPaste 回填能力，无头 Docker 授权无法回传回调地址"));
  }

  if (capabilities?.quotaQuery === "forbidden") {
    blockers.push(blocker("quota_query_forbidden", "quota", "宿主禁止额度查询，无法完成额度展示与耗尽预筛"));
  }

  const routing = capabilities?.routing;
  const routingMissing: string[] = [];
  if (!routing) {
    routingMissing.push("routing");
  } else {
    if (routing.queue !== true) routingMissing.push("queue");
    if (routing.balanced !== true) routingMissing.push("balanced");
    if (routing.preferredTier !== true) routingMissing.push("preferredTier");
    if (routing.fixedAccount !== true) routingMissing.push("fixedAccount");
    if (routing.retryClassification !== true) routingMissing.push("retryClassification");
    if (typeof routing.maxAttempts !== "number" || routing.maxAttempts !== 3) routingMissing.push("maxAttempts=3");
  }
  if (routingMissing.length > 0) {
    blockers.push(
      blocker(
        "routing_unsupported",
        "routing",
        `目标宿主路由能力不足，无法表达必需约束：${routingMissing.join(", ")}`,
      ),
    );
  }

  return { compatible: blockers.length === 0, blockers, checked };
}

export function assertHostCompatible(capabilities: HostCapabilities): void {
  const compatibility = inspectHostCompatibility(capabilities);
  if (!compatibility.compatible) {
    throw failure("host_incompatible", 501, `宿主不兼容 host incompatible: ${compatibility.blockers.map((item) => item.code).join(", ")}`, {
      blockers: compatibility.blockers.map((item) => `${item.code}:${item.capability}`),
    });
  }
}
