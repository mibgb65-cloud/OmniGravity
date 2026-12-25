# OmniGravity

Magpie 原生 Provider 插件，ID `omnigravity`，入口 `src/index.ts`。目标是让 Magpie 的 OpenAI Chat Completions 网关直接使用已获授权的 Code Assist 订阅，不运行 agy、OmniProxy 或额外推理服务。

**当前可运行的是隔离模拟模式，不是 Google 生产接入。** 已用真实 Magpie Bun 宿主和 Linux Docker 网关跑通 0.1.7582、0.1.7616，OAuth、模型、额度和生成端为插件内模拟传输。普通安装不会默认启用；不提供切换到真实服务的开关。独立 OAuth 应用、内部接口访问许可和网关重放约束仍是上线前提。

## 验证

```sh
npm ci
npm run verify
npm run test:host -- /absolute/path/to/magpie
npm run test:docker
```

- `verify`：TypeScript 和 Bun 测试，含模拟宿主、调度算法、模拟 Docker 适配器；不需要已有登录或 Docker。
- `test:host`：读取指定源码树的 `internal/plugin/host.js`，检查 Git blob 后在临时目录用 Bun 运行原文件，走 JSON 行协议；省略路径默认使用系统临时目录下的 `magpie-ref/repo`。不会读取本机 Magpie 配置。
- `test:docker`：真实隔离测试，先按[部署指南](docs/deploy/docker.md)准备三个固定镜像。该脚本新建并清理本次资源，不接受外部卷或服务器地址。Windows 如未配置全局 Bun，npm 会使用项目本地 Bun 1.5.0。

## 维护入口

- [真实宿主契约、限制和架构决策](docs/compatibility.md)
- [Docker 安装、模拟登录、持久化、更新与回滚](docs/deploy/docker.md)
- [接管任务记录](docs/tasks/active/TASK-20261225-002-host-takeover.md)

测试夹具的 `runtime` 和能力清单不是 Magpie API。`src/host/offline.ts` 显式选择隔离传输；`src/routing/scheduler.ts` 是行为契约参考，不在原生入口内执行二次调度。
