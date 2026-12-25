import type { DockerSmokePlan } from "./types";

export interface DockerSmokePlanOptions {
  image?: string;
  pluginDir?: string;
  volumeName?: string;
}

export const DEFAULT_MAGPIE_IMAGE = "ghcr.io/yetone/magpie:0.1.7582";
export const MAGPIE_BUN_PATH = "/config/magpie/runtimes/bun/1.5.0/magpie-bun";

export function createDockerSmokePlan(options: DockerSmokePlanOptions = {}): DockerSmokePlan {
  return {
    image: options.image ?? DEFAULT_MAGPIE_IMAGE,
    pluginMount: {
      source: options.pluginDir ?? "./plugin",
      target: "/plugins/omnigravity",
      readOnly: true,
    },
    configVolume: {
      name: options.volumeName ?? `omnigravity-smoke-${crypto.randomUUID()}`,
      target: "/config",
    },
    runAsUid: 65532,
    steps: [
      { id: "start", description: "隔离启动并核验进程、UID、卷和端口", expect: "容器健康" },
      { id: "register", description: "注册只读插件路径", expect: "plugin add 成功" },
      { id: "load", description: "检查实际加载的 Provider", expect: "plugin list --json 列出 provides" },
      { id: "health", description: "检查宿主健康端点", expect: "HTTP 200 且 magpie.ok=true" },
      { id: "login", description: "通过宿主插件登录命令完成模拟授权", expect: "退出码为 0" },
      { id: "models", description: "通过宿主模型命令读取账号级模型", expect: "返回 omnigravity 模型" },
      { id: "quota", description: "通过宿主额度命令读取分组额度", expect: "返回套餐与窗口" },
      { id: "json", description: "通过 Chat Completions 入口发起一次 JSON 推理", expect: "返回 assistant 正文与 stop" },
      { id: "sse", description: "通过 Chat Completions 入口发起一次流式推理", expect: "增量输出并以 [DONE] 结束" },
      { id: "tools", description: "通过 Chat Completions 入口执行两轮工具调用续接", expect: "首轮 tool_calls，次轮 stop" },
    ],
    forbidden: [
      "不调用 agy CLI/TUI 或任何本地代理",
      "不依赖 OmniProxy 或本机中转",
      "不向真实 Google 端点发送流量",
      "不使用 --privileged 或 root 运行",
      "不公开 callback/回环回调端口或管理面板",
    ],
  };
}
