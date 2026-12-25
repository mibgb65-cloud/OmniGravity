# TASK-20261225-002：真实 Magpie 宿主接管与集中修复

## Status

离线接管修复已验证；生产接入 Blocked

## Created

2026-12-25

## Request / Goal

承接 TASK-20261225-001，以真实宿主验证 OmniGravity 作为独立 Provider 的可行性，修复第四轮审查问题。Artifact art_01MANZXG7PX6BH1Z8Z4DXQS6QP v2 在本项目返回 not_found，以用户要求、原任务及测试恢复契约。

## Scope / Non-goals

只在本仓库修改、提交；只读参考 OmniProxy 业务逻辑、Magpie 公开源码。不委派、不接生产或真实 Google，不读取本机凭据，不发布。未获独立 OAuth 和内部接口许可，真实外联禁止。

## Analysis / Implementation Plan

1. 核对两个版本宿主的加载、账号、路由与 Docker 环境。
2. 以真实宿主和模拟上游验证，分开提交测试纠偏与安全实现。
3. 对照模型、额度、路由规则，单一调度。
4. 隔离冒烟及重建、回滚，缺引擎时明确阻塞。
5. 质量门、文档及分级交付。

## Verification / Git

起点 main 65c3daa，干净。计划运行 npm run verify、原版 Bun 宿主协议、Docker 条件检查、git diff --check。

### 阶段一：宿主核对

- 本地 v0.1.7582 标签对象 f602f1ed，提交 d0aaee69；GitHub 稳定版 v0.1.7616 提交 42df7a7e。两标签 host.js 的最后变更均为 8d460b9d，host.go、bun.go、bunupdate.go 的 Git blob 一致。未取得新版完整工作树，不推断整个网关相同。
- host.js:1885/3913/4043 证明 auth.set 会先发布，callback 之后宿主另行保存且无提交回执；禁止双写。拟以外部密钥加密的凭据封套随宿主单次保存，避免跨库事务。4494/4560 支持重入锁与账号作用域；4451 宿主最终比较的是 refresh/access 而非自定义版本。
- host.js:5055 会话经 chat.headers 传入，非任意 HTTP 头；gateway/fallback.go:3063 会重试多种状态，不能承诺单插件控制网关重放。只启用显式离线验证模式。Docker Linux 管道缺失。

### 阶段二：宿主接入和安全修复

- 原版 host.js（Git blob f33d4885）在隔离临时目录通过两次进程测试。覆盖 package 入口、模拟回环、分槽、重登、keepSignedIn、模型、额度、JSON/SSE、带真实调用信息的续接与跨会话拒绝、重启后 B 续期。不是 Go 网关、容器或 Google 联调。
- A10 补真实作用域；A14 修 id 覆盖、删除伪造的快照恢复，断言禁止 auth.set 预写。登录凭据测试改为解封宿主实际保存的封套，不再假设第二个写入；取消竞态停在 seal。旧引用存储要求存储端 CAS。P12/P15 显式绑定会话和历史，取消通配种子；模拟 chat.headers 与 fetch 分离。
- 429 只接受完整、明确的组合证据；SSE 单遍增量预检，不重复解析。npm run verify：89/89，2349 断言。Git 写锁被拒，提升权限返回系统错误 1920，未能提交。Docker 复查从管道不存在变为访问被拒。

### 阶段三：只读对照业务

对照 OmniProxy family_variant、google_rotation、google_quota、failover_policy 和 quota_gate 及测试。保持已有精确/分层模型和三次上限算法，补 g1-ultra-lite-tier、g1-free-tier 及微量正额度舍入保护。原生入口不实例化 SingleScheduler。Go gateway.go:15297 的 conversationID 可由首条消息哈希得到；拒绝该类标识，原生模式额外随机化工具 ID，签名不返回客户端。原版宿主重跑通过。客户端提供的会话标签并非认证主体，生产多租户仍阻塞。

### 阶段四：真实 Docker

- 修正权限结论：经正常审批改用系统命令解释器可访问 Git 索引、Docker 29.10.2 及公开源码。已取得新版完整源码，核对入口、续期、用量、回环、Dockerfile、fallback.go、rotation 无变化；CLI 的 fmt 替换、gateway.go 退出账号报错优先级变化不等同于新的路由能力。
- 修正 D03 伪契约：空白卷先启动、注册，再按 plugin list --json 的 loaded/provides 判定加载；D04 使用模拟端代次与使用观测，不导出凭据；新增端口错配和末次隔离复核失败。FakeDockerAdapter 仍只测策略。
- 独立的 tests/docker-smoke.ts 真实测试：内网不提供可用的主机映射，改为容器内随机回环端口、无发布端口。目录需显式 provider refresh，普通插件额度不带 asked，SSE 需要 stream_options.include_usage。修正后 7582 首次、停机备份、等待续期窗口、7616 同卷重建、7582 新卷恢复均验证成功。只读源码、独立密钥卷、UID 65532。用模拟响应代次证明 A 由 2 到 3，B 独立为 2；未使用真实账号。已清理临时容器、网络和卷，保留镜像缓存。
### 阶段五：交付复核

- 测试提交 `9ecdcba`，实现提交 `c7503d3`，仅本地。README、部署说明和兼容性说明按实际命令修订。文档 Bash 片段通过 `bash -n`，手工 tar 示例未在容器中演练；自动回滚走已停机的卷复制路径。
- `npm run verify`：TypeScript 通过，原 86 + 新增 8 项全部通过，2382 个断言。两棵源码分别运行 `npm run test:host` 成功。真实 Docker 脚本在最后一次身份与本地上下文检查加固后复跑通过，按标签复查剩余容器、卷、网络均为空。`git diff --check` 通过，文件检查 UTF-8 无 BOM。
- 未验证：真实 Google 请求、真实 OAuth 客户端及内部 API 许可、外部客户端到公开网关的访问、多实例或崩溃中断登录、真实网关的严格重试约束和多租户信任边界。没有真实登录、生产部署、推送或发布。下一步需获得许可并确认网关不可重试与原子登录的上游支持；不建议直接开放真实调用。
