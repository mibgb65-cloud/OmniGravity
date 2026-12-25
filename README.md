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

## 导入 OmniProxy 登录态（真实模式）

除隔离模拟外，可显式启用 `OMNIGRAVITY_MODE=imported`：从本机 OmniProxy 导出 Google 订阅账号的凭据（含 `clientId/clientSecret`、access/refresh token、subject、project、plan、tier），由插件按固定官方端点访问，不新建 OAuth 客户端。**该模式会进行真实 Google 外联，不是默认值；会复用 OmniProxy 所用的官方 Antigravity 桌面客户端配置，需自行确认账号授权与 Google 条款风险。**

```sh
# 1. 在 Windows 当前用户下导出（DPAPI 解密，只打印脱敏摘要）
bun scripts/export-omniproxy.ts                         # 默认最近更新的 1 个账号
bun scripts/export-omniproxy.ts --account <email|id> --out <file>

# 2. 把导出文件复制进以 imported 模式运行的容器并导入
docker cp <export.json> <container>:/tmp/og-import.json
docker exec <container> /magpie accounts import omnigravity /tmp/og-import.json --yes

# 3. 重启容器，让网关加载新账号的模型端点
docker restart <container>
```

导入模式使用与隔离模拟相同的 32 字节密钥文件（`OMNIGRAVITY_KEY_FILE`，兼容 `OMNIGRAVITY_OFFLINE_KEY_FILE`）。导出文件包含令牌与客户端配置，导入后应删除；凭据在 `/config/magpie/plugin-auth.json` 中以 AES-256-GCM 封套保存。导入模式不提供 OAuth 授权码登录，`authorize` 会返回 `authorization_blocked`。

### 仅允许 Antigravity 客户端调用

设置 `OMNIGRAVITY_ALLOWED_CALLERS=antigravity` 后，插件只接受 Magpie 标记为 Antigravity 的请求（Antigravity 桌面端 `antigravity/hub/...`、agy CLI，以及 `agy` 标记），其他客户端或没有调用方标记的请求返回 `403 caller_not_allowed`。该判断来自 Magpie 根据 User-Agent 或网关密钥名对调用方的识别，可被伪造，不能替代网关密钥、模型限制或网络隔离。不设置该变量时不限制调用方。

导入模式按 OmniProxy 的 Antigravity 适配对齐：剥离 Antigravity 客户端的 `service_tier`/`metadata`/`store`，按模型族下发 `thinkingConfig`、工具 schema 字段、`tool_choice` 与 `maxOutputTokens`，工具结果使用 `{"result": ...}`，并在历史消息中修复未应答工具调用、合并相邻同角色回合；工具调用签名优先回显、其次从缓存恢复，缺失时回退为 `skip_thought_signature_validator`。隔离模拟与严格测试模式保留原有校验。

## 维护入口

- [真实宿主契约、限制和架构决策](docs/compatibility.md)
- [Docker 安装、模拟登录、持久化、更新与回滚](docs/deploy/docker.md)
- [接管任务记录](docs/tasks/active/TASK-20261225-002-host-takeover.md)

测试夹具的 `runtime` 和能力清单不是 Magpie API。`src/host/offline.ts` 显式选择隔离传输；`src/routing/scheduler.ts` 是行为契约参考，不在原生入口内执行二次调度。
