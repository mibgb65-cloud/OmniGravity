# OmniGravity Magpie Docker 部署说明

本文说明如何在 VPS 上通过 Docker 运行 Magpie 并加载 OmniGravity Provider 插件。插件在 Magpie 自身的插件宿主内完成登录、续期、账号级模型目录、分组额度展示、JSON/SSE 推理与工具续接；不调用 `agy` CLI/TUI，不依赖本地电脑或 OmniProxy 中转。

> 重要：Google Code Assist 内部接口没有兼容承诺，社区旧直连插件已提示停号风险。只有获得许可的独立 OAuth 应用和已授权账号才可尝试真实授权。当前仓库中的自动化测试只使用模拟上游与模拟宿主，不代表已完成真实授权或生产 VPS 联调。

## 1. 固定版本与镜像基线

- 目标宿主：`yetone/magpie v0.1.7582`（提交 `f602f1ed`）
- 镜像测试基线：`ghcr.io/yetone/magpie:0.1.7582`
- 运行用户：非 root，UID/GID `65532`
- 容器内持久化目录：`/config`
- 插件只读挂载：容器内 `/plugins/omnigravity`

升级镜像前必须记录镜像摘要（`docker image inspect --format '{{json .RepoDigests}}' ghcr.io/yetone/magpie:0.1.7582`），并按第 6 节重新验证。未经重新验证的 `latest` 或新摘要不得直接替换生产镜像。

## 2. 安装

### 2.1 准备持久卷与插件目录

```bash
# 独立持久卷，用于保存 Magpie 设置、插件配置与受保护的凭据引用
docker volume create omnigravity-config

# 插件目录：只包含本仓库 src/ 等插件代码，不放入任何令牌、密钥或 .env
mkdir -p /srv/omnigravity/plugin
# 将仓库中的插件源码复制到 /srv/omnigravity/plugin（只读挂载）
```

将卷目录属主调整为 UID `65532`，确保容器内非 root 用户可读写 `/config`：

```bash
docker run --rm \
  -v omnigravity-config:/config \
  ghcr.io/yetone/magpie:0.1.7582 \
  sh -c 'chown -R 65532:65532 /config 2>/dev/null || true'
```

若宿主对卷目录做了额外权限限制，请确认 UID `65532` 对 `/config` 具备读写权限；不要使用全局可写权限，也不要使用特权容器。

### 2.2 启动容器

```bash
docker run -d \
  --name omnigravity-magpie \
  --user 65532:65532 \
  --read-only \
  --tmpfs /tmp \
  -v omnigravity-config:/config \
  -v /srv/omnigravity/plugin:/plugins/omnigravity:ro \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/yetone/magpie:0.1.7582
```

要点：

- 管理端口只绑定 `127.0.0.1`，由反向代理或受保护的管理通道访问，不直接暴露公网。
- 插件目录只读挂载，插件自身不写入镜像或挂载目录。
- 不使用 `--privileged`，不以 root 运行。
- 授权登录使用容器内 `127.0.0.1` 临时回环监听与 Magpie 的登录面板回填，不映射回环回调端口，不公开 callback 端口。
- 真实部署前请确认镜像内 Bun 可用：`docker exec omnigravity-magpie bun --version`。

### 2.3 登录与首次配置

1. 打开 Magpie 受保护的登录面板，选择 OmniGravity（Provider ID：`omnigravity`）的 Google OAuth 登录。
2. 在远端浏览器打开授权链接完成登录。若浏览器停在无法访问的 `127.0.0.1` 回环地址，将完整回调地址复制回 Magpie 登录面板，由宿主转发到本次临时回环端口。
3. 登录成功后，凭据只进入受保护的秘密存储；认证文件只保存凭据引用与非敏感元数据，不保存访问令牌或刷新令牌。
4. 在插件设置中确认路由模式（队列/等权均衡）、套餐偏好、固定账号与额度自动读取限制；无效配置会明确报告配置不可用，不会回退到默认模式。

若尚未确认独立 OAuth 应用许可或内部接口许可，登录会明确阻塞并保持零外联，不会改用其他实现或要求粘贴令牌。

## 3. 持久化

- `/config` 挂载到独立命名卷 `omnigravity-config`，保存 Magpie 设置、插件配置、凭据引用、模型目录缓存与额度缓存。
- 长期令牌由受保护的凭据机制保存；凭据存储不可用、拒写或仅明文时插件失败关闭，不会落地明文替代文件。
- 不迁移 Windows DPAPI 数据，不复制本机登录文件；每个账号在 Magpie 内重新授权，云端独立续期。
- 重启或重建容器后，卷中的设置与凭据引用保留；关闭客户端电脑不影响 VPS 上的续期与推理。
- 卷备份示例：

```bash
# 备份前暂停容器，避免写入中的卷状态不一致
docker stop omnigravity-magpie
docker run --rm \
  -v omnigravity-config:/data:ro \
  -v /srv/omnigravity/backups:/backup \
  ghcr.io/yetone/magpie:0.1.7582 \
  tar -czf /backup/omnigravity-config-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .
docker start omnigravity-magpie
```

备份文件含受保护凭据数据，必须存放在受限目录，不进入镜像、仓库或普通日志。

## 4. 更新

1. 记录当前已验证版本与镜像摘要，并完成第 3 节卷备份。
2. 拉取候选镜像并核对版本、平台与摘要；若摘要与上次验收版本不同，保留原已验证版本，将候选标记为待验证。
3. 使用候选镜像运行宿主契约测试与隔离容器冒烟（只读插件挂载、独立卷、UID `65532`、模拟上游、无真实 Google 流量）。
4. 仅在宿主契约与隔离冒烟均通过后人工采纳候选版本；插件不会自动更改 VPS 上的镜像。
5. 更新插件代码时，保持插件目录只读挂载，先备份卷，再替换插件文件并重建容器。

## 5. 回滚

更新后若健康检查失败，按以下步骤恢复上一固定版本与兼容的受保护卷备份：

```bash
# 1. 停止当前容器（保留故障现场用于诊断）
docker stop omnigravity-magpie

# 2. 恢复更新前的卷备份到独立卷（先确认备份文件与目标卷）
docker run --rm \
  -v omnigravity-config:/data \
  -v /srv/omnigravity/backups:/backup:ro \
  ghcr.io/yetone/magpie:0.1.7582 \
  sh -c 'rm -rf /data/* /data/.[!.]* 2>/dev/null || true; tar -xzf /backup/<备份文件名>.tar.gz -C /data'

# 3. 以上一固定版本镜像启动
docker run -d \
  --name omnigravity-magpie \
  --user 65532:65532 \
  --read-only \
  --tmpfs /tmp \
  -v omnigravity-config:/config \
  -v /srv/omnigravity/plugin:/plugins/omnigravity:ro \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/yetone/magpie:<上一固定版本>
```

回滚后复测：插件加载、健康检查、模拟或真实登录、模型目录、额度、JSON/SSE 推理与两轮工具续接。旧数据不得被新版本覆盖；凭据不进入镜像或仓库。

## 6. 镜像摘要变更

- 最新稳定版或 `latest` 的镜像摘要与上次验收版本不同时，保留原版本与摘要。
- 记录新版本、平台与摘要，重新执行宿主契约测试与隔离容器冒烟。
- 未验证的新镜像标记为“待验证”；验证失败时沿用已验版本；验证通过后才人工采纳，不自动更改 VPS。

## 7. 故障诊断、修复与停用

| 现象 | 检测 | 修复 | 停用 |
| --- | --- | --- | --- |
| 持久卷不可写 | `/config` 不可写或属主不是 UID `65532` | 确认命名卷挂载到 `/config`，将卷目录属主调整为 UID `65532` 并赋予可写权限，重建容器 | 停止容器并移除可写卷挂载，修复前不要启动插件写入 |
| 运行时缺失 | 容器内缺少 Bun 或 `bun` 不可执行 | 改用包含 Bun 的固定镜像标签，或按镜像说明安装 Bun 后重启 | 停用插件加载并回滚上一固定镜像版本 |
| 管理端口未保护 | 管理端口对公网或容器外裸露 | 仅监听容器内部或受保护管理通道，使用反向代理认证与防火墙限制来源 | 关闭管理端口映射并停止插件管理接口 |
| 镜像不匹配 | 当前镜像摘要与验收摘要不一致 | 核对固定版本镜像摘要，重新运行宿主契约测试与隔离冒烟后再切换 | 保留已验证镜像摘要并停止使用未验证镜像 |
| 回调端口公开 | 回调或回环端口映射到公网 | 移除公开端口映射，仅在容器内使用 `127.0.0.1` 临时回环监听并通过受保护登录面板回填 | 停止公开回调端口并取消端口映射 |

停用插件时，可先停止容器，再移除插件只读挂载或禁用该 Provider 配置后重建容器；不要删除卷备份，以便恢复。

## 8. 检查清单

- [ ] 使用固定版本镜像并记录摘要
- [ ] 插件目录只读挂载，无令牌或密钥进入镜像/仓库
- [ ] 独立卷挂载到 `/config`，UID `65532` 可读写
- [ ] 管理端口仅 `127.0.0.1` 或受保护通道，无公开回调端口
- [ ] 已准备卷备份与回滚固定版本
- [ ] 更新后健康检查失败可按第 5 节回滚
- [ ] 真实 OAuth 应用许可与内部接口许可未确认时保持阻塞，不宣称迁移成功
