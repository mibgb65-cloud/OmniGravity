# OmniGravity Magpie Docker 部署说明

本文说明如何在 VPS 上通过 Docker 运行 Magpie（基线 `yetone/magpie v0.1.7582`）并加载 OmniGravity Provider 插件。插件在 Magpie 插件宿主内完成登录、续期、账号级模型目录、分组额度展示、JSON/SSE 推理与工具续接；不调用 `agy` CLI/TUI，不依赖本地电脑或 OmniProxy 中转。

> 重要：Google Code Assist 内部接口没有兼容承诺，社区旧直连插件已提示停号风险。只有获得许可的独立 OAuth 应用和已授权账号才可尝试真实授权。当前基线：Docker 引擎未运行，真实 OAuth 应用/内部接口许可未确认，真实宿主隔离冒烟与真实上游联调处于阻塞、未验收状态；当前仅离线模拟宿主与模拟上游测试通过，不代表生产可用或已完成部署。离线/模拟冒烟与回滚复测只使用模拟上游与隔离卷，不得指向真实账号、真实 VPS 或生产凭据。真实 Magpie v0.1.7582 宿主不提供受保护秘密存储与已声明的路由/额度能力时，插件会明确报宿主不兼容并阻塞注册。

## 1. 固定版本与镜像基线

- 目标宿主：`yetone/magpie v0.1.7582`（提交 `f602f1ed`）
- 镜像测试基线：`ghcr.io/yetone/magpie:0.1.7582`
- 容器入口：`/magpie`
- 容器内服务端口：`3425`
- 运行用户：非 root，UID/GID `65532`
- 容器内配置目录：`/config`
- Magpie 宿主文件：`/config/magpie/settings.json`、`/config/magpie/plugin-auth.json`、`/config/magpie/plugins.json`
- 版本化 Bun：`/config/magpie/runtimes/bun/<版本>/magpie-bun`（例如 `/config/magpie/runtimes/bun/1.5.0/magpie-bun`）
- 插件只读挂载：容器内 `/plugins/omnigravity`

升级镜像前记录镜像摘要：`docker image inspect --format '{{json .RepoDigests}}' ghcr.io/yetone/magpie:0.1.7582`。未经重新验证的 `latest` 或新摘要不得直接替换生产镜像。

## 2. 安装

### 2.1 准备独立持久卷与插件目录

```bash
docker volume create omnigravity-config
mkdir -p /srv/omnigravity/plugin
# 将仓库中的插件源码复制到 /srv/omnigravity/plugin（只读挂载），不要放入令牌、密钥或 .env
```

将卷目录属主调整为 UID `65532`，确保容器内非 root 用户可读写 `/config/magpie` 与 `/config/magpie/runtimes/bun`：

```bash
docker run --rm --user 0:0 --entrypoint /bin/sh \
  -v omnigravity-config:/config \
  ghcr.io/yetone/magpie:0.1.7582 \
  -c 'mkdir -p /config/magpie/runtimes/bun && chown -R 65532:65532 /config'
```

不要使用全局可写权限或特权容器。

### 2.2 启动容器

```bash
docker run -d \
  --name omnigravity-magpie \
  --user 65532:65532 \
  --read-only \
  --tmpfs /tmp \
  -v omnigravity-config:/config \
  -v /srv/omnigravity/plugin:/plugins/omnigravity:ro \
  -p 127.0.0.1:3425:3425 \
  ghcr.io/yetone/magpie:0.1.7582
```

要点：

- 管理端口只绑定 `127.0.0.1:3425`，由反向代理或受保护的管理通道访问，不直接暴露公网。
- 插件目录只读挂载，插件不写入镜像或挂载目录。
- 不使用 `--privileged`，不以 root 运行。
- 授权登录使用容器内 `127.0.0.1` 临时回环监听与 Magpie 受保护登录面板回填，不映射回环回调端口，不公开 callback 端口。
- 健康检查：`docker exec omnigravity-magpie /magpie healthcheck`，或探测 `http://127.0.0.1:3425/`。
- 确认 Bun 可用：`docker exec omnigravity-magpie /config/magpie/runtimes/bun/1.5.0/magpie-bun --version`。

### 2.3 注册插件与登录

使用宿主提供的真实命令注册插件并登录（`plugin add` 只接受一个路径参数）：

```bash
docker exec omnigravity-magpie /magpie plugin add /plugins/omnigravity
docker exec omnigravity-magpie /magpie plugin login omnigravity
```

若宿主版本使用插件列表文件，可在受保护的 `/config/magpie/plugins.json` 中登记 `/plugins/omnigravity` 后重启容器；不要手工修改 `plugin-auth.json`。

1. 打开 Magpie 受保护的登录面板，选择 OmniGravity（Provider ID：`omnigravity`）的 Google OAuth 登录。
2. 在远端浏览器打开授权链接完成登录。若浏览器停在无法访问的 `127.0.0.1` 回环地址，将完整回调地址复制回 Magpie 登录面板，由宿主转发到本次临时回环端口。
3. 登录成功后，长期令牌只进入受保护的秘密存储；`/config/magpie/plugin-auth.json` 只保存凭据引用与非敏感元数据，不保存访问令牌或刷新令牌。
4. 若宿主缺少必要钩子、禁用该 Provider、禁止额度查询或无法表达路由约束，配置阶段会明确报宿主不兼容并阻塞相关能力，不会悄悄降级。

若尚未确认独立 OAuth 应用许可或内部接口许可，登录会明确阻塞并保持零外联，不会改用其他实现或要求粘贴令牌。

## 3. 持久化

- `/config` 挂载到独立命名卷 `omnigravity-config`。宿主设置位于 `/config/magpie/settings.json`，凭据引用位于 `/config/magpie/plugin-auth.json`，插件列表位于 `/config/magpie/plugins.json`，版本化 Bun 位于 `/config/magpie/runtimes/bun`。
- 长期令牌由受保护的凭据机制保存；凭据存储不可用、拒写或仅明文时插件失败关闭，不会落地明文替代文件。
- 不迁移 Windows DPAPI 数据，不复制本机登录文件；每个账号在 Magpie 内重新授权，云端独立续期。
- 重启或重建容器后，卷中的设置、插件登记与凭据引用保留；关闭客户端电脑不影响 VPS 上的续期与推理。
- 卷备份示例（备份前停止容器，避免写入中的卷状态不一致）：

```bash
set -euo pipefail
BACKUP_FILE="omnigravity-config-$(date +%Y%m%d-%H%M%S).tar.gz"
docker stop omnigravity-magpie
docker run --rm --entrypoint tar \
  -v omnigravity-config:/data:ro \
  -v /srv/omnigravity/backups:/backup \
  ghcr.io/yetone/magpie:0.1.7582 \
  -czf "/backup/$BACKUP_FILE" -C /data .
docker start omnigravity-magpie
```

备份文件含受保护凭据数据，必须存放在受限目录，不进入镜像、仓库或普通日志。

## 4. 更新

1. 记录当前已验证版本与镜像摘要，并完成第 3 节卷备份。
2. 拉取候选镜像并核对版本、平台与摘要；若摘要与上次验收版本不同，保留原已验证版本，将候选标记为待验证。
3. 使用候选镜像运行宿主契约测试与隔离容器冒烟（只读插件挂载、独立卷、UID `65532`、模拟上游、无真实 Google 流量）。模拟冒烟与复测不得指向真实账号、生产账号、真实 VPS 或生产凭据。
4. 仅在宿主契约与隔离冒烟均通过后人工采纳候选版本；插件不会自动更改 VPS 上的镜像。所有步骤失败即停（fail-fast）：加载日志、UID、卷可写、隔离证据、chown、健康检查或推理复测任一失败，立即停止后续探测与注册。
5. 更新插件代码时保持插件目录只读挂载，先备份卷，再替换插件文件并重建容器。

## 5. 回滚

更新后若健康检查失败，恢复上一固定版本与兼容的受保护卷备份。每次回滚都创建全新隔离卷，保留原始卷不被覆盖；确认备份可读后再启动回滚容器，复测加载、健康、模型与推理，成功实例保持运行。

```bash
set -euo pipefail
# 1. 停止当前容器（保留原卷不变）
docker stop omnigravity-magpie
docker rm omnigravity-magpie

# 2. 本次回滚使用全新隔离卷（变量由操作者生成，重复回滚必须使用不同卷名）
ROLLBACK_VOLUME="omnigravity-rollback-$(date +%Y%m%d-%H%M%S)-$$"
BACKUP_FILE="omnigravity-config-20261225-000000.tar.gz"
docker volume create "$ROLLBACK_VOLUME"
# 镜像默认以非 root（65532）运行；先准备新卷属主，再以非 root 解包备份
docker run --rm --user 0:0 --entrypoint /bin/sh \
  -v "$ROLLBACK_VOLUME":/data \
  ghcr.io/yetone/magpie:0.1.7582 \
  -c 'chown 65532:65532 /data'
docker run --rm --entrypoint tar \
  -v "$ROLLBACK_VOLUME":/data \
  -v /srv/omnigravity/backups:/backup:ro \
  ghcr.io/yetone/magpie:0.1.7582 \
  -xzf "/backup/$BACKUP_FILE" -C /data
docker run --rm --user 0:0 --entrypoint /bin/sh \
  -v "$ROLLBACK_VOLUME":/config \
  ghcr.io/yetone/magpie:0.1.7582 \
  -c 'chown -R 65532:65532 /config'

# 3. 使用上一固定版本镜像与隔离卷启动
docker run -d \
  --name omnigravity-magpie-rollback \
  --user 65532:65532 \
  --read-only \
  --tmpfs /tmp \
  -v "$ROLLBACK_VOLUME":/config \
  -v /srv/omnigravity/plugin:/plugins/omnigravity:ro \
  -p 127.0.0.1:3425:3425 \
  ghcr.io/yetone/magpie:0.1.7581
```

回滚后复测：

```bash
docker exec omnigravity-magpie-rollback /magpie healthcheck
docker exec omnigravity-magpie-rollback /magpie models
curl -sS http://127.0.0.1:3425/v1/models
curl -sS -X POST http://127.0.0.1:3425/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"omnigravity/gemini-helium-high","messages":[{"role":"user","content":"health"}],"stream":false}'
```

也可使用 `/magpie quota omnigravity --json` 或 `GET /v1/magpie/quotas` 检查额度。`/magpie provider refresh omnigravity` 只刷新模型目录，不会刷新 OAuth 令牌或凭据；OAuth 刷新由 Magpie 宿主在凭据到期前自动调用插件 `auth.refresh` 完成，失效时需重新登录。所有步骤失败即停（fail-fast）：加载日志、卷可写、隔离证据、chown、健康检查或推理复测任一失败，立即停止后续探测，停止并移除回滚容器，原卷与备份保持不动。旧数据不得被新版本覆盖；凭据不进入镜像或仓库。

## 6. 镜像摘要变更

- 最新稳定版或 `latest` 的镜像摘要与上次验收版本不同时，保留原版本与摘要。
- 记录新版本、平台与摘要，重新执行宿主契约测试与隔离容器冒烟。
- 未验证的新镜像标记为“待验证”；验证失败时沿用已验版本；验证通过后才人工采纳，不自动更改 VPS。

## 7. 故障诊断、修复与停用

| 现象 | 检测 | 修复 | 停用 |
| --- | --- | --- | --- |
| 持久卷不可写 | `/config` 或 `/config/magpie` 不可写，或属主不是 UID `65532` | 确认命名卷挂载到 `/config`，将卷目录属主调整为 UID `65532` 并赋予可写权限，重建容器 | 停止容器并移除可写卷挂载，修复前不要启动插件写入 |
| 运行时缺失 | `/config/magpie/runtimes/bun` 缺少 `magpie-bun` 或不可执行 | 改用包含版本化 Bun 的固定镜像标签，或按镜像说明放置 `magpie-bun` 后重启 | 停用插件加载并回滚上一固定镜像版本 |
| 管理端口未保护 | `3425` 管理端口对公网或容器外裸露 | 仅绑定 `127.0.0.1` 或受保护管理通道，使用反向代理认证与防火墙限制来源 | 关闭管理端口映射并停止插件管理接口 |
| 镜像不匹配 | 当前镜像摘要与验收摘要不一致 | 核对固定版本镜像摘要，重新运行宿主契约测试与隔离冒烟后再切换 | 保留已验证镜像摘要并停止使用未验证镜像 |
| 回调端口公开 | 回调或回环端口映射到公网 | 移除公开端口映射，仅在容器内使用 `127.0.0.1` 临时回环监听并通过受保护登录面板回填 | 停止公开回调端口并取消端口映射 |

停用插件时，先停止容器，再移除插件只读挂载或从 `/config/magpie/plugins.json` 移除登记后重建容器；不要删除卷备份，以便恢复。

## 8. 检查清单

- [ ] 使用固定版本镜像并记录摘要
- [ ] 插件目录只读挂载，无令牌或密钥进入镜像/仓库
- [ ] 独立卷挂载到 `/config`，UID `65532` 可读写 `/config/magpie` 与 `/config/magpie/runtimes/bun`
- [ ] 管理端口仅 `127.0.0.1:3425` 或受保护通道，无公开回调端口
- [ ] 已准备卷备份与回滚固定版本，每次回滚使用全新隔离卷且不覆盖原卷
- [ ] 更新后健康检查失败可按第 5 节回滚
- [ ] 真实 OAuth 应用许可与内部接口许可未确认时保持阻塞，不宣称迁移成功
