import type { DockerSmokePlan } from "./types";

export interface DockerSmokePlanOptions {
  image?: string;
  pluginDir?: string;
  volumeName?: string;
  healthCheckUrl?: string;
}

export const DEFAULT_MAGPIE_IMAGE = "ghcr.io/yetone/magpie:0.1.7582";

export function createDockerSmokePlan(options: DockerSmokePlanOptions = {}): DockerSmokePlan {
  return {
    image: options.image ?? DEFAULT_MAGPIE_IMAGE,
    pluginMount: {
      source: options.pluginDir ?? "./plugin",
      target: "/plugins/omnigravity",
      readOnly: true,
    },
    configVolume: {
      name: options.volumeName ?? "omnigravity-smoke-config",
      target: "/config",
    },
    runAsUid: 65532,
    healthCheckUrl: options.healthCheckUrl ?? "http://127.0.0.1:3425/magpie/healthcheck",
    steps: [
      { id: "load", description: "以非 root UID 65532 启动固定镜像并只读挂载插件，确认 OmniGravity 加载", expect: "日志出现 OmniGravity loaded" },
      { id: "health", description: "检查容器健康端点", expect: "HTTP 200 且 ok=true" },
      { id: "login", description: "在隔离环境中用模拟上游完成回环授权回填", expect: "模拟身份与受保护凭据保存成功" },
      { id: "models", description: "读取模拟账号级模型目录", expect: "返回该账号的模型列表" },
      { id: "quota", description: "读取模拟分组额度", expect: "返回套餐、分组与窗口" },
      { id: "json", description: "发起一次 JSON 推理请求", expect: "返回 assistant 正文与 stop" },
      { id: "sse", description: "发起一次 SSE 推理请求", expect: "增量输出并以 [DONE] 结束" },
      { id: "tools", description: "执行两轮工具调用续接", expect: "返回 tool_calls 并接受 functionResponse" },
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
