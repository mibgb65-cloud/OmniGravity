# OmniGravity：Magpie Docker 隔离安装与验证

当前基线的 Docker 自动验收仅离线模拟，不代表生产可用。原生 Magpie 网页安装可在未设置任何模式和密钥变量时使用自动密钥（见 README）；容器部署建议继续使用独立只读密钥卷，避免密钥与账号文件同时进入配置备份。

当前可用方式为**导入 Google 登录信息**（`OMNIGRAVITY_MODE=imported`，见第 6 节），由插件按固定官方端点访问真实 Google 上游。插件不提供 OAuth 授权码登录，也不接受其他来源的登录信息。第 2–5 节的隔离模拟流程仅用于离线测试与回归验证，模拟测试禁止使用真实账号、生产凭据、生产卷或生产 VPS；真实导入模式会进行 Google 外联，请自行确认账号授权与 Google 条款风险。以下测试命令只用于本机独立测试环境。

## 1. 确认版本，安装 Docker

安装 Docker Engine 或启用 Linux 容器的 Docker Desktop，执行 `docker info`、`docker context inspect`，只允许本地引擎。安装 Node/npm，在仓库根目录执行 `npm ci`。Bun 1.5.0 是本项目依赖；Windows 下使用 `npm.cmd` 也可以。首次拉取镜像需要联网，**运行测试时**所有 Magpie 容器只接入新建的 `--internal` 网络，辅助容器使用 `--network=none`。

| 已验证版本 | 源码提交 | 镜像摘要 sha256 |
|---|---|---|
| Magpie 0.1.7582 | d0aaee69（标签对象 f602f1ed） | `b05d2ee95a4a276adeb2da774ca72ea596df3fa3e2a6ff32e049dc43dfd060d8` |
| Magpie 0.1.7616 | 42df7a7e | `b3e38887443837b91f89dacf62ffba735a3c20f200e07d50583b138b61203a6e` |
| oven/bun 1.5.0-slim | Linux 运行时 | `87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d` |

```bash
set -euo pipefail
docker pull ghcr.io/yetone/magpie:0.1.7582
docker pull ghcr.io/yetone/magpie:0.1.7616
docker pull oven/bun:1.5.0-slim
npm run verify
npm run test:docker
```

`tests/docker-smoke.ts` 是实际跑过的安装和验收脚本。它校验摘要，按本地镜像 ID 启动，不接受自定义卷名或远端地址。创建随机网络、配置卷、独立测试密钥卷、备份卷、回滚卷；先用 Magpie 镜像填充 `/config` 的非 root 目录，再从 Bun 镜像复制 Linux 运行时。等待约 31 秒使 A 进入续期窗口，并分别验证新旧镜像。退出清理本轮容器、卷和网络，不删镜像。不是长期服务启动器。`src/docker` 的抽象适配器另有模拟单测，不是这个真实脚本。

## 2. 容器参数与插件注册

- 入口 `/magpie`，默认 `serve`。用户 `65532:65532`，独占挂载 `/config`。仅把仓库 `src/` 与 `package.json` 分别只读挂载到 `/plugins/omnigravity/src` 和 `/plugins/omnigravity/package.json`。不挂载宿主 HOME、Docker socket 或整个仓库。
- 明确设置 `OMNIGRAVITY_MODE=isolated-mock`，`OMNIGRAVITY_OFFLINE_KEY_FILE=/run/og/key` 指向独立只读卷内的 32 字节随机测试密钥（属主 65532，权限 0600）。不要把密钥本身放入环境变量。`MAGPIE_BUN=/config/magpie/runtimes/bun/1.5.0/magpie-bun`；镜像不保证自带 Bun，离线不能依赖首次自动下载。
- 镜像默认监听 3425，另声明 3430。测试显式覆盖 `MAGPIE_ADDR=127.0.0.1:<随机高端口>`，只在容器内请求该专属端口，不对外发布端口，不探测电脑的固定端口。管理接口和回环回调不能暴露到公网。测试前后核验容器 ID、UID、挂载、网络归属及无端口发布。内网模式不保证 Docker 主机端口映射可用。
- 以下为**容器内**顺序说明，脚本自动执行。启动健康不表示插件已加载；新卷首次才注册。`plugin list --json` 要看到正确路径的 `loaded[].provides` 含 `omnigravity` 且无 error，不靠猜测日志。

```bash
/magpie healthcheck
/magpie plugin add /plugins/omnigravity
/magpie plugin list --json
/magpie plugin login omnigravity --no-open
/magpie provider refresh omnigravity
/magpie models
/magpie quota refresh omnigravity --json
```

## 3. OAuth 回环、多账号与推理

模拟登录只解析 `https://offline.invalid/auth` 的临时地址，不访问该域名。脚本取本次 `redirect_uri`、`state`，给回环地址加模拟 code `offline-A` 或 `offline-B`，经 CLI 标准输入回填。Magpie 在容器内访问自己的 `127.0.0.1` 随机端口；插件检查路径、状态、重复参数及取消/超时。不要把授权 URL、回调、代码、令牌或私有正文发到聊天、日志或工单。

第 3 节仅描述隔离模拟模式的 OAuth 回环测试。**真实使用只接受导入 Google 登录信息**：没有 OAuth 授权码登录，导入模式的 `authorize` 仅等待用户选择「改为从文件导入…」，由 `auth.import` 验证账号。若未来开放真实 OAuth 登录，仍需独立 OAuth 应用、对应内部接口许可、已授权订阅账号及 `cloud-platform`、`userinfo.email`、`userinfo.profile` 范围；公开 OAuth 范围不等于内部 API 授权。上游可能调整协议或限制账号。

逐个登录，首账号在 `omnigravity`，其他账号使用 `omnigravity#…`；同主体合并，指名重登用 `--account <账号>`。不要并发登录或让多个 Magpie 实例共享卷。通过 Magpie 管理面板逐账号退出，整供应商退出命令可能影响全部账号。`/magpie provider refresh omnigravity` 只刷新模型目录，不会触发专门的 OAuth 强制刷新；OAuth 由宿主按到期时间调 `auth.refresh`。测试通过模拟生成返回的账号和凭据代次验证，不能靠目录刷新成功来判断。

- **模型发现**：按账号和授权版本分离；精确 ID 优先，仅兼容 `gemini-helium` 与 `gemini-4-helium`。普通与 tiered 分层，显式档位不静默降级，默认 high、medium、low、minimal、xhigh、ultra。历史 Gemini 仅按真实目录精确调用，Claude/GPT-OSS 须有选择器。能否在 `/v1/models` 选择还由 Magpie 暴露设置决定。
- **额度展示**：Gemini 主组、Argon 独立组、Claude/GPT 共享组；未知不算零，不用目录 quotaInfo 充当订阅额度。仅精确零且有可信未来重置时预筛，同组耗尽取最晚有效时间。没有适用模型或可信证据时窗口只展示。隔离模拟的读取为进程内计算，不代表允许后台请求真实服务；导入模式则请求真实额度接口。
- **路由**：只由宿主调度，支持顺序、轮转、权重和固定账号。冒烟以 `X-Magpie-Account` 指定 A/B，使用 `POST /v1/chat/completions` 和 `omnigravity/gemini-helium-high` 验证 JSON/SSE。工具轮次保持同一独立 `X-Session-Id` 并原样回送首轮 ID、函数名、参数。不能仅靠同样的首条文本续接。套餐偏好、最多三次、严格按限流归属切换、网关不重放仍不是已验证的原生保证，见[宿主说明](../compatibility.md)。

## 4. 持久化、备份、更新与回滚

配置卷包含 `/config/magpie/settings.json`、`plugins.json`、`plugin-auth.json`、运行时和其他宿主数据。OAuth 令牌封装在 AES-256-GCM 密文中，`refresh` 是公开随机修订号，元数据仍需保护。不得打印认证文件或通过导出令牌排障。独立测试密钥须与卷分开保管，遗失不能解封；同一宿主进程内的其他插件并非安全隔离边界，不要混装不可信插件。隔离模拟的测试密钥不得用于导入真实账号。升级时保留旧镜像摘要、旧插件源码、密钥和匹配的停机备份；新摘要未核对前禁止自动替换。

脚本实际使用停机只读复制，回滚时从备份复制到全新隔离卷，原卷不覆盖。以下为可选 Linux Bash 归档示例，**未作为脚本的验收路径**。仅对已停止的专属测试卷操作；预先准备仅 UID 65532 可写的绝对路径备份目录、一个已核对的本地镜像 ID 和可信的卷名。`chown` 仅说明空目录准备要求，不在 Magpie 服务中提权。已有属主不是 65532 时，由管理员在独立空卷准备阶段执行 `chown 65532:65532 /data`，失败即停。不要解包来源不明的归档。

```bash
set -euo pipefail
: "${TEST_VOLUME:?}" "${BACKUP_DIR:?}" "${IMAGE_ID:?}"
[[ "$TEST_VOLUME" =~ ^og-[a-f0-9-]+-config$ && "$BACKUP_DIR" == /* && "$IMAGE_ID" =~ ^sha256:[a-f0-9]{64}$ ]]
docker volume inspect "$TEST_VOLUME" >/dev/null
BACKUP_FILE="og-$(cat /proc/sys/kernel/random/uuid).tgz"
docker run --rm --pull=never --network=none --user 65532:65532 --entrypoint /bin/sh \
  -v "$TEST_VOLUME:/data:ro" -v "$BACKUP_DIR:/backup" -e BACKUP_FILE="$BACKUP_FILE" "$IMAGE_ID" \
  -ec 'umask 077; tar -C /data -czf "/backup/$BACKUP_FILE" .'
ROLLBACK_VOLUME="og-$(cat /proc/sys/kernel/random/uuid)-rollback"
[[ "$ROLLBACK_VOLUME" != "$TEST_VOLUME" ]]
if docker volume inspect "$ROLLBACK_VOLUME" >/dev/null 2>&1; then exit 1; fi
docker volume create "$ROLLBACK_VOLUME" >/dev/null
docker run --rm --pull=never --network=none --user 65532:65532 --entrypoint /bin/sh \
  -v "$ROLLBACK_VOLUME:/config" -v "$BACKUP_DIR:/backup:ro" -e BACKUP_FILE="$BACKUP_FILE" "$IMAGE_ID" \
  -ec 'test -w /config; test ! -e /config/magpie/plugin-auth.json; tar -C /config -xzf "/backup/$BACKUP_FILE"; test -w /config/magpie'
```

恢复时挂载相同的密钥和匹配版本的插件，以旧镜像在新的独立环境运行；复测加载、账号、额度、续期和网关。任一步失败立即停止新实例，保留原卷和备份。真实刷新令牌若已轮换，不能假设备份中的旧令牌仍有效。

## 5. 故障诊断与停用

| 现象 | 处理 |
|---|---|
| 引擎管道不存在或拒绝访问 | 启动 Docker Desktop，核对本地上下文和调用者权限，不切换到远程引擎。 |
| 宿主不兼容、找不到插件 | 确认只读目录、入口、Bun 架构、密钥权限和运行模式（`isolated-mock` 或 `imported`）；不要伪造能力清单。 |
| 模型为空或网关超时 | 先查登录、目录刷新、供应商开关，再重启隔离容器加载已注册插件。切勿为排障开放公网。 |
| 额度未读取 | 检查自动读取设置；普通插件不保证收到 asked，未知窗口不要算成零。 |
| 重建后拒绝解封或续接 | 检查卷和独立密钥配对，必要时重登。签名不持久化，重启后重新开始工具轮次。 |
| 429、生成失败或部分输出 | 只保留脱敏错误与 Retry-After，不自动重发已接受的生成。 |

停用时先停掉测试实例；在 Magpie 插件管理界面关闭对应路径的插件，保留受保护的备份，不改写其他账号或已有卷。

## 6. 导入模式（真实账号，当前唯一真实用法）

插件只接受导入 Google 登录信息：通过 `OMNIGRAVITY_MODE=imported` 复用 OmniProxy 已有的 Google 登录态，不新建 OAuth 客户端。该模式会访问真实 Google 端点，复用 OmniProxy 凭据内的 `clientId/clientSecret` 进行续期，需自行确认账号授权与 Google 条款风险；隔离模拟流程保持不变。

1. 在 Windows 当前用户下运行 `bun scripts/export-omniproxy.ts`，默认导出最近更新的 1 个已认证 Google 订阅账号；`--account <email|id>` 指定账号，`--all` 导出全部，`--out <file>` 指定输出路径。脚本通过 DPAPI 解封 OmniProxy 的 credential 文件，只打印脱敏摘要。
2. 以 `OMNIGRAVITY_MODE=imported`、`OMNIGRAVITY_KEY_FILE=/run/og/key`（或 `OMNIGRAVITY_OFFLINE_KEY_FILE`）启动容器，其余密钥卷、只读挂载和 Bun 运行时准备与第 2 节相同。
3. 将导出 JSON 复制进容器并执行 `/magpie accounts import omnigravity /tmp/og-import.json --yes`，随后重启容器，使网关加载新账号的模型端点。导入后删除导出文件；凭据在 `/config/magpie/plugin-auth.json` 中以封套密文保存。
4. 该模式不提供 OAuth 授权码登录；登录态来自导入的凭据，过期时插件使用凭据内的客户端配置自动续期。不要与 OmniProxy 同时刷新同一账号，除非确认刷新令牌可重复使用。
5. 可设置 `OMNIGRAVITY_ALLOWED_CALLERS=antigravity`，让插件只接受 Magpie 标记为 Antigravity 的调用方（桌面端、agy CLI，兼容 `agy` 标记）；其他客户端或未标记请求返回 `403 caller_not_allowed`。该识别基于 User-Agent 或网关密钥名，可被伪造，不能替代网关密钥和网络隔离。
