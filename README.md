# OmniGravity

Magpie 原生 Provider 插件，ID `omnigravity`，源码入口 `src/index.ts`。让 Magpie 的 OpenAI Chat Completions 网关直接使用已授权的 Google Code Assist 订阅，不运行 agy、OmniProxy 或额外推理服务。

## 安装或切换到精简版

在 Magpie「插件」页面的安装框中填写完整地址（包括 `#dist`）：

```text
github:mibgb65-cloud/OmniGravity#dist
```

旧地址不带 `#dist`，更新后仍会下载 `main` 的源码和测试。切换时请先备份并保护 Magpie 配置及配套密钥，在插件页用上述地址重新安装同名插件，确认来源包含 `#dist` 后重新加载。无需删除账号。命令行可用 `magpie plugin add "github:mibgb65-cloud/OmniGravity#dist"`。

`dist` 仅提供 `package.json` 和未压缩的 `index.js`，不含测试、导出脚本、开发依赖或离线模拟器。插件仍会读取凭据并访问 Google，Magpie 可能提示这些真实行为。需要导出账号或执行隔离测试时，请使用 `main` 源码。

**只支持导入 Google 登录信息**：使用本项目导出脚本生成的 OmniProxy 账号 JSON，不提供 OAuth 授权码登录。导入会向 Google 验证身份和项目，并复用 OmniProxy 所用的官方 Antigravity 桌面客户端配置，请确认账号授权与 Google 条款风险。

## 网页添加账号（0.1.1 起）

1. 安装或更新 OmniGravity，重新加载插件并刷新 Magpie 网页。旧版停在「登录未完成」时，先点「取消」，再重新选择供应商。
2. 打开「供应商」→「来自插件」→「OmniGravity」，点击 **改为从文件导入…**。即使标题提示完成浏览器登录，也无需打开 Google 登录页。等待超时可点「重试」。
3. 点击「选择文件…」选择下方脚本导出的 JSON，或在导入框粘贴 JSON，点击「导入」。支持单个账号、账号数组和 `accounts` 包装格式；每份 JSON 不超过 1 MiB，每批最多 100 个账号。请逐条查看「已添加」「已更新」或「未添加」的结果。

文件包含可用凭据，网页会将内容发给 Magpie 服务端。只在可信的本机或受保护的 HTTPS 连接中导入；勿发到聊天、工单或 Git 仓库。

从 0.1.2 起，新导入账号默认显示 Google 验证过的邮箱，仍按 Google 主体 ID 区分账号。旧版数字账号会在下次成功续期时切换，无需删除重导。若曾按数字 ID 配置别名、路由或限额，请在切换后核对这些设置。分享截图时请遮挡邮箱。

额度按模型组显示，`5h` 为 5 小时窗口，`7d` 为周窗口。百分比的已用/剩余口径和重置时间由 Magpie 显示。若在 Magpie 中给旧名称的窗口设置过单独上限或节奏，升级后请按新名称核对，必要时重新设置。

默认安装无需设置环境变量。原生 Magpie 首次加载时在其配置目录生成 `omnigravity-private/key`（32 字节），更新插件及重启后复用。请保护该目录的访问权限，尤其是 Windows 的继承权限。密钥与 `plugin-auth.json` 同在配置目录，拿到完整备份的人可能解密凭据；请加密备份，迁移时妥善保留配套密钥。

若原先使用独立密钥，请保留 `OMNIGRAVITY_MODE=imported` 和原密钥文件。设置了模式或任一密钥变量时不启用自动密钥。遇到 `host_capabilities_unavailable`，请检查变量是否成套、配置目录写权限、密钥是否有效以及 Magpie 版本；不要删除旧密钥来重试。

## 导出文件与 Docker 命令行导入

前置条件：

- 本机 Windows 当前用户下已有 OmniProxy 登录的 Google 订阅账号（凭据由 DPAPI 保护）。
- 网页导入只需执行第 1 步。以下容器示例使用独立密钥：已注册本插件，并设置 `OMNIGRAVITY_MODE=imported` 与 32 字节密钥文件 `OMNIGRAVITY_KEY_FILE=/run/og/key`（兼容 `OMNIGRAVITY_OFFLINE_KEY_FILE`，密钥属主 65532、权限 0600）。其余密钥卷、只读挂载和 Bun 运行时准备见[部署指南](docs/deploy/docker.md)。

```sh
# 1. 在 Windows 当前用户下导出（DPAPI 解密，只打印脱敏摘要）
bun scripts/export-omniproxy.ts                         # 默认最近更新的 1 个账号
bun scripts/export-omniproxy.ts --account <email|id> --out <file>
bun scripts/export-omniproxy.ts --all --out <file>      # 导出全部已认证 Google 订阅账号

# 2. 把导出文件复制进以 imported 模式运行的容器并导入
docker cp <export.json> <container>:/tmp/og-import.json
docker exec <container> /magpie accounts import omnigravity /tmp/og-import.json --yes

# 3. 重启容器，让网关加载新账号的模型端点
docker restart <container>
```

导出文件包含令牌与客户端配置，导入后应删除。凭据在 `/config/magpie/plugin-auth.json` 中以 AES-256-GCM 封套保存；access token 过期时，插件使用凭据内的 `clientId/clientSecret` 自动续期。不要与 OmniProxy 同时刷新同一账号，除非确认刷新令牌可重复使用。

### Orchestrator 编排型号（0.1.3 起）

更新插件后，在 Magpie 的 OmniGravity 供应商页面重新获取模型，搜索 `Orchestrator`。插件保留上游推荐顺序，并从当前账号的完整目录补充 `gemini-pro-orchestrator` 以及 `-neon`、`-carbon`、`-argon`、`-g1-pro` 变体。仅展示上游已返回且未标记为内部或禁用的条目。默认 ID 不会拆成多个虚构型号，也不会改写为普通 Gemini。

模型可见仅表示账号目录包含该 ID，不保证上游接受聊天请求或提供 Antigravity 原生的多代理编排功能。

### Gemini 档位与 Antigravity 思考程度

0.1.12 起，多档 Gemini 的展示名会去掉与型号后缀对应的 `(Medium)` 等标记，以免与客户端单独显示的思考强度重复。完整 ID 不变。Antigravity 切档时可能仍发送旧的 `reasoning_effort`，因此以请求中命中的具体档位 ID 为准。未合并档位的客户端可通过完整 ID 区分同名条目。

0.1.10 起，插件将 `gemini-helium` 及其 Low、Medium、High、XHigh 档位在对外目录中统一为 `gemini-4-helium` 系列。请求按账号映射回上游同档 ID，保留旧拼法的插件路由。升级后在 Kettu 同步模型，取消勾选已下架的旧条目及同系列无档位基础 ID，保留至少两个有效档位，再新建 Antigravity 会话。

当账号目录同时返回某个 Gemini 基础 ID 和两个以上 `-low`、`-medium`、`-high`、
`-xhigh` 档位时，插件不会把裸基础 ID 与档位一起发布给 Magpie。这样可以让
Kettu 0.1.112 及更高版本的 Google Antigravity 适配器正确合并为一个型号，并显示
`thought_level` 思考程度菜单。裸基础 ID 仍保留在插件内部路由表中，直接请求时不会
被错误改写。

Gemini 和 Claude 的模型目录均通过 `contextWindow` 和 `limit.context` 声明默认上下文为 512K（512000 token）。该值供客户端规划上下文，不会提高上游限制，也不覆盖客户端显式设置。

### Magpie 模型测试与 Antigravity 客户端

OmniGravity 的 Claude 型号始终只允许带有 Antigravity 调用方标记的 Desktop 或 CLI 请求；其他 agent 即使能看到 Claude 型号，也会收到 `403 claude_caller_not_allowed`。Gemini 型号仍按原有调用方策略工作。

默认无需设置 `OMNIGRAVITY_ALLOWED_CALLERS`，Magpie 的模型测试、Antigravity CLI、Desktop 和其他已获网关授权的客户端都可调用 Gemini。若需要对所有模型再启用全局白名单，可设置 `OMNIGRAVITY_ALLOWED_CALLERS`；该白名单会在 Claude 专用限制之前生效。Magpie 的内置测试可能没有调用方标记，显式启用白名单后会被拒绝。

设置 `OMNIGRAVITY_ALLOWED_CALLERS=antigravity` 后，插件只接受 Magpie 标记为 Antigravity 的请求（Antigravity 桌面端 `antigravity/hub/...`、agy CLI，以及 `agy` 标记），其他客户端或没有调用方标记的请求返回 `403 caller_not_allowed`。该判断来自 Magpie 根据 User-Agent 或网关密钥名对调用方的识别，可被伪造，不能替代网关密钥、模型限制或网络隔离。不设置该变量时不限制调用方。

导入模式不依赖调用方标记来剥离 `service_tier`/`metadata`/`store`。Gemini 4 的普通文本请求若已选带档位的型号且未显式请求推理，就只发送该型号；工具调用或显式推理仍按型号档位设置 `thinkingLevel`。`gemini-helium-*` 与 `gemini-4-helium-*` 均按 Gemini 4 处理。

工具适配按模型族设置 schema 字段、`tool_choice` 与 `maxOutputTokens`，工具结果使用 `{"result": ...}`，并在历史消息中修复未应答工具调用、合并相邻同角色回合；工具调用签名优先回显、其次从缓存恢复，缺失时回退为 `skip_thought_signature_validator`。

`400 上游拒绝请求` 与本地白名单的 `403 caller_not_allowed` 不同。上游明确指出问题字段时，插件会返回 `thinkingConfig`、`contents` 等固定提示，不显示原始错误正文，也不会自动更换账号或重试。排查时先单测一个失败型号，记录状态码和提示即可。

若提示「当前地区不支持此 Google API」，请核对 Magpie 部署环境的实际公网出口、账号所属地区与服务可用范围。仅凭该错误无法确定 Google 根据哪一项判定地区。调整思考参数或切换流式模式不能解决地区限制。

### Gemini 专用出口（可选）

在 Magpie 网页编辑 OmniGravity 供应商，在模型下方的「插件选项」中切换「Gemini 使用专用出口」并保存。默认关闭，保存后对所有 OmniGravity 账号的后续 Gemini 推理生效（含流式）。Claude、登录、刷新凭据、模型列表、额度查询和其他插件不使用此开关。

启用前须在 Magpie 所在网络命名空间部署受信任的 HTTP CONNECT 转发，监听 IPv4 回环地址，目标限定为 `daily-cloudcode-pa.googleapis.com:443`。在插件宿主的本地环境变量 `OMNIGRAVITY_GEMINI_RELAY_PORT` 中仅设置监听端口（十进制 1–65535，不带前导零），然后重新启动宿主使环境变量生效。端口没有默认值，不要将实际部署配置提交到仓库。

插件不提供节点服务，也不接受客户端指定代理或密钥。开启后若端口缺失或无效，Gemini 推理返回 `503 relay_unavailable`；转发失败时插件不会自动直连重试。关闭开关并保存即可恢复原路径。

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

## 维护者发布流程

在 `main` 根目录使用 `npm ci` 安装锁定的 Bun 版本。先运行 `npm run verify` 和源码宿主测试，再执行：

```sh
npm run build:dist
npm run test:dist -- /absolute/path/to/magpie
```

`dist/` 是忽略的本地构建目录。检查产物，提交源码及版本变更并推送 `main` 后，在干净工作区执行：

```sh
npm run publish:dist -- /absolute/path/to/magpie
```

发布脚本校验远端 `main`、重建精简包、用原版宿主与模拟上游验证后，只向 `dist` 分支推送两个文件。提交信息记录对应的源码提交；不切换当前分支，不强推，相同产物不重复提交。省略 Magpie 路径时沿用 `test:host` 的默认位置。

## 维护入口

- [真实宿主契约、限制和架构决策](docs/compatibility.md)
- [Docker 安装、持久化、更新与回滚](docs/deploy/docker.md)
- [接管任务记录](docs/tasks/active/TASK-20261225-002-host-takeover.md)

测试夹具的 `runtime` 和能力清单不是 Magpie API。`src/host/offline.ts` 显式选择隔离传输；`src/routing/scheduler.ts` 是行为契约参考，不在原生入口内执行二次调度。
